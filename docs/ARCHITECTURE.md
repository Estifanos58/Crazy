# Crazy — Architecture, Sequence Diagrams & Protocol Reference

> **Related Documentation**: [Root README](../README.md) · [Backend Docs](../backend/README.md) · [Frontend Docs](../frontend/README.md) · [Game Rules](RULES.md)

---

## 1. Authoritative Server Model

All match state lives in Redis under `room:<roomId>` with a 4-hour TTL (`14400s`). Clients never mutate decks, hands, or turns directly; they emit intents over Socket.IO and receive sanitized broadcasts from `GameBroadcaster`.

For detailed service internals, UML class/component diagrams, Redis keyspace schemas, and complete Socket.IO payload tables, see [backend/README.md](../backend/README.md). For Next.js App Router, Zustand store, and Socket.IO client recovery details, see [frontend/README.md](../frontend/README.md).

### Core Service Responsibilities

- **`SessionAuthService`**: Verifies persistent credentials (`playerId`, `playerToken`) using `crypto.timingSafeEqual`. Never falls back to `socket.id` when explicit credentials are supplied and invalid.
- **`RoomLockService`**: Protects every room mutation via per-room local Promise queues, Redis `SET lock:room:<roomId> <token> NX PX 5000`, periodic TTL renewal (`2500ms`), monotonic fencing tokens (`INCR lock:fence:<roomId>`), and atomic fenced Lua conditional writes (`SAVE_ROOM_FENCED` / `DELETE_ROOM_FENCED`). Throws `LockAcquisitionError` or `LockLostError` rather than executing unlocked.
- **`RoomService`**: Enforces strict lifecycle transitions (`lobby` → `playing` → `finished`), allocates 6-character unambiguous room IDs atomically with `SET NX EX`, and prevents username-based session takeover on reconnection.
- **`BlunderService`**: Holds illegal plays in server escrow (`room.blunderState`) to prevent card duplication. Persists blunder deadlines in a Redis Sorted Set (`blunder:deadlines`) with one-time startup recovery and local `TimerService` timers resolved idempotently under room locks (no background Redis polling). Client `no-revert` events are unconditionally rejected.
- **`RateLimitService`**: Redis-backed atomic Lua fixed-window rate limits (`rl:<action>:<identifier>`) protecting Socket.IO handshakes, per-IP concurrent connections (`MAX_CONNECTIONS_PER_IP`, default `25`), room creation/joining, anti-enumeration `get-room` miss throttling, failed `rejoin-room` auth throttling, and gameplay events.
- **`GameBroadcaster`**: Single sanitizer building public room views (`PublicRoom`), player-specific authoritative states (`GameStateResponse`), and per-player private broadcasts (`game-started`, `game-update`).
- **`GameOrchestrator`**: Coordinates core turn actions (`playCard`, `takePunishment`, `leaveGame`, `playAgain`) under `RoomLockService`.

---

## 2. Gameplay Sequence Diagrams

### A. Create and Join a Room

```mermaid
sequenceDiagram
    actor Host as Host Browser
    actor Guest as Guest Browser
    participant FE as Next.js + Zustand
    participant SC as SocketController + Zod + RateLimit
    participant RS as RoomService + RoomLockService
    participant RED as Redis

    Host->>FE: Click "Create Table" (username, avatar)
    FE->>SC: connect() + emit "create-room"
    SC->>SC: Validate createRoomSchema & IP rate limit
    SC->>RS: createRoom(username, avatar, socketId)
    RS->>RS: Generate playerId & 24B playerToken
    RS->>RED: SET room:<roomId> <GameRoom JSON> NX EX 14400
    RED-->>RS: OK
    RS-->>SC: { roomId, room (PublicRoom), playerId, playerToken }
    SC-->>FE: Ack { success: true, roomId, room, playerId, playerToken }
    FE->>FE: Save credentials to sessionStorage & route to /room/[roomId]

    Guest->>FE: Open /room/[roomId] or submit code
    FE->>SC: emit "join-room" { roomId, username, avatar }
    SC->>SC: Validate joinRoomSchema & IP rate limit
    SC->>RS: joinRoom(roomId, ...)
    RS->>RED: SET lock:room:<roomId> <token> NX PX 5000 & INCR lock:fence:<roomId>
    RS->>RED: GET room:<roomId>
    RS->>RS: Check !gameStarted, < 8 players, unique username
    RS->>RED: SAVE_ROOM_FENCED_LUA (lock + fence check, EX 14400)
    RS->>RED: RELEASE_LOCK_LUA
    SC-->>Guest: Ack { success: true, room, playerId, playerToken }
    SC-->>Host: Broadcast "player-joined" { player, players }
```

### B. Normal Gameplay (Play Card)

```mermaid
sequenceDiagram
    actor P1 as Active Player
    actor P2 as Other Players
    participant FE as Frontend (useGameLogic + Store)
    participant SC as SocketController + Zod
    participant GO as GameOrchestrator
    participant RL as RoomLockService
    participant RULE as RuleService + CardService
    participant GB as GameBroadcaster
    participant RED as Redis

    P1->>FE: Select card(s) & click Play (optional SuitSelectionModal)
    FE->>SC: emit "play-card" { roomId, playerId, playerToken, cards, chosenSuit }
    SC->>SC: Validate playCardSchema & socket rate limit
    SC->>GO: playCard(...)
    GO->>RL: runWithLock(roomId)
    RL->>RED: Acquire lock:room:<roomId> & INCR lock:fence:<roomId>
    GO->>RED: GET room:<roomId>
    GO->>GO: SessionAuthService.authenticatePlayer (timingSafeEqual)
    GO->>RULE: validateMove(gameState, playerId, cards)
    RULE-->>GO: { valid: true }
    GO->>RULE: applyCardEffects(state, playerId, cards, chosenSuit)
    GO->>GO: Check empty hand -> assign rank / gameOver
    GO->>RED: SAVE_ROOM_FENCED_LUA (room:<roomId>, room:fence:<roomId>)
    GO->>GB: Emit "game-event" (card-played / special effects / game-over)
    GB-->>P1: Private "game-update" (yourCards updated)
    GB-->>P2: Private "game-update" (only P1 cardCount updated)
    GO-->>P1: Ack { success: true, isBlunder: false }
    RL->>RED: RELEASE_LOCK_LUA
```

### C. Blunder Escrow, Challenge & Server Timeout Resolution

```mermaid
sequenceDiagram
    actor Blunderer as Blunderer
    actor Opponent as Opponent
    participant SC as SocketController
    participant GO as GameOrchestrator
    participant BS as BlunderService
    participant RL as RoomLockService
    participant RED as Redis

    Blunderer->>SC: emit "play-card" (illegal move on own turn)
    SC->>GO: playCard(...) under RoomLockService
    GO->>BS: registerBlunderUnlocked(room, player, cards, reason)
    BS->>BS: Move cards from player.cards -> room.blunderState.cards (escrow)
    BS->>RED: ZADD blunder:deadlines <expiresAtMs> <roomId>
    BS->>BS: TimerService.setTimer(8025ms)
    GO->>RED: SAVE_ROOM_FENCED_LUA
    SC-->>Blunderer: Ack { success: true, isBlunder: true }
    SC-->>Opponent: Broadcast "game-event" (invalid-move)

    alt Revert within 5s (revertTimeoutMs)
        Blunderer->>SC: emit "revert-blunder"
        SC->>BS: revertBlunder(roomId, ...) under RoomLockService
        BS->>BS: Return escrowed cards, clear blunderState
        BS->>RED: ZREM blunder:deadlines <roomId>
        BS->>RED: SAVE_ROOM_FENCED_LUA
        BS-->>Blunderer: Broadcast "blunder-reverted" + private "game-update"
    else Opponent calls Crazy within 8s (challengeTimeoutMs)
        Opponent->>SC: emit "call-crazy"
        SC->>BS: callCrazy(roomId, ...) under RoomLockService
        BS->>BS: Return escrowed cards + draw penalty cards (turn stays)
        BS->>RED: ZREM blunder:deadlines <roomId>
        BS->>RED: SAVE_ROOM_FENCED_LUA
        BS-->>Opponent: Broadcast "crazy-called" + private "game-update"
    else Local Timer (or Startup Recovery) expires (>= 8s)
        BS->>RL: runWithLock(roomId) -> handleBlunderTimeout
        BS->>BS: Verify elapsed >= challengeTimeoutMs (idempotent)
        BS->>BS: Return escrowed cards + draw penalty + advance turn
        BS->>RED: ZREM blunder:deadlines <roomId>
        BS->>RED: SAVE_ROOM_FENCED_LUA
        BS-->>Blunderer: Broadcast "blunder-timeout" + private "game-update"
    end
```

### D. Reconnection & Authoritative State Synchronization

```mermaid
sequenceDiagram
    actor Player as Player Browser
    participant FE as ConnectionManager + Store
    participant SC as SocketController
    participant RS as RoomService + SessionAuthService
    participant GB as GameBroadcaster
    participant RED as Redis

    Note over Player,FE: Socket disconnects (network drop or page reload)
    SC->>RS: markPlayerDisconnected(socket.id) under RoomLockService
    RS->>RED: SAVE_ROOM_FENCED_LUA (connected: false)
    SC-->>Player: (other players receive "player-disconnected")

    Note over Player,FE: Browser reconnects / reloads /game/[roomId]
    FE->>FE: Restore { roomId, playerId, playerToken } from sessionStorage
    FE->>SC: connect() -> emit "rejoin-room" { roomId, playerId, playerToken }
    SC->>RS: rejoinRoom(...) under RoomLockService
    RS->>RED: GET room:<roomId>
    RS->>RS: SessionAuthService.verifyToken (crypto.timingSafeEqual)
    RS->>RS: Update socketId, connected: true, join socket rooms
    RS->>RED: SAVE_ROOM_FENCED_LUA
    SC-->>Player: Ack { success: true, room, playerId, playerToken }
    SC-->>Player: Room broadcast "player-rejoined"

    alt Match is active or finished
        FE->>SC: emit "get-game-state" { roomId, playerId, playerToken }
        SC->>GB: buildGameStateResponse(room, player)
        SC-->>Player: Ack { success: true, gameState (yourCards, blunderState, rankings) }
        FE->>FE: Replace client store with authoritative state
    end
```

---

## 3. Health Checks & Observability

- `GET /health` & `GET /health/live`: Zero-Redis process liveness probe (`200 OK`), used by container `HEALTHCHECK`s so frequent checks generate zero Redis commands.
- `GET /health/ready`: Redis-dependent readiness probe executing `PING` against Redis (`200 OK` with `store`, `activeConnections`, and local `pendingBlunderTimers` when ready; `503 Service Unavailable` when required Redis is unreachable).
- `GET /metrics`: Operational metrics in Prometheus exposition format (`Accept: application/json` returns JSON; optionally protected with `Authorization: Bearer <METRICS_TOKEN>` checked via `crypto.timingSafeEqual`).
- **Structured Logging**: JSON log lines via `backend/src/utils/logger.ts` with `pid` metadata and automatic redaction of sensitive keys (`playerToken`, `token`, `lockToken`, `password`, `authorization`, `cards`, `yourCards`).
