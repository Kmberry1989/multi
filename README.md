# Multi: Neighborhood Hangout

**Multi** is a desktop-first online hangout for friends. Meet in a shared 3D town, play a quick activity together, earn decorations, and return later to keep building the same private neighborhood.

The town is the home base. Board turns and short microgame rounds are the first activity path; karting and brawling remain in the project as optional modes while the core friend session is brought together.

## The session loop

1. Choose a neighbor and create a private town, or enter a friend’s 8-character code.
2. Meet in the town plaza and chat, explore, garden, or visit the shared homes.
3. Start the board activity and its short microgame rounds from the town activity flow.
4. Use the rewards for cosmetic and town decoration progress.
5. Leave and return later; the group town is saved by its dedicated server.

Town codes are private invite credentials. Share them with people you trust. A code can be rotated to invalidate the old invite. Multi has no public room browser or account system in this first version.

## Requirements

- Godot **4.7** (the project is authored for Godot 4.7; older 4.5 notes are obsolete).
- Node.js 20 or newer for the local session service.
- For internet play, one Linux host running the session service and Godot dedicated servers, with HTTPS for the service and the configured UDP port range open.

## Run locally

Start the room service in one terminal:

```bash
cd session-service
npm start
```

Open the project in Godot and run it. Choose a character, then select **Create Town**. A second game instance can join with the displayed town code. Use Godot’s multiple-run instances for a same-machine check.

The default service URL is `http://127.0.0.1:8787`, set by `multi/session_service_url` in `project.godot`. The local service creates one headless Godot process per town, assigns a UDP port from `19000–19099`, and stores private town state in `session-service/.data/`. The service requires the Godot executable on `PATH` and launches this project directory.

## Host the service

Run the service and game processes together on a persistent Linux machine. Put an HTTPS reverse proxy in front of the HTTP service and route the configured UDP range to that machine. Set:

| Variable | Purpose | Default |
| --- | --- | --- |
| `MULTI_SESSION_HOST` | HTTP bind address | `0.0.0.0` |
| `MULTI_SESSION_PORT` | HTTP service port | `8787` |
| `MULTI_PUBLIC_HOST` | Public hostname or IP returned to game clients | `127.0.0.1` |
| `MULTI_UDP_PORT_START` / `MULTI_UDP_PORT_END` | Dedicated-server UDP range | `19000` / `19099` |
| `MULTI_MAX_ACTIVE_ROOMS` | Concurrent room process limit | `20` |
| `MULTI_SESSION_DATA_DIR` | Persistent room registry and town save root | `session-service/.data` |
| `MULTI_PROJECT_PATH` | Godot project launched for each room | Repository root |
| `MULTI_GODOT_BIN` | Godot executable | `godot` |

Set `multi/session_service_url` in the exported game to the deployed HTTPS service URL before distributing it. Vercel can host a landing page, but it cannot run these persistent Godot server processes or expose their UDP ports.

## Session service API

- `POST /api/rooms` creates a private group town and starts its dedicated server.
- `POST /api/rooms/join` accepts `{ "code": "ABCDEFGH" }` and returns the connection details.
- `POST /api/rooms/rotate` accepts the current code plus the `ownerToken` returned only by `POST /api/rooms`, then returns a replacement invite code. Joining clients never receive the owner token.
- `GET /health` reports service health and active server count.

The service stores stable group IDs and room tokens separately from invite codes. A rotated code keeps the same town save. Dedicated servers verify the room token before registering players; town state is server-authoritative and saved to the configured persistent data directory.

Run the service checks with:

```bash
cd session-service
npm test
```

## Controls

- `W` `A` `S` `D`: move
- `Shift`: run
- `Space`: jump
- `Esc`: quit
- `Ctrl`: hide or show chat
- `B`: toggle inventory

Touch controls remain available in the project but are not the first release target.

## Current scope

This repository contains the Godot game and the self-hostable session service. The public internet service has not been deployed from this repo, so remote codes only work after the service and dedicated-server host are configured. No matchmaking, account system, paid economy, or gameplay advantage purchases are part of the current concept.

See `BOARD_GAME_README.md` and `BOARD_GAME_QUICKSTART.md` for the existing board-game implementation. See `CONTRIBUTING.md` for contribution guidance.
