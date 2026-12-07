# Crazy Game Backend

Authoritative **TypeScript + Express + Socket.IO + Redis** backend for the Crazy real-time multiplayer card game.

> **Related Documentation**
> - [Root README](../README.md) — Project overview, system architecture, and Docker Compose deployment
> - [Architecture & Sequence Diagrams](../docs/ARCHITECTURE.md) — End-to-end gameplay sequence diagrams & protocol overview
> - [Game Rules & Presets](../docs/RULES.md) — Complete card mechanics and rule presets
> - [Frontend Documentation](../frontend/README.md) — Next.js 15 App Router client architecture

---

## 1. Backend Overview

The backend is **strictly server-authoritative**: clients never mutate decks, player hands, turn order, punishment stacks, or blunder timers directly. Clients emit validated intents over Socket.IO, and the server serializes mutations per room, enforces game rules, persists state in Redis, and broadcasts sanitized views.

### Server Initialization (`backend/src/server.ts`)
1. Loads environment variables via `dotenv/config`.
2. Creates an Express app with `cors` (configured via `parseCorsOrigins()`), optional `trust proxy` (`TRUST_PROXY=true`), and an HTTP server.
3. Initializes `Socket.IO` Server (`pingTimeout: 60000`, `pingInterval: 25000`, `upgradeTimeout: 30000`, `maxHttpBufferSize: 100000`, transports `['websocket', 'polling']`).
4. Registers HTTP routes: `GET /`, `GET /health`, `GET /health/live`, `GET /health/ready`, and `GET /metrics`.
5. Registers Socket.IO handlers via `SocketController`, runs one-time startup recovery of any pending blunder deadlines from Redis (`await BlunderService.recoverDeadlines(io)` — which lazily initializes the Redis connection when configured), and starts listening without any background Redis polling.
6. Handles `SIGTERM` and `SIGINT` gracefully by clearing in-memory timers, closing Socket.IO, disconnecting Redis, and closing the HTTP server.

### Shared Contracts & Runtime Validation
- TypeScript types in [`shared/types/game.types.ts`](../shared/types/game.types.ts) and [`shared/types/socket.types.ts`](../shared/types/socket.types.ts) are compiled alongside `backend/src/` (`rootDir: ".."` in `backend/tsconfig.json`).
- Every incoming Socket.IO payload is validated at runtime against strict Zod schemas in [`backend/src/validation/socket.schemas.ts`](src/validation/socket.schemas.ts) before any service is invoked.

---

## 2. Architecture

### Directory Structure

```text
backend/src/
├── config/
│   └── redis.ts                     # Redis connection, TLS, retry policy & non-prod memory fallback
├── controllers/
│   ├── socket.controller.ts         # Socket.IO handshake/event middleware & handler registration
│   └── handlers/                    # Per-event Socket.IO handlers
│       ├── blunder.handler.ts       # revert-blunder
│       ├── crazy-call.handler.ts    # call-crazy
│       ├── create-room.handler.ts   # create-room
│       ├── join-room.handler.ts     # join-room & get-room
│       ├── leave-game.handler.ts    # leave-game
│       ├── no-revert.handler.ts     # no-revert (unconditionally rejected)
│       ├── play-again.handler.ts    # play-again
│       ├── play-card.handler.ts     # play-card
│       ├── punishment.handler.ts    # take-punishment
│       ├── reconnection.handler.ts  # rejoin-room, get-game-state, disconnect
│       └── start-game.handler.ts    # start-game
├── services/
│   ├── room.service.ts              # Room creation, joining, starting, reconnection, fenced persistence
│   ├── lock.service.ts              # Local queue + Redis SET NX PX + TTL renewal + fencing tokens
│   ├── session-auth.service.ts      # Timing-safe playerToken verification
│   ├── game.orchestrator.ts         # Locked turn execution, game-over, leave & replay flows
│   ├── blunder.service.ts           # Server escrow, revert/challenge windows, durable ZSET deadlines
│   ├── game-broadcaster.service.ts  # Public/private state sanitization & Socket.IO dispatch
│   ├── rule.service.ts              # Rule config merging & delegation to validators/handlers
│   ├── card.service.ts              # 52-card deck, crypto.randomInt Fisher-Yates shuffle, draw/reshuffle
│   ├── rate-limit.service.ts        # Atomic Lua fixed-window rate limits & per-IP connection caps
│   ├── timer.service.ts             # In-process timeout registry (.unref())
│   ├── handlers/
│   │   ├── crazy-challenge.handler.ts
│   │   ├── punishment.handler.ts
│   │   └── special-effects.handler.ts
│   ├── managers/
│   │   └── game-state.manager.ts    # Turn rotation & active-player traversal
│   └── validators/
│       └── move.validator.ts        # Turn, hand ownership, punishment & multi-drop validation
├── types/
│   └── game.types.ts                # Server-only models (GameRoom, ServerPlayer, GameState)
├── utils/
│   ├── card-selector.ts             # CardSelector rank/suit matching
│   ├── logger.ts                    # Structured JSON logger with secret/hand redaction
│   ├── metrics.ts                   # Prometheus/JSON counters & gauges
│   └── rule-builder.ts              # RuleBuilder, RulePresets, RuleValidator
├── validation/
│   └── socket.schemas.ts            # Zod schemas for all Socket.IO events & RuleConfig
└── server.ts                        # Express, HTTP, Socket.IO, health/metrics & shutdown
```

### UML Component Diagram

```mermaid
flowchart TB
    subgraph Transport["Transport & Validation Layer"]
        SC["SocketController"]
        ZOD["Zod Schemas (socket.schemas.ts)"]
        RL["RateLimitService"]
        HD["Socket Event Handlers (11 modules)"]
    end

    subgraph Orchestration["Orchestration & Lifecycle Layer"]
        GO["GameOrchestrator"]
        RS["RoomService"]
        BS["BlunderService"]
        GB["GameBroadcaster"]
    end

    subgraph Domain["Domain Rules & Security Layer"]
        SA["SessionAuthService"]
        RLS["RoomLockService"]
        RULE["RuleService (MoveValidator, SpecialEffects, Punishment, GameStateManager)"]
        CS["CardService"]
        TS["TimerService"]
    end

    subgraph Infrastructure["Storage Layer"]
        RED["RedisService (node-redis / non-prod memory fallback)"]
    end

    SC --> RL
    SC --> ZOD
    SC --> HD
    HD --> RS
    HD --> GO
    HD --> BS
    HD --> GB
    HD --> SA

    GO --> RLS
    GO --> RS
    GO --> RULE
    GO --> CS
    GO --> BS
    GO --> GB
    GO --> SA

    RS --> RLS
    RS --> SA
    RS --> CS
    RS --> RULE
    RS --> RED

    BS --> RLS
    BS --> RS
    BS --> RULE
    BS --> GB
    BS --> TS
    BS --> RED

    RLS --> RED
    RL --> RED
```

---

## 3. Core Services

| Service | File | Responsibilities |
| :--- | :--- | :--- |
| `RoomService` | [`room.service.ts`](src/services/room.service.ts) | Allocates 6-char unambiguous room IDs (`23456789ABCDEFGHJKLMNPQRSTUVWXYZ`) atomically with `SET NX EX`, enforces `MAX_PLAYERS = 8`, validates host-only `startGameAuthorized`, deals cards, handles strict `rejoinRoom` auth, and persists rooms via `RoomLockService` when locked. |
| `GameOrchestrator` | [`game.orchestrator.ts`](src/services/game.orchestrator.ts) | Wraps `playCard`, `takePunishment`, `leaveGame`, and `playAgain` in `RoomLockService.runWithLock`, coordinates `RuleService`, `BlunderService`, player finishing/rankings, and `GameBroadcaster`. |
| `RuleService` | [`rule.service.ts`](src/services/rule.service.ts) | Merges `RulePresetName` + custom `RuleConfig` over defaults, delegates move legality to `MoveValidator`, punishment stacking to `PunishmentChainManager`, card effects to `SpecialEffectsHandler`, and turn advancement to `GameStateManager`. |
| `CardService` | [`card.service.ts`](src/services/card.service.ts) | Creates standard 52-card decks (`${rank}-${suit}`), shuffles using Fisher-Yates with `crypto.randomInt`, deals starting hands (+1 extra card to first player), and auto-reshuffles the discard pile (preserving `topCard`) when the deck empties. |
| `RoomLockService` | [`lock.service.ts`](src/services/lock.service.ts) | Serializes per-room async operations via an in-process Promise queue (`localQueues`), acquires Redis distributed locks (`SET NX PX`), mints monotonic fencing tokens, renews TTLs in the background, and executes fenced Lua saves/deletes. |
| `SessionAuthService` | [`session-auth.service.ts`](src/services/session-auth.service.ts) | Verifies `playerToken` using `crypto.timingSafeEqual`. Rejects invalid explicit credentials without falling back to `socket.id`; falls back to `socket.id` only when neither `playerId` nor `playerToken` is provided. |
| `BlunderService` | [`blunder.service.ts`](src/services/blunder.service.ts) | Places illegal plays in server escrow (`room.blunderState`), schedules local `TimerService` timers, persists deadlines in Redis Sorted Set `blunder:deadlines` for one-time startup recovery, and resolves `revertBlunder`, `callCrazy`, and `handleBlunderTimeout` under room lock. |
| `GameBroadcaster` | [`game-broadcaster.service.ts`](src/services/game-broadcaster.service.ts) | Single sanitizer producing `PublicRoom` and `GameStateResponse`. Dispatches private `game-started` and `game-update` payloads per socket/player room (`player:${playerId}`), ensuring opponent hands and `token` values are never leaked. |
| `RateLimitService` | [`rate-limit.service.ts`](src/services/rate-limit.service.ts) | Enforces per-IP concurrent connection caps (`MAX_CONNECTIONS_PER_IP`, default `25`) and atomic Lua fixed-window rate limits (`rl:<action>:<identifier>`) across handshake, discovery, auth failures, and gameplay events. Fails closed on Redis errors. |
| `TimerService` | [`timer.service.ts`](src/services/timer.service.ts) | Tracks in-process `NodeJS.Timeout` handles (`.unref()`ed) keyed by room and timer ID, supporting targeted cancellation and shutdown cleanup. |

---

## 4. Domain Model & UML Class Diagram

The backend separates **private server-authoritative models** (`backend/src/types/game.types.ts`) from **public/sanitized client contracts** (`shared/types/game.types.ts`):
- `ServerPlayer` holds `token` (session secret), `socketId`, and full `cards: Card[]`.
- `GameRoom` holds `deck`, `pile`, `blunderState`, `lastSuitChangedBy`, and `ServerPlayer[]`.
- `GameBroadcaster` strips `token`, `socketId`, `deck`, and opponent `cards` before emitting `PublicRoom`, `Player` (only `cardCount`), `GameStartedPayload`, `GameUpdatePayload`, or `GameStateResponse` (where `yourCards` contains only the authenticated recipient's hand).

```mermaid
classDiagram
    class GameRoom {
        +string roomId
        +string creatorId
        +ServerPlayer[] players
        +ServerPlayer[] finishedPlayers
        +boolean gameStarted
        +boolean gameOver
        +string currentTurn
        +Suit currentSuit
        +TurnDirection turnDirection
        +Card[] deck
        +Card[] pile
        +PunishmentChain punishmentChain
        +BlunderState blunderState
        +RuleConfig ruleConfig
        +GameRules rules
        +number drawCount
        +string lastSuitChangedBy
        +number createdAt
    }

    class ServerPlayer {
        <<Server Private>>
        +string id
        +string token
        +string username
        +string avatar
        +Card[] cards
        +boolean isCreator
        +number rank
        +number finishedAt
        +string socketId
        +boolean connected
    }

    class GameState {
        <<Server Internal>>
        +string roomId
        +ServerPlayer[] players
        +Card[] deck
        +Card[] pile
        +string currentTurn
        +Suit currentSuit
        +TurnDirection turnDirection
        +PunishmentChain punishmentChain
        +RuleConfig ruleConfig
        +boolean gameStarted
        +boolean gameEnded
        +string winner
        +string lastSuitChangedBy
    }

    class PublicRoom {
        <<Client Sanitized>>
        +string roomId
        +string creatorId
        +Player[] players
        +RankedPlayer[] finishedPlayers
        +boolean gameStarted
        +boolean gameOver
        +string currentTurn
        +Suit currentSuit
        +TurnDirection turnDirection
        +GameRules rules
        +RuleConfig ruleConfig
        +number deckCount
        +number pileCount
        +Card topCard
        +number createdAt
    }

    class Player {
        <<Client Sanitized>>
        +string id
        +string username
        +string avatar
        +number cardCount
        +boolean isCreator
        +number rank
        +number finishedAt
        +boolean connected
    }

    class RankedPlayer {
        <<Client Sanitized>>
        +string id
        +string username
        +string avatar
        +number rank
        +number finishedAt
    }

    class Card {
        +Suit suit
        +Rank rank
        +string id
    }

    class BlunderState {
        +boolean active
        +string playerId
        +Card[] cards
        +string reason
        +number penalty
        +number timestamp
        +number revertTimeoutMs
        +number challengeTimeoutMs
    }

    class PunishmentChain {
        +boolean active
        +number amount
        +Card[] cards
    }

    class GameRules {
        +number cardsPerPlayer
        +string customRules
        +RulePresetName rulePreset
    }

    class RuleConfig {
        +PunishmentConfig punishment
        +SpecialCardsConfig specialCards
        +CrazyChallengeConfig crazyChallenge
        +number illegalTurnPenalty
        +boolean allowDropAllSameSuit
        +boolean winOnEmpty
    }

    GameRoom "1" *-- "1..8" ServerPlayer : players
    GameRoom "1" *-- "0..1" BlunderState : blunderState
    GameRoom "1" *-- "0..1" PunishmentChain : punishmentChain
    GameRoom "1" *-- "0..1" GameRules : rules
    GameRoom "1" *-- "0..1" RuleConfig : ruleConfig
    GameRoom "1" *-- "*" Card : deck / pile
    ServerPlayer "1" *-- "*" Card : cards
    BlunderState "1" *-- "*" Card : escrowed cards
    PunishmentChain "1" *-- "*" Card : stacked cards
    PublicRoom "1" *-- "1..8" Player : sanitized players
    PublicRoom "1" *-- "*" RankedPlayer : finishedPlayers
    PublicRoom ..> GameRoom : sanitized from
    Player ..> ServerPlayer : strips token & cards
```

---

## 5. Game Engine Mechanics

1. **Deck Creation & CSPRNG Shuffling (`CardService`)**:
   - Generates 52 cards (`hearts`, `diamonds`, `clubs`, `spades` × `A, 2..10, J, Q, K`) with IDs `${rank}-${suit}`.
   - Shuffles via Fisher-Yates using `crypto.randomInt(0, i + 1)`.
   - Deals `cardsPerPlayer` (1–15, default 7; bounded by `cardsPerPlayer * players.length + 1 <= 52`) to each player, plus **1 extra card** to `players[0]` (`currentTurn`).
   - When `drawCards` exhausts `deck`, it automatically recycles `pile` (keeping `topCard` on the table) and reshuffles.
2. **Move Validation (`MoveValidator`)**:
   - Rejects out-of-turn plays (`canChallengeCrazy: false`), duplicate card IDs, and cards not in the player's hand.
   - **Active Punishment Chain**: Only `aceSpadeCard` (`A♠`) or a matching-suit `rank2Cards` (`2`) is legal (`2♠` can counter `A♠`; `A♠` can counter `2♠` or any `2`).
   - **Multi-Card Drop**: Requires `allowDropAllSameSuit: true`, at least one card matching `dropCards` (`7`), and all cards sharing the same suit matching `currentSuit`.
   - **Single Card Play**: Legal if `pile` is empty, `card.suit === currentSuit`, `card.rank === topCard.rank`, or `card` matches `suitChangeCards` (`J`, `8`).
3. **Special Card Effects (`SpecialEffectsHandler`)**:
   - `reverseCards` (`5`, plus `Q` in `chaos`): Flips `turnDirection`. In a 2-active-player match, acts as a Skip so the player goes again immediately. Ignored during multi-card drops.
   - `skipCards` (`7`, plus `K` in `chaos`): Advances past the next active player. Ignored during multi-card drops.
   - `suitChangeCards` (`J`, `8`, plus `A` in `chaos`): Applies `chosenSuit` unless the immediately preceding play was also a suit change by the previous player (`lastSuitChangedBy`), in which case it falls back to `card.suit`.
4. **Blunder Escrow, Challenges & Timers (`BlunderService`)**:
   - When an active-turn player plays an illegal card combination (`canChallengeCrazy: true`) and `crazyChallenge.enabled` is true, the cards are **removed from `player.cards` and placed into `room.blunderState.cards`** (escrow) to prevent card duplication.
   - **Revert Window (`DEFAULT_REVERT_TIMEOUT_MS = 5000` ms)**: Blunderer may emit `revert-blunder` to reclaim escrowed cards without penalty.
   - **Challenge Window (`DEFAULT_CHALLENGE_TIMEOUT_MS = 8000` ms)**: Any active opponent may emit `call-crazy` to return the escrowed cards to the blunderer and force them to draw `crazyChallenge.penalty` cards (turn remains with the blunderer).
   - **Server Timeout (`8025` ms local timer + durable Redis ZSET `blunder:deadlines`)**: Automatically returns escrowed cards, draws `crazyChallenge.penalty` cards, and advances the turn under distributed room lock.
5. **Rule Presets (`RulePresets` in `rule-builder.ts`)**:
   - `standard`: `A♠` +5, `2` +2, `5` Reverse, `7` Skip/Multi-drop, `J`/`8` Wild, Crazy penalty +2.
   - `beginner`: `A♠` +3, `2` +1, Crazy penalty +1.
   - `hardcore`: `A♠` +7, `2` +3, Crazy penalty +3.
   - `chaos`: Adds `Q` Reverse, `K` Skip, all `A` Wild.
   - `classic`: Pure suit/rank matching — no punishments (`0`, `[]`), no special cards (`[]`), no multi-drop (`false`), no Crazy challenge (`false`).
6. **Completion & Rankings**:
   - When `winOnEmpty` is true and a player's hand reaches `0` cards, they are assigned `rank` (`1, 2, ...`) and moved to `finishedPlayers`. Play continues until `<= 1` active player remains, at which point the final player is ranked and `gameOver` becomes `true`.

---

## 6. Redis Architecture

### Keyspace & Data Model Diagram

```mermaid
flowchart LR
    subgraph Redis["Redis Keyspace (Persistent / Shared)"]
        ROOM["room:&lt;roomId&gt;\nType: String (JSON GameRoom)\nTTL: 14400s (4h)\nWrite: SET NX EX / SAVE_ROOM_FENCED_LUA"]
        RFENCE["room:fence:&lt;roomId&gt;\nType: String (Integer)\nTTL: 14400s (4h)\nTracks last committed fence"]
        LOCK["lock:room:&lt;roomId&gt;\nType: String (16B hex token)\nTTL: 5000ms (PX)\nOps: SET NX PX / RENEW_LOCK_LUA / RELEASE_LOCK_LUA"]
        LFENCE["lock:fence:&lt;roomId&gt;\nType: String (Integer counter)\nTTL: None\nOp: INCR on lock acquire"]
        BLUNDER["blunder:deadlines\nType: Sorted Set (ZSET)\nScore: expiresAtMs | Member: roomId\nOps: ZADD / ZREM / ZRANGEBYSCORE"]
        RL["rl:&lt;action&gt;:&lt;identifier&gt;\nType: String (Integer counter)\nTTL: windowMs (PEXPIRE)\nOp: RATE_LIMIT_INCR_LUA"]
    end

    subgraph Memory["In-Process Memory (Per Backend Instance)"]
        LQ["RoomLockService.localQueues\nMap&lt;roomId, Promise&gt;"]
        ALS["RoomLockService.lockContext\nAsyncLocalStorage&lt;ActiveRoomLock&gt;"]
        TM["TimerService.timers\nMap&lt;timerKey, NodeJS.Timeout&gt;"]
        CON["RateLimitService.activeConnectionsByIp\nMap&lt;ip, number&gt;"]
    end

    LOCK -->|mints monotonic token| LFENCE
    LOCK -->|verified by Lua| ROOM
    LFENCE -->|compared against| RFENCE
    BLUNDER -->|recovered on startup & resolved under| LOCK
```

### Locking, Fencing & Atomic Lua Scripts (`lock.service.ts`, `rate-limit.service.ts`)

Every room mutation executes inside `RoomLockService.runWithLock(roomId, fn)`:
1. **Local Queue Serialization**: Chains an in-process Promise per `roomId` (`localQueues`) and cleans up immediately upon completion.
2. **Distributed Lock + Fencing**: Acquires `lock:room:<roomId>` (`SET ... NX PX 5000`, retry every `30ms` up to `4000ms`) and immediately increments `lock:fence:<roomId>` (`INCR`). Throws `LockAcquisitionError` if contention times out or Redis is unavailable—**never** executes unlocked.
3. **Background TTL Renewal**: Renews `lock:room:<roomId>` every `max(80, floor(ttlMs / 2))` ms (`2500ms` default) via `RENEW_LOCK_LUA`. If renewal returns `0`, marks the `AsyncLocalStorage` context `lost = true` (`LockLostError`).
4. **Fenced Conditional Persistence**:
   - `SAVE_ROOM_FENCED_LUA`: Atomically verifies `GET lock:room:<roomId> == lockToken` **and** `myFence >= GET room:fence:<roomId>`, then writes `room:<roomId>` and `room:fence:<roomId>` with `EX 14400`.
   - `DELETE_ROOM_FENCED_LUA`: Atomically verifies lock ownership and fence before deleting `room:<roomId>` and `room:fence:<roomId>`.
   - `RELEASE_LOCK_LUA`: Compare-and-delete on `lock:room:<roomId>`.
   - `RATE_LIMIT_INCR_LUA`: Atomically increments `rl:<action>:<identifier>`, sets `PEXPIRE` on first hit, and repairs missing TTLs (`pttl < 0`).

### Durable Blunder Recovery, Lazy Connection & Fallback Policy
- **Restart Recovery & Local Timers**: Newly registered blunder deadlines persist in `blunder:deadlines` for crash/restart durability and resolve via local `TimerService` timers (`handleBlunderTimeout` under `RoomLockService` + fencing). On startup (`server.ts`), `BlunderService.recoverDeadlines(io)` performs a one-time scan of `blunder:deadlines` to resolve expired blunders and reschedule future timers—eliminating continuous 1-second Redis polling.
- **Lazy Redis Connection & Concurrency**: `RedisService` (`config/redis.ts`) validates environment policy on startup without opening a socket until a Redis-dependent operation runs (`ensureConnected()`), coalesces concurrent connection attempts into a single shared in-flight promise, reuses the open connection during activity, and reconnects lazily if the connection drops.
- **In-Memory Fallback Policy (`config/redis.ts`)**:
  - In `NODE_ENV=production`: Redis is **strictly mandatory**. Setting `ALLOW_MEMORY_STORE=true`, `REDIS_USE_MEMORY=true`, or `REDIS_REQUIRED=false` throws a fatal startup error, and connection failures never silently fall back to memory.
  - In `development`/`test`: In-memory store (which mirrors the Lua scripts and ZSET operations in-process) is used **only** when explicitly opted in (`ALLOW_MEMORY_STORE=true` or `REDIS_USE_MEMORY=true`), or in `test` when `REDIS_URL` is unset.

---

## 7. Socket.IO Protocol Reference

All events are validated with Zod (`backend/src/validation/socket.schemas.ts`) and rate-limited by `RateLimitService` (`IP_SCOPED_EVENTS`: `create-room`, `join-room`, `get-room`, `rejoin-room`, `no-revert`; all other events are socket-scoped).

### Room Creation & Discovery

| Event | Payload | Auth & Limits | Processing & Emitted Events | Ack Response |
| :--- | :--- | :--- | :--- | :--- |
| `create-room` | `{ username: string (1..24), avatar: string (1..16) }` | None; IP limit `10 / 60s` | Generates 6-char `roomId` (`SET NX EX`), creates `playerId` + `playerToken`, joins socket to `roomId` & `player:${playerId}` | `{ success, roomId, room, playerId, playerToken }` |
| `get-room` | `roomId: string` (`4..32`, `[a-zA-Z0-9_-]+`) | None; IP limit `15 / 60s` + `get-room-miss` (`8 / 60s`) | Reads `room:<roomId>` and returns sanitized `PublicRoom` | `{ success, room }` |

### Joining & Leaving Rooms

| Event | Payload | Auth & Limits | Processing & Emitted Events | Ack Response |
| :--- | :--- | :--- | :--- | :--- |
| `join-room` | `{ roomId, username, avatar }` | Blocked if `get-room-miss` exhausted; IP limit `20 / 60s` | Acquires lock; requires `!room.gameStarted`, `< 8` players, unique username; joins socket rooms; emits `player-joined` to `roomId` | `{ success, room, playerId, playerToken }` |
| `leave-game` | `{ roomId, playerId?, playerToken?, isCreator? }` | `SessionAuthService`; socket limit `20 / 60s` | Acquires lock; if authenticated `player.id === room.creatorId`, deletes room, clears blunder deadline & emits `game-terminated` to `roomId`; otherwise removes player, transfers host if needed, updates turn/gameOver, emits `player-left`, `game-event`, and `game-update` | `{ success: true }` |

### Reconnection & Session Recovery

| Event | Payload | Auth & Limits | Processing & Emitted Events | Ack Response |
| :--- | :--- | :--- | :--- | :--- |
| `rejoin-room` | `{ roomId, playerId?, playerToken?, username?, avatar? }` | Blocked if `rejoin-auth-fail` (`10 / 5m`) exhausted; IP limit `25 / 60s` | Acquires lock; if credentials supplied, verifies `playerToken` via `timingSafeEqual` (works in lobby, active, or finished games); without credentials, allows new join only in lobby; updates `socketId` & `connected: true`; emits `player-rejoined` to `roomId` | `{ success, room, playerId, playerToken }` |
| `get-game-state` | `{ roomId, playerId?, playerToken? }` | `SessionAuthService`; socket limit `30 / 10s` | Reads room and returns player-specific `GameStateResponse` (including `yourCards`, `isFinished`, `rank`, and active `blunderState` info) | `{ success, gameState }` |
| `disconnect` | *(Socket.IO built-in)* | Releases IP connection slot | Searches active rooms for `socket.id`; under room lock, sets `connected: false` and emits `player-disconnected` to `roomId` | N/A |

### Starting Games & Replay

| Event | Payload | Auth & Limits | Processing & Emitted Events | Ack Response |
| :--- | :--- | :--- | :--- | :--- |
| `start-game` | `{ roomId, playerId?, playerToken?, cardsPerPlayer (1..15), customRules? (<=500), rulePreset?, ruleConfig? }` | Creator-only via `SessionAuthService`; socket limit `15 / 60s` | Acquires lock; requires `!room.gameStarted`, `>= 2` players, `cardsPerPlayer * players + 1 <= 52`; shuffles & deals; emits private `game-started` to each player | `{ success: true }` |
| `play-again` | `{ roomId, playerId?, playerToken? }` | Creator-only via `SessionAuthService`; socket limit `15 / 60s` | Acquires lock; requires `room.gameOver === true` and `>= 2` players; resets hands/pile/deck, preserves `rules`/`ruleConfig`, restarts match, emits private `game-started` to each player | `{ success: true }` |

### Gameplay, Punishment & Blunder Actions

| Event | Payload | Auth & Limits | Processing & Emitted Events | Ack Response |
| :--- | :--- | :--- | :--- | :--- |
| `play-card` | `{ roomId, playerId?, playerToken?, cards (1..13), chosenSuit? }` | `SessionAuthService` + active `currentTurn`; socket limit `60 / 10s` | Acquires lock; validates move. If illegal & `crazyChallenge.enabled`, escrows cards in `BlunderService` (`isBlunder: true`) and emits `invalid-move`. Otherwise updates pile/effects/finishing/gameOver and emits `game-event` + private `game-update` | `{ success: true, isBlunder }` |
| `take-punishment` | `{ roomId, playerId?, playerToken? }` | `SessionAuthService` + active `currentTurn`; socket limit `40 / 10s` | Acquires lock; if `punishmentChain.active`, draws penalty cards & keeps turn; else if `drawCount >= 1`, passes turn; else draws 1 card (`drawCount = 1`) & keeps turn. Emits `game-event` + private `game-update` | `{ success: true }` |
| `revert-blunder` | `{ roomId, playerId?, playerToken? }` | `SessionAuthService` + blunderer only; socket limit `20 / 10s` | Acquires lock; checks `elapsed <= revertTimeoutMs` (5s); returns escrowed cards, clears blunder & deadline, emits `blunder-reverted` + `game-update` | `{ success: true }` |
| `call-crazy` | `{ roomId, playerId?, playerToken? }` | `SessionAuthService` + active non-blunderer; socket limit `20 / 10s` | Acquires lock; checks `elapsed <= challengeTimeoutMs` (8s); returns escrowed cards + draws penalty for blunderer (turn stays with blunderer); emits `crazy-called` + `game-update` | `{ success: true }` |
| `no-revert` | `{ roomId, playerId?, playerToken? }` | IP limit `10 / 60s` | Unconditionally rejected; blunder timeouts are server-authoritative | `{ success: false, error: "Blunder timeouts are resolved automatically by the server" }` |

---

## 8. Security Architecture

- **Timing-Safe Session Auth**: `playerToken` (24-byte `crypto.randomBytes` base64url) is compared using `crypto.timingSafeEqual` in `SessionAuthService`. Reconnection requires matching `playerId` + `playerToken`; username-based session takeover is blocked.
- **State & Secret Isolation**: `GameBroadcaster` strips `token`, `socketId`, `deck`, and other players' hands from all broadcasts.
- **Input Validation**: All Socket.IO payloads are parsed with strict Zod schemas (`socket.schemas.ts`), rejecting unexpected fields on `ruleConfig` and bounding string/array lengths.
- **Concurrency & Stale-Write Protection**: `RoomLockService` guarantees no room mutation runs without an active Redis lock and monotonic fencing token.
- **Rate Limiting & DoS Caps**: `MAX_CONNECTIONS_PER_IP` (default 25), `maxHttpBufferSize` (100 KB), and 16 Redis Lua rate-limit buckets protect against floods and room-ID enumeration.
- **Log Redaction**: `utils/logger.ts` outputs structured JSON with `pid` and automatically redacts `playerToken`, `token`, `lockToken`, `password`, `authorization`, `cards`, and `yourCards`.

---

## 9. Operations, Testing & Development

### HTTP Health & Metrics Endpoints
- `GET /health` and `GET /health/live`: Zero-Redis liveness probe (`200 OK`, `{ status: 'ok', uptimeSeconds, timestamp }`). Used by Docker/Compose `HEALTHCHECK`s so frequent probes never generate Redis traffic.
- `GET /health/ready`: Redis-dependent readiness probe running `redisService.ping()`. Returns `200 OK` with `store`, `activeConnections`, and in-process `pendingBlunderTimers`, or `503 Service Unavailable` when required Redis is unreachable.
- `GET /metrics`: Operational metrics (`crazy_uptime_seconds`, `crazy_active_socket_connections`, and 16 counters). Returns Prometheus `text/plain` by default or JSON when `Accept: application/json` is sent. Protected by `Authorization: Bearer <METRICS_TOKEN>` (`crypto.timingSafeEqual`) when `METRICS_TOKEN` is set.

### Environment Variables

| Variable | Default | Description |
| :--- | :--- | :--- |
| `PORT` | `3001` | HTTP & Socket.IO listen port |
| `REDIS_URL` | `redis://localhost:6379` | Redis URL (`redis://` or `rediss://` for TLS) |
| `REDIS_REQUIRED` | `true` (dev) | Set `false` in dev/test to allow memory fallback; forbidden in `production` |
| `ALLOW_MEMORY_STORE` | *(unset)* | Set `true` in non-production to opt into in-memory store; forbidden in `production` |
| `REDIS_USE_MEMORY` | *(unset)* | Alias for `ALLOW_MEMORY_STORE`; forbidden in `production` |
| `CORS_ORIGIN` | `http://localhost:3000` | Allowed origin(s), comma-separated |
| `TRUST_PROXY` | `false` | Set `true` behind a reverse proxy to read `X-Forwarded-For` |
| `MAX_CONNECTIONS_PER_IP` | `25` | Max concurrent Socket.IO connections per IP |
| `METRICS_TOKEN` | *(unset)* | Optional Bearer token protecting `GET /metrics` |
| `LOG_LEVEL` | `info` (prod), `error` (test), `debug` (dev) | Logger threshold (`debug`, `info`, `warn`, `error`) |
| `NODE_ENV` | `development` | Runtime mode (`development`, `test`, `production`) |
| `TEST_REDIS_URL` | *(unset)* | Redis URL used by integration tests in `e2e-and-redis.integration.test.ts` |

### Local Development, Build & Tests

```bash
cd backend
cp .env.example .env
npm ci
npm run dev          # Nodemon watch server on http://localhost:3001
npm run lint         # ESLint v9 + typescript-eslint
npm run build        # Compile backend + shared/ into dist/
NODE_ENV=test npm test
```

To run the full suite including live Redis integration tests:

```bash
TEST_REDIS_URL=redis://127.0.0.1:6379 NODE_ENV=test npm test
```

### Docker Deployment

Build context must be the **repository root** so `shared/` is included (see [`backend/Dockerfile`](Dockerfile)):

```bash
docker build -f backend/Dockerfile -t crazy-backend .
docker run -p 3001:3001 -e REDIS_URL=redis://host.docker.internal:6379 crazy-backend
```
