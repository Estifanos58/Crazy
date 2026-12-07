# Crazy — Real-Time Multiplayer Card Game

A hardened, server-authoritative real-time multiplayer shedding card game built with **TypeScript**, **Next.js 15**, **Express**, **Socket.IO**, and **Redis**.

[![CI Pipeline](https://github.com/Estifanos58/Crazy/actions/workflows/ci.yml/badge.svg)](https://github.com/Estifanos58/Crazy/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D22.0.0-339933?logo=node.js&logoColor=white)](https://nodejs.org/)

> **Documentation Hub**: [Backend Engineering Docs](backend/README.md) · [Frontend Engineering Docs](frontend/README.md) · [Architecture & Sequence Diagrams](docs/ARCHITECTURE.md) · [Game Rules & Presets](docs/RULES.md)

---

## 1. Key Features & Gameplay Capabilities

- **Server-Authoritative Match Engine**: Deck generation, `crypto.randomInt` Fisher-Yates shuffling, move legality, punishment chains, special card effects, blunder escrow, and turn progression are enforced strictly on the backend.
- **2–8 Player Lobbies & QR Invites**: Instant 6-character unambiguous room codes (`XXX XXX`), copyable invite links, QR code sharing (`qrcode.react`), host-configurable starting hands (5–13 cards in lobby), and automatic host transfer if a guest leaves.
- **Blunder Escrow & "Crazy" Challenges**: Illegal plays on your turn enter a server-managed escrow window (5s revert window for the blunderer, 8s challenge window for opponents to call "Crazy", and durable Redis-backed server timeout resolution).
- **Resilient Reconnection**: Tab-scoped session credentials (`playerId` + `playerToken`) in `sessionStorage` paired with `crypto.timingSafeEqual` backend verification restore players seamlessly across lobby, active, and finished matches.
- **Parlor-Inspired Responsive UI**: Custom playing cards, suit/rank/dealt hand sorting, turn direction & active suit indicators, accessible focus-trapped modals, `prefers-reduced-motion` support, and automatic Next.js chunk-load recovery.

---

## 2. Supported Game Modes & Rule Presets

All presets are defined in [`backend/src/utils/rule-builder.ts`](backend/src/utils/rule-builder.ts) and selectable in the `/room/[roomId]` lobby:

| Preset | A♠ Penalty | Any 2 Penalty | Reverse | Skip | Wild Suit Change | Multi-Drop (7) | Crazy Challenge |
| :--- | :---: | :---: | :--- | :--- | :--- | :---: | :---: |
| **Standard** | `+5` | `+2` | `5` | `7` | `J`, `8` | Enabled | Enabled (`+2`) |
| **Beginner** | `+3` | `+1` | `5` | `7` | `J`, `8` | Enabled | Enabled (`+1`) |
| **Hardcore** | `+7` | `+3` | `5` | `7` | `J`, `8` | Enabled | Enabled (`+3`) |
| **Chaos** | `+5` | `+2` | `5`, `Q` | `7`, `K` | `J`, `8`, `A` | Enabled | Enabled (`+2`) |
| **Classic** | `0` | *(disabled)* | *(none)* | *(none)* | *(none)* | Disabled | Disabled |

Hosts can also supply optional `customRules` table notes and custom `RuleConfig` overrides (validated at runtime via Zod). See [docs/RULES.md](docs/RULES.md) for complete rules.

---

## 3. Technology Stack

| Layer | Technologies |
| :--- | :--- |
| **Frontend** | Next.js `15.5.29` (App Router, `standalone` output), React `18.3.1`, TypeScript `5.8`, Tailwind CSS `3.4`, `lucide-react`, `sonner`, `qrcode.react`, Fontsource variable fonts |
| **Backend** | Node.js `>=22`, Express `4.22`, TypeScript `5.8`, Zod `4.6` runtime validation |
| **Realtime & Contracts** | Socket.IO `4.8` (WebSocket + HTTP long-polling fallback), shared TypeScript contracts in `shared/` |
| **State Management** | Zustand `4.5` (`localStorage` profile persistence + `sessionStorage` match credentials) |
| **Storage & Locking** | Redis (`redis` `4.7` / `redis:7-alpine`) with Lua atomic scripts, Sorted Set (`blunder:deadlines`), and fenced distributed locks |
| **Testing & CI** | Node `node:test` (backend unit, security, concurrency & Redis integration), Vitest + Testing Library (frontend), Playwright (E2E), GitHub Actions |
| **Infrastructure** | Multi-stage Dockerfiles (`node:22-alpine`), Docker Compose with internal `crazy-network` and health checks |

---

## 4. System Architecture

Clients communicate with the Express/Socket.IO backend over WebSocket/HTTP; **Redis is an internal backend dependency and is never exposed to or accessed by the frontend**.

```mermaid
flowchart TB
    Browser["Player Browser (React 18 + Zustand + Socket.IO Client)"]

    subgraph Compose["Docker Compose / Runtime Services"]
        FE["Next.js 15 Frontend (:3000)\nRoutes: /, /room/[roomId], /game/[roomId], /help"]
        BE["Express + Socket.IO Backend (:3001)\nZod Validation, Game Engine, Locks & Rate Limits"]
        RED["Redis 7 (:6379, internal only)\nroom:*, lock:*, blunder:deadlines, rl:*"]
        SH["shared/ TypeScript Contracts\n(game.types.ts & socket.types.ts)"]
    end

    Browser -->|HTTP SSR & Static Assets| FE
    Browser <-->|Socket.IO Realtime Gameplay| BE
    Browser -.->|HTTP Health / Metrics| BE
    BE <-->|node-redis + Atomic Lua| RED
    SH -.->|Compile-time & Type Contracts| FE
    SH -.->|Compile-time & Type Contracts| BE
```

For detailed UML component, class, and Redis keyspace diagrams, see [backend/README.md](backend/README.md). For end-to-end gameplay sequence diagrams, see [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

---

## 5. Project Structure

```text
Crazy/
├── shared/                   # Single source of truth for game & Socket.IO TypeScript contracts
│   └── types/                # game.types.ts, socket.types.ts
├── backend/                  # Authoritative Express + Socket.IO + Redis server
│   ├── src/
│   │   ├── config/           # Redis connection & non-production memory fallback policy
│   │   ├── controllers/      # SocketController & 11 per-event handlers
│   │   ├── services/         # RoomService, GameOrchestrator, RoomLockService, BlunderService, etc.
│   │   ├── validation/       # Zod runtime schemas for Socket.IO payloads & RuleConfig
│   │   ├── utils/            # Logger (with redaction), Prometheus/JSON metrics, RuleBuilder
│   │   └── __tests__/        # Unit, security, concurrency & Redis integration tests
│   ├── Dockerfile            # Multi-stage Node 22 Alpine production build
│   └── README.md             # Complete backend engineering reference
├── frontend/                 # Next.js 15 App Router client
│   ├── app/                  # Routes: /, /room/[roomId], /game/[roomId], /help, error boundaries
│   ├── components/           # Card, CardHand, PlayerList, accessible Modals, ConnectionManager
│   ├── hooks/                # useGameLogic table controller
│   ├── lib/store/            # Zustand store, Socket.IO client, ack-timeout helpers, session storage
│   ├── __tests__/            # Vitest unit & component tests
│   ├── e2e/                  # Playwright 2-player E2E tests
│   ├── Dockerfile            # Multi-stage Next.js standalone production build
│   └── README.md             # Complete frontend engineering reference
├── docs/
│   ├── ARCHITECTURE.md       # Gameplay sequence diagrams & protocol overview
│   └── RULES.md              # Complete game rules & preset matrix
├── docker-compose.yml        # Orchestrates redis, backend & frontend on crazy-network
└── .github/workflows/ci.yml  # Backend & Frontend lint, test & build CI pipeline
```

---

## 6. Getting Started

### Prerequisites

- **Node.js** `>= 22.0.0`
- **Docker** & **Docker Compose** (recommended for full-stack deployment with Redis)

### Option A: Docker Compose Deployment (Recommended)

1. Copy the root environment template:
   ```bash
   cp .env.example .env
   ```
2. Build and start all services (Redis runs strictly on the internal `crazy-network` bridge with AOF persistence and no host port exposure):
   ```bash
   docker compose up --build
   ```
3. Access the services:
   - **Frontend**: `http://localhost:3000`
   - **Backend Liveness**: `http://localhost:3001/health/live`
   - **Backend Readiness**: `http://localhost:3001/health/ready`

```mermaid
flowchart LR
    User["Client Browser"] -->|":3000 HTTP"| FE["frontend\n(Next.js standalone, :3000)\nhealthcheck: wget /"]
    User -->|":3001 WebSocket / HTTP"| BE["backend\n(Node 22 Express + Socket.IO, :3001)\nhealthcheck: /health/live"]

    subgraph Network["crazy-network (Docker bridge)"]
        FE
        BE -->|internal redis://redis:6379| RED["redis\n(redis:7-alpine, AOF enabled)\nNo public host port"]
        RED --- VOL[("redis_data\n/data")]
    end
```

### Option B: Local Development Setup

1. **Start Redis** (or set `ALLOW_MEMORY_STORE=true` in `backend/.env` for non-production local runs without Redis):
   ```bash
   docker run -d --name crazy-redis -p 127.0.0.1:6379:6379 redis:7-alpine
   ```
2. **Start the Backend**:
   ```bash
   cd backend
   cp .env.example .env
   npm ci
   npm run dev
   ```
3. **Start the Frontend**:
   ```bash
   cd frontend
   cp .env.local.example .env.local
   npm ci
   npm run dev
   ```

---

## 7. Environment Variable Reference

### Backend (`backend/.env` or Docker Compose)

| Variable | Default | Description |
| :--- | :--- | :--- |
| `PORT` | `3001` | HTTP & Socket.IO listen port |
| `REDIS_URL` | `redis://localhost:6379` | Redis URL (`redis://` or `rediss://` for TLS) |
| `DOCKER_REDIS_URL` | `redis://redis:6379` | Docker Compose override injected into `REDIS_URL` |
| `REDIS_REQUIRED` | `true` (dev) | Set `false` in dev/test to permit memory fallback; **forbidden** in `production` |
| `ALLOW_MEMORY_STORE` | *(unset)* | Non-production **only**: set `true` to opt into in-memory store; **forbidden** in `production` |
| `REDIS_USE_MEMORY` | *(unset)* | Alias for `ALLOW_MEMORY_STORE`; **forbidden** in `production` |
| `CORS_ORIGIN` | `http://localhost:3000` | Allowed CORS origin(s), comma-separated |
| `TRUST_PROXY` | `false` | Set `true` behind a reverse proxy so rate limits read `X-Forwarded-For` |
| `MAX_CONNECTIONS_PER_IP` | `25` | Max concurrent Socket.IO connections per IP |
| `METRICS_TOKEN` | *(unset)* | Optional Bearer token protecting `GET /metrics` |
| `LOG_LEVEL` | `info` (prod), `error` (test), `debug` (dev) | Logger threshold (`debug`, `info`, `warn`, `error`) |
| `NODE_ENV` | `development` | Runtime environment (`development`, `test`, `production`) |

### Frontend (`frontend/.env.local` or Docker build args)

> **Warning**: `NEXT_PUBLIC_*` values are embedded into the browser bundle at build time. Never put secrets here.

| Variable | Default | Description |
| :--- | :--- | :--- |
| `NEXT_PUBLIC_BACKEND_URL` | `http://localhost:3001` | Backend Socket.IO endpoint URL |
| `NEXT_PUBLIC_SITE_URL` | `http://localhost:3000` | Public frontend URL used for invite links and QR codes |

---

## 8. Communication, Security & Redis Persistence

- **Socket.IO Protocol**: Client actions (`create-room`, `join-room`, `rejoin-room`, `get-game-state`, `start-game`, `play-card`, `take-punishment`, `revert-blunder`, `call-crazy`, `leave-game`, `play-again`) use acknowledgement callbacks with 8s client timeouts; server updates broadcast via `game-started`, `game-update`, `game-event`, and room presence events. Full reference in [backend/README.md](backend/README.md#7-socketio-protocol-reference).
- **Security Architecture**:
  - `crypto.timingSafeEqual` verification of `playerToken` credentials (no username-based session hijacking).
  - `GameBroadcaster` strips `token`, `socketId`, `deck`, and opponent hands from all client payloads.
  - Strict Zod runtime schemas validate every Socket.IO payload.
  - Redis-backed atomic Lua rate limiting (`rl:<action>:<identifier>`) and per-IP connection caps.
  - Structured JSON logging with automatic redaction of tokens and card hands.
- **Redis Data & Persistence**:
  - Room state (`room:<roomId>`) is stored as JSON with a 4-hour TTL (`14400s`).
  - Mutations run under per-room Promise queues + Redis `SET NX PX` locks (`lock:room:<roomId>`) + monotonic fencing tokens (`lock:fence:<roomId>`, `room:fence:<roomId>`) + fenced Lua writes.
  - Blunder deadlines persist in Sorted Set `blunder:deadlines`, are recovered once on backend startup, and resolve via local `TimerService` timers without background Redis polling.
  - **Lazy Redis Connection & Production Policy**: Redis connections are initialized lazily on the first Redis-dependent operation (coalescing concurrent connection attempts) and reused during activity; Redis is strictly mandatory when `NODE_ENV=production` (never falls back to memory).

---

## 9. Testing & CI

The [CI workflow](.github/workflows/ci.yml) runs backend lint/build/tests (with a `redis:7-alpine` service) and frontend lint/unit-tests/build on every push and PR to `main`.

### Backend
```bash
cd backend
npm ci
npm run lint
npm run build
NODE_ENV=test npm test
# With live Redis integration tests:
TEST_REDIS_URL=redis://127.0.0.1:6379 NODE_ENV=test npm test
```

### Frontend & End-to-End
```bash
cd frontend
npm ci
npm run lint
npm test           # Vitest unit & component tests
npm run build      # Standalone Next.js production build
npm run test:e2e   # Playwright 2-player E2E suite (expects app running on http://127.0.0.1:3000)
```

---

## 10. Contributing

1. Fork the repository and create a feature branch from `main`.
2. Keep shared contracts in `shared/` synchronized with backend Zod schemas and frontend store types.
3. Ensure `npm run lint`, `npm run build`, and `npm test` pass in both `backend/` and `frontend/`.
4. Open a pull request describing the change and test coverage.

---

## 11. License & Acknowledgements

Licensed under the [MIT License](LICENSE) (`Copyright (c) 2026 Crazy Project Contributors`).

Built with [Next.js](https://nextjs.org/), [Socket.IO](https://socket.io/), [Redis](https://redis.io/), [Zustand](https://zustand-demo.pmnd.rs/), [Zod](https://zod.dev/), and [Tailwind CSS](https://tailwindcss.com/).
