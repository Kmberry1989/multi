import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const CODE_LENGTH = 8;

function makeCode() {
  const bytes = randomBytes(CODE_LENGTH);
  return Array.from(bytes, (byte) => CODE_ALPHABET[byte % CODE_ALPHABET.length]).join('');
}

function safeEqual(left, right) {
  const a = Buffer.from(String(left || ''));
  const b = Buffer.from(String(right || ''));
  return a.length === b.length && timingSafeEqual(a, b);
}

function json(response, status, value) {
  const body = JSON.stringify(value);
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  response.end(body);
}

async function readBody(request, maxBytes = 4096) {
  let body = '';
  for await (const chunk of request) {
    body += chunk;
    if (Buffer.byteLength(body) > maxBytes) throw Object.assign(new Error('Request body is too large.'), { status: 413 });
  }
  try { return body ? JSON.parse(body) : {}; }
  catch { throw Object.assign(new Error('Request body must be valid JSON.'), { status: 400 }); }
}

function defer() {
  let resolve;
  let reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

async function loadStore(filePath) {
  try {
    const parsed = JSON.parse(await readFile(filePath, 'utf8'));
    return Array.isArray(parsed.rooms) ? parsed.rooms : [];
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}

async function persistStore(filePath, rooms) {
  await mkdir(path.dirname(filePath), { recursive: true });
  const temporaryPath = `${filePath}.${process.pid}.tmp`;
  await writeFile(temporaryPath, `${JSON.stringify({ version: 1, rooms }, null, 2)}\n`, { mode: 0o600 });
  await rename(temporaryPath, filePath);
}

function defaultConfig() {
  return {
    host: process.env.MULTI_SESSION_HOST || '0.0.0.0',
    httpPort: Number(process.env.MULTI_SESSION_PORT || 8787),
    publicHost: process.env.MULTI_PUBLIC_HOST || '127.0.0.1',
    udpPortStart: Number(process.env.MULTI_UDP_PORT_START || 19000),
    udpPortEnd: Number(process.env.MULTI_UDP_PORT_END || 19099),
    maxActiveRooms: Number(process.env.MULTI_MAX_ACTIVE_ROOMS || 20),
    readyTimeoutMs: Number(process.env.MULTI_READY_TIMEOUT_MS || 20000),
    dataDir: process.env.MULTI_SESSION_DATA_DIR || path.join(HERE, '.data'),
    projectPath: process.env.MULTI_PROJECT_PATH || path.resolve(HERE, '..'),
    godotBinary: process.env.MULTI_GODOT_BIN || 'godot',
  };
}

export function createSessionService({ config = defaultConfig(), launchRoom = launchGodotRoom } = {}) {
  const storePath = path.join(config.dataDir, 'rooms.json');
  const townRoot = path.join(config.dataDir, 'towns');
  const processes = new Map();
  const pending = new Map();
  const rateBuckets = new Map();
  const tickets = new Map();
  let rooms = [];
  let initialized = false;

  async function init() {
    if (initialized) return;
    rooms = await loadStore(storePath);
    initialized = true;
  }

  async function save() { await persistStore(storePath, rooms); }

  function rateLimit(ip, action) {
    const now = Date.now();
    const key = `${ip}:${action}`;
    const recent = (rateBuckets.get(key) || []).filter((at) => now - at < 60000);
    const limit = action === 'create' ? 4 : 30;
    if (recent.length >= limit) return false;
    recent.push(now);
    rateBuckets.set(key, recent);
    return true;
  }

  function allocatePort() {
    const used = new Set([
      ...[...processes.values()].map((room) => room.port),
      ...[...pending.values()].map((room) => room.port),
    ]);
    for (let port = config.udpPortStart; port <= config.udpPortEnd; port += 1) {
      if (!used.has(port)) return port;
    }
    throw Object.assign(new Error('All town servers are busy. Try again later.'), { status: 503 });
  }

  function getRoom(code) {
    return rooms.find((room) => room.code === String(code || '').trim().toUpperCase());
  }

  async function ensureRunning(room) {
    if (processes.has(room.id)) return processes.get(room.id);
    if (pending.has(room.id)) return pending.get(room.id);
    if (processes.size + pending.size >= config.maxActiveRooms) {
      throw Object.assign(new Error('All town servers are busy. Try again later.'), { status: 503 });
    }

    const port = allocatePort();
    const ready = defer();
    const roomProcess = { port, child: null, ready: ready.promise, resolveReady: ready.resolve, rejectReady: ready.reject };
    pending.set(room.id, roomProcess);
    const readyUrl = `http://127.0.0.1:${config.httpPort}/internal/rooms/${room.id}/ready`;
    try {
      roomProcess.child = await launchRoom({
        room,
        port,
        savePath: path.join(townRoot, room.id, 'town_state.json'),
        readyUrl,
        servicePort: config.httpPort,
        projectPath: config.projectPath,
        godotBinary: config.godotBinary,
      });
      roomProcess.child?.once?.('exit', () => {
        if (processes.get(room.id) === roomProcess) processes.delete(room.id);
        roomProcess.rejectReady(new Error('Town server stopped while starting.'));
      });
      roomProcess.child?.once?.('error', (error) => ready.reject(error));
      let readyTimer;
      try {
        await Promise.race([
          ready.promise,
          new Promise((_, reject) => {
            readyTimer = setTimeout(() => reject(new Error('Town server did not finish starting in time.')), config.readyTimeoutMs);
          }),
        ]);
      } finally {
        clearTimeout(readyTimer);
      }
      processes.set(room.id, roomProcess);
      return roomProcess;
    } catch (error) {
      roomProcess.child?.kill?.();
      throw Object.assign(error, { status: error.status || 503 });
    } finally {
      pending.delete(room.id);
    }
  }

  async function connectDetails(room) {
    const active = await ensureRunning(room);
    const ticket = randomBytes(32).toString('hex');
    tickets.set(ticket, { roomId: room.id, expiresAt: Date.now() + 60000 });
    return { code: room.code, host: config.publicHost, port: active.port, ticket };
  }

  async function handle(request, response) {
    await init();
    const url = new URL(request.url, 'http://localhost');
    const ip = request.socket.remoteAddress || 'unknown';
    try {
      if (request.method === 'GET' && url.pathname === '/health') {
        return json(response, 200, { ok: true, activeRooms: processes.size });
      }

      if (request.method === 'POST' && url.pathname === '/api/rooms') {
        if (!rateLimit(ip, 'create')) return json(response, 429, { error: 'Too many town requests. Try again in a minute.' });
        if (rooms.length >= 1000) return json(response, 503, { error: 'Town capacity is full.' });
        let code;
        do { code = makeCode(); } while (getRoom(code));
        const room = {
          id: randomUUID(),
          code,
          token: randomBytes(32).toString('hex'),
          ownerToken: randomBytes(32).toString('hex'),
          createdAt: new Date().toISOString(),
        };
        rooms.push(room);
        await save();
        try {
          const connection = await connectDetails(room);
          return json(response, 201, { ...connection, ownerToken: room.ownerToken });
        } catch (error) {
          rooms = rooms.filter((candidate) => candidate.id !== room.id);
          await save();
          throw error;
        }
      }

      if (request.method === 'POST' && url.pathname === '/api/rooms/join') {
        if (!rateLimit(ip, 'join')) return json(response, 429, { error: 'Too many join attempts. Try again in a minute.' });
        const body = await readBody(request);
        const normalized = String(body.code || '').trim().toUpperCase();
        if (!new RegExp(`^[${CODE_ALPHABET}]{${CODE_LENGTH}}$`).test(normalized)) {
          return json(response, 400, { error: 'Enter the 8-character town code.' });
        }
        const room = getRoom(normalized);
        if (!room) return json(response, 404, { error: 'That town code was not found. Check it and try again.' });
        return json(response, 200, await connectDetails(room));
      }

      const readyMatch = url.pathname.match(/^\/internal\/rooms\/([a-f0-9-]+)\/ready$/);
      if (request.method === 'POST' && readyMatch) {
        const body = await readBody(request);
        const room = rooms.find((candidate) => candidate.id === readyMatch[1]);
        if (!room || !safeEqual(body.token, room.token)) return json(response, 403, { error: 'Invalid room token.' });
        const target = pending.get(readyMatch[1]) || processes.get(readyMatch[1]);
        if (target?.resolveReady) target.resolveReady();
        else return json(response, 409, { error: 'Town server is not starting.' });
        return json(response, 200, { ok: true });
      }

      const authorizeMatch = url.pathname.match(/^\/internal\/rooms\/([a-f0-9-]+)\/authorize$/);
      if (request.method === 'POST' && authorizeMatch) {
        const body = await readBody(request);
        const room = rooms.find((candidate) => candidate.id === authorizeMatch[1]);
        if (!room || !safeEqual(body.roomToken, room.token)) return json(response, 403, { error: 'Invalid server credentials.' });
        const ticket = tickets.get(String(body.ticket || ''));
        if (!ticket || ticket.roomId !== room.id || ticket.expiresAt < Date.now()) {
          tickets.delete(String(body.ticket || ''));
          return json(response, 403, { error: 'That connection ticket is expired or already used.' });
        }
        tickets.delete(String(body.ticket));
        return json(response, 200, { ok: true });
      }

      if (request.method === 'POST' && url.pathname === '/api/rooms/rotate') {
        const body = await readBody(request);
        const room = getRoom(body.code);
        if (!room) return json(response, 404, { error: 'That town code was not found.' });
        if (!room.ownerToken || !safeEqual(body.ownerToken, room.ownerToken)) {
          return json(response, 403, { error: 'Only the town host can rotate this invite code.' });
        }
        let nextCode;
        do { nextCode = makeCode(); } while (getRoom(nextCode));
        room.code = nextCode;
        room.createdAt = room.createdAt || new Date().toISOString();
        await save();
        return json(response, 200, { code: room.code });
      }

      return json(response, 404, { error: 'Not found.' });
    } catch (error) {
      return json(response, error.status || 500, { error: error.message || 'Town service failed.' });
    }
  }

  const server = createServer((request, response) => { void handle(request, response); });

  return {
    server,
    init,
    listen: () => new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(config.httpPort, config.host, () => { server.off('error', reject); resolve(server); });
    }),
    close: () => new Promise((resolve) => {
      for (const room of processes.values()) room.child?.kill?.();
      server.close(() => resolve());
    }),
    getRoomCount: () => rooms.length,
    acceptReady(roomId, token) {
      const room = rooms.find((candidate) => candidate.id === roomId);
      if (!room || !safeEqual(token, room.token)) return false;
      const current = pending.get(roomId) || processes.get(roomId);
      if (current?.resolveReady) current.resolveReady();
      else return false;
      return true;
    },
  };
}

async function launchGodotRoom({ room, port, savePath, readyUrl, servicePort, projectPath, godotBinary }) {
  await mkdir(path.dirname(savePath), { recursive: true });
  const child = spawn(godotBinary, ['--headless', '--path', projectPath], {
    cwd: projectPath,
    stdio: 'ignore',
    env: {
      ...process.env,
      MULTI_ROOM_CODE: room.code,
      MULTI_ROOM_TOKEN: room.token,
      MULTI_ROOM_ID: room.id,
      MULTI_SERVER_PORT: String(port),
      MULTI_ROOM_SAVE_PATH: savePath,
      MULTI_SERVER_READY_URL: readyUrl,
      MULTI_SERVER_AUTHORIZE_URL: `http://127.0.0.1:${servicePort}/internal/rooms/${room.id}/authorize`,
    },
  });
  await new Promise((resolve, reject) => {
    child.once('spawn', resolve);
    child.once('error', reject);
  });
  return child;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const service = createSessionService();
  service.listen().then(() => console.log(`Multi session service listening on ${process.env.MULTI_SESSION_HOST || '0.0.0.0'}:${process.env.MULTI_SESSION_PORT || 8787}`));
  const shutdown = async () => { await service.close(); process.exit(0); };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
