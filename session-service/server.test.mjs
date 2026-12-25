import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { createSessionService } from './server.mjs';

describe('private town session service', () => {
  let dataDir;
  let service;
  let baseUrl;
  let serverRoom;

  beforeEach(async () => {
    dataDir = await mkdtemp(path.join(os.tmpdir(), 'multi-session-'));
    service = createSessionService({
      config: {
        host: '127.0.0.1', httpPort: 0, publicHost: 'game.example.test',
        udpPortStart: 19000, udpPortEnd: 19002, maxActiveRooms: 2,
        readyTimeoutMs: 1000, dataDir, projectPath: '/unused', godotBinary: 'godot',
      },
      launchRoom: async ({ room }) => {
        serverRoom = room;
        queueMicrotask(() => service.acceptReady(room.id, room.token));
        const child = new EventEmitter();
        child.kill = () => child.emit('exit', 0);
        return child;
      },
    });
    await service.listen();
    baseUrl = `http://127.0.0.1:${service.server.address().port}`;
  });

  afterEach(async () => {
    await service?.close();
    await rm(dataDir, { recursive: true, force: true });
  });

  it('creates a private town and lets friends join by its code', async () => {
    const createdResponse = await fetch(`${baseUrl}/api/rooms`, { method: 'POST' });
    const created = await createdResponse.json();
    assert.equal(createdResponse.status, 201);
    assert.match(created.code, /^[A-HJ-NP-Z2-9]{8}$/);
    assert.equal(created.host, 'game.example.test');
    assert.equal(created.port, 19000);
    assert.equal(created.ticket.length, 64);

    const joinedResponse = await fetch(`${baseUrl}/api/rooms/join`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: created.code.toLowerCase() }),
    });
    assert.equal(joinedResponse.status, 200);
    const joined = await joinedResponse.json();
    assert.equal(joined.code, created.code);
    assert.equal(joined.host, created.host);
    assert.equal(joined.port, created.port);
    assert.notEqual(joined.ticket, created.ticket);
  });

  it('rejects malformed and unknown town codes', async () => {
    const malformed = await fetch(`${baseUrl}/api/rooms/join`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: '123' }),
    });
    assert.equal(malformed.status, 400);
    const unknown = await fetch(`${baseUrl}/api/rooms/join`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: 'ABCDEFGH' }),
    });
    assert.equal(unknown.status, 404);
  });

  it('accepts a connection ticket once and rejects a replay', async () => {
    const created = await (await fetch(`${baseUrl}/api/rooms`, { method: 'POST' })).json();
    const authorize = () => fetch(`${baseUrl}/internal/rooms/${serverRoom.id}/authorize`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ roomToken: serverRoom.token, ticket: created.ticket }),
    });
    assert.equal((await authorize()).status, 200);
    assert.equal((await authorize()).status, 403);
  });

  it('rotates invite codes while keeping the same town server', async () => {
    const created = await (await fetch(`${baseUrl}/api/rooms`, { method: 'POST' })).json();
    const guestRotation = await fetch(`${baseUrl}/api/rooms/rotate`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: created.code }),
    });
    assert.equal(guestRotation.status, 403);
    const rotatedResponse = await fetch(`${baseUrl}/api/rooms/rotate`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: created.code, ownerToken: created.ownerToken }),
    });
    const rotated = await rotatedResponse.json();
    assert.equal(rotatedResponse.status, 200);
    assert.notEqual(rotated.code, created.code);

    const oldCode = await fetch(`${baseUrl}/api/rooms/join`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: created.code }),
    });
    assert.equal(oldCode.status, 404);
    const newCode = await (await fetch(`${baseUrl}/api/rooms/join`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: rotated.code }),
    })).json();
    assert.equal(newCode.port, created.port);
    assert.notEqual(newCode.ticket, created.ticket);
  });

  it('persists town codes across service restarts', async () => {
    const created = await (await fetch(`${baseUrl}/api/rooms`, { method: 'POST' })).json();
    await service.close();
    service = createSessionService({
      config: {
        host: '127.0.0.1', httpPort: 0, publicHost: 'game.example.test',
        udpPortStart: 19000, udpPortEnd: 19002, maxActiveRooms: 2,
        readyTimeoutMs: 1000, dataDir, projectPath: '/unused', godotBinary: 'godot',
      },
      launchRoom: async ({ room }) => {
        queueMicrotask(() => service.acceptReady(room.id, room.token));
        return new EventEmitter();
      },
    });
    await service.listen();
    baseUrl = `http://127.0.0.1:${service.server.address().port}`;
    const joined = await fetch(`${baseUrl}/api/rooms/join`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: created.code }),
    });
    assert.equal(joined.status, 200);
    assert.equal((await joined.json()).ticket.length, 64);
  });
});
