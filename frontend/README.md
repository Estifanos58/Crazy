# Crazy Game Frontend

**Next.js 15 App Router**, **React 18**, **TypeScript**, **Tailwind CSS**, **Zustand**, and **Socket.IO Client** frontend for the Crazy real-time multiplayer card game.

> **Related Documentation**
> - [Root README](../README.md) — Project overview, system architecture, and Docker Compose deployment
> - [Backend Documentation](../backend/README.md) — Express, Socket.IO protocol, Redis keyspace, and rules engine
> - [Architecture & Sequence Diagrams](../docs/ARCHITECTURE.md) — End-to-end gameplay sequence diagrams
> - [Game Rules & Presets](../docs/RULES.md) — Complete card mechanics and rule presets

---

## 1. Frontend Overview

The frontend is a **pure presentation and intent-dispatching client**. It never owns or mutates authoritative match state (decks, opponent hands, turn order, punishment stacks, or blunder timers). Instead, user actions emit Socket.IO events with acknowledgement timeouts (`emitWithAck`), and the UI renders whatever sanitized state the backend broadcasts via `game-started`, `game-update`, `game-event`, and `get-game-state`.

### Key Technologies
- **Framework**: Next.js `15.5.29` (App Router, `reactStrictMode: true`, `output: 'standalone'`, `experimental.externalDir: true` for importing `../shared`).
- **UI & Styling**: React `18.3.1`, Tailwind CSS `3.4.17`, `lucide-react`, `sonner` toasts, `qrcode.react` (`QRCodeSVG`), and self-hosted Fontsource variable fonts (`@fontsource-variable/plus-jakarta-sans`, `fraunces`, `jetbrains-mono`).
- **State & Realtime**: Zustand `4.5.7` (with `persist` middleware for user profile) and `socket.io-client` `4.8.4`.
- **Testing**: Vitest `5.1.1` + Testing Library + `jsdom` (unit/component) and Playwright `1.65.1` (end-to-end).

---

## 2. Application Route Structure

| Route | File | Purpose & Behavior |
| :--- | :--- | :--- |
| `/` | [`app/page.tsx`](app/page.tsx) | Landing page with brand header, `/help` link, profile editor (`UserInfoModal`), interactive 5-card showcase fan, `Create Table`, and `Join Table` (`JoinGameModal`). |
| `/room/[roomId]` | [`app/room/[roomId]/page.tsx`](app/room/[roomId]/page.tsx) | Match lobby showing formatted `XXX XXX` room code, `PlayerList` (2–8 seats), Copy Code / Copy Link, `QRCodeSVG` invite, and host-only Match Settings (`cardsPerPlayer` slider 5..max, 5 `RULE_PRESETS`, `customRules` up to 300 chars, `Start Match`). Auto-routes to `/game/[roomId]` when `gameStarted` becomes true. |
| `/game/[roomId]` | [`app/game/[roomId]/page.tsx`](app/game/[roomId]/page.tsx) | Live card table driven by `useGameLogic()`. Displays opponents strip, turn/suit/punishment indicators, draw deck (`CardBack`), discard pile (`topCard`), bottom `CardHand` dock with Sort/Clear/Draw-or-Pass/Play controls, blunder alert banner, and game modals. |
| `/help` | [`app/help/page.tsx`](app/help/page.tsx) | Interactive rules guide with sticky section navigation (`#basics`, `#special-cards`, `#punishments`, `#blunders`, `#presets`) and rendered `CardComponent` examples. |

---

## 3. Component & Hook Architecture

### Core UI & Gameplay Components (`frontend/components/`)

| Component | File | Responsibilities |
| :--- | :--- | :--- |
| `CardComponent` & `CardBack` | [`Card.tsx`](components/Card.tsx) | Memoized playing card renderer supporting `sm`/`md`/`lg` sizes, `aria-pressed` selection state, Ace of Spades brass accent, face-card styling (`J`, `Q`, `K`), and clickable `CardBack` draw pile with remaining count pill. |
| `CardHand` | [`CardHand.tsx`](components/CardHand.tsx) | Accessible `role="group"` fan/row of player cards with dynamic negative-margin overlap (`>10` cards, `>7` cards, default). |
| `PlayerList` | [`PlayerList.tsx`](components/PlayerList.tsx) | Renders seated players (`players.length / 8`), host `Crown` badge, online/disconnected dot, active turn highlight, card count, and dashed empty-seat placeholders. |
| `Modal` | [`Modal.tsx`](components/Modal.tsx) | Accessible dialog (`role="dialog"`, `aria-modal="true"`) with body scroll lock, `[autofocus]` / initial focus, `Tab`/`Shift+Tab` focus trap, `Escape`/backdrop dismissal (when `dismissible`), and focus restoration. |
| `UserInfoModal` | [`UserInfoModal.tsx`](components/UserInfoModal.tsx) | Profile/join prompt with trimmed `username` (`maxLength={24}`) and 12-emoji `radiogroup` avatar selector. |
| `JoinGameModal` | [`JoinGameModal.tsx`](components/JoinGameModal.tsx) | Extracts room codes from raw codes or `/room/<id>` / `/game/<id>` URLs via `extractRoomId()`. |
| `SuitSelectionModal` | [`SuitSelectionModal.tsx`](components/SuitSelectionModal.tsx) | 2×2 suit picker (`hearts`, `diamonds`, `clubs`, `spades`) triggered when playing a single wild suit-change card outside a punishment chain. |
| `BlunderModal` | [`BlunderModal.tsx`](components/BlunderModal.tsx) | Non-dismissible countdown dialog (`role="progressbar"`) allowing the blunderer to `Revert Move` within the 5s server revert window. |
| `GameOverModal` | [`GameOverModal.tsx`](components/GameOverModal.tsx) | Non-dismissible rankings podium (`Trophy`/`Medal`/`Award`); renders `Play Again` exclusively for `isCreator`. |
| `AbortGameModal` | [`AbortGameModal.tsx`](components/AbortGameModal.tsx) | Confirmation dialog adapting copy for host (`End Room` for everyone) vs guest (`Leave Match`). |
| `QuickRulesModal` | [`QuickRulesModal.tsx`](components/QuickRulesModal.tsx) | In-game quick reference modal with link to `/help`. |
| `ConnectionManager` | [`ConnectionManager.tsx`](components/ConnectionManager.tsx) | Initializes socket connection on mount, handles `online`/`offline`/`visibilitychange` reconnects, installs global chunk-error listeners, and renders a fixed reconnect status pill. |
| `ErrorFallback` | [`ErrorFallback.tsx`](components/ErrorFallback.tsx) | Safe error boundary UI that auto-reloads on chunk errors and never exposes raw error messages or stack traces. |

### Table Controller Hook (`frontend/hooks/useGameLogic.ts`)
`useGameLogic()` bridges Zustand store state with `/game/[roomId]`:
- Verifies an active session exists for `roomId` (redirecting to `/` if missing), and fetches `get-game-state` if connected mid-match.
- Computes derived state: `isYourTurn`, `isMyBlunder`, `canCallCrazy`, `sortedCards` (`'none' | 'suit' | 'rank'`), `rankings`, `blunderPlayerName`, and `currentTurnPlayer`.
- Intercepts single wild suit-change plays (`ruleConfig.specialCards.suitChangeCards`, fallback `8`/`J`) to open `SuitSelectionModal` before emitting `play-card`.
- Tracks `loadingAction` (`'play' | 'punish' | 'crazy' | 'revert' | 'leave' | 'playAgain' | null`) to prevent duplicate submissions.

---

## 4. State Management & Socket.IO Client

### Client Architecture Flow

```mermaid
flowchart TB
    subgraph Pages["Next.js App Router Pages"]
        P1["/ (Landing)"]
        P2["/room/[roomId] (Lobby)"]
        P3["/game/[roomId] (Table + useGameLogic)"]
        P4["/help (Rules)"]
    end

    subgraph Store["Zustand Store (frontend/lib/store/)"]
        IDX["index.ts (useGameStore + localStorage persist)"]
        ACT["socket-actions.ts (emitWithAck + 8s timeout)"]
        CONN["connection.ts (Socket.IO client + auto-rejoin)"]
        EVT["event-handlers.ts (server event subscriptions)"]
        STOR["storage.ts (sessionStorage credentials)"]
    end

    subgraph Backend["Backend Server"]
        SIO["Socket.IO Server"]
    end

    P1 --> IDX
    P2 --> IDX
    P3 --> IDX
    IDX --> ACT
    IDX --> CONN
    CONN --> EVT
    CONN --> STOR
    ACT <-->|Socket.IO Events & Acks| SIO
    EVT <--|Broadcasts & Private Updates| SIO
```

### Zustand Store (`frontend/lib/store/`)
- **`index.ts`** (re-exported by `lib/store.ts`): Combines connection, identity, room, game, and blunder slices into `useGameStore`. Persists only `{ username, avatar }` in `localStorage` under `'crazy-user-info'`.
- **`storage.ts`**: Persists `{ roomId, playerId, playerToken, username, avatar }` in `sessionStorage` under `'crazy-game-session'` (and cleans up legacy `'crazy-game-state'`). Using `sessionStorage` keeps credentials tab-scoped so multiple tabs can play as different players during local testing.
- **`connection.ts`**: Configures `socket.io-client` with `reconnection: true`, `reconnectionDelay: 1000`, `reconnectionDelayMax: 5000`, `reconnectionAttempts: Infinity`, `timeout: 15000`, and `transports: ['websocket', 'polling']`. On `'connect'`, if `roomId` and credentials exist in store or `sessionStorage`, sets `isRestoringSession: true` and calls `rejoinRoom()`.
- **`socket-actions.ts`**:
  - `ensureSocketConnected(socket, 4000)` waits up to 4s for socket connection before emitting.
  - `emitWithAck(socket, event, payload, 8000)` prevents hung UI actions by resolving `{ success: false, error: 'Server did not respond in time. Please try again.' }` after 8s (`3000ms` for `leave-game`).
  - `rejoinRoom` emits `rejoin-room` and, if `gameStarted || gameOver`, immediately calls `fetchGameState` (`get-game-state`) to synchronize `yourCards`, `blunderState`, `ruleConfig`, and rankings.
- **`event-handlers.ts`**: Subscribes to `player-joined`, `player-rejoined`, `player-disconnected`, `player-left`, `game-started`, `game-update`, `game-terminated`, and `game-event`, updating Zustand state, showing `sonner` notifications, and driving the 1s client blunder countdown (`startBlunderCountdown` / `clearActiveBlunderTimers`).

### Why the Client Cannot Mutate Authoritative Game State
- All game mutations (`playCard`, `takePunishment`, `callCrazy`, `revertBlunder`, `startGame`, `playAgain`, `leaveGame`) only emit Socket.IO intents with `playerId` + `playerToken`.
- The store never applies optimistic hand, deck, or turn updates; `yourCards`, `topCard`, `currentTurn`, `punishmentChain`, and `finishedPlayers` are replaced solely from `game-started`, `game-update`, and `get-game-state` payloads emitted by the backend's `GameBroadcaster`.

---

## 5. Error Boundaries, Chunk Recovery & Accessibility

- **Error Boundaries**: [`app/error.tsx`](app/error.tsx) (route-level) and [`app/global-error.tsx`](app/global-error.tsx) (root-level) render [`ErrorFallback.tsx`](components/ErrorFallback.tsx).
- **Chunk-Load Recovery (`lib/chunk-error.ts`)**: `isChunkLoadError()` detects `ChunkLoadError` or failed dynamic module/CSS chunk fetches. `attemptChunkReload()` triggers a single `window.location.reload()` guarded by a `15_000ms` cooldown in `sessionStorage` (`'crazy_chunk_reload_at'`) to recover seamlessly after deployments without infinite reload loops.
- **Responsive UI & Accessibility**:
  - Keyboard-navigable cards (`aria-pressed`), focus-trapped dialogs (`Modal.tsx`), `role="alert"` blunder banners, `role="status"` reconnect indicators, and `role="progressbar"` blunder timers.
  - `@media (prefers-reduced-motion: reduce)` in `globals.css` disables transitions and animations.

---

## 6. Environment Variables

> **Security Note**: `NEXT_PUBLIC_*` variables are inlined into the client JavaScript bundle at **build time** by Next.js. Never place secrets or tokens in `NEXT_PUBLIC_*` variables.

| Variable | Default | Description |
| :--- | :--- | :--- |
| `NEXT_PUBLIC_BACKEND_URL` | `http://localhost:3001` (or `<protocol>//<hostname>:3001` in browser) | Backend HTTP/Socket.IO server URL |
| `NEXT_PUBLIC_SITE_URL` | `http://localhost:3000` (or `window.location.origin` in browser) | Public frontend base URL used for invite links and QR codes |

---

## 7. Local Development, Testing & Docker Deployment

### Local Development

```bash
cd frontend
cp .env.local.example .env.local
npm ci
npm run dev          # Starts Next.js dev server on http://localhost:3000
```

### Linting, Unit Tests, E2E Tests & Production Build

```bash
cd frontend
npm run lint         # Next.js ESLint checks
npm test             # Vitest unit & component tests (__tests__/*.test.{ts,tsx})
npm run build        # Production build (.next/standalone)
npm run test:e2e     # Playwright 2-player E2E suite (requires running backend + frontend on :3000)
```

### Docker Deployment (Standalone Next.js Output)

`frontend/next.config.js` enables `output: 'standalone'` so the production image copies only `.next/standalone`, `.next/static`, and `public/` into a minimal `node:22-alpine` runner (`frontend/Dockerfile`). Build context must be the **repository root** so `../shared` is available during `next build`:

```bash
docker build \
  -f frontend/Dockerfile \
  --build-arg NEXT_PUBLIC_BACKEND_URL=http://localhost:3001 \
  --build-arg NEXT_PUBLIC_SITE_URL=http://localhost:3000 \
  -t crazy-frontend .
docker run -p 3000:3000 crazy-frontend
```
