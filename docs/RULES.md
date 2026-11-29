# Crazy — Game Rules & Presets

> **Related Documentation**: [Root README](../README.md) · [Architecture & Sequence Diagrams](ARCHITECTURE.md) · [Backend Docs](../backend/README.md) · [Frontend Docs](../frontend/README.md)

---

## Core Objective

Be the first player to empty your hand. Matches support **2 to 8 players**. Each player is dealt the configured starting hand size (`1–15` cards in engine, `5–13` via lobby slider, default `7`, capped so `cardsPerPlayer * players + 1 <= 52`), with the starting player dealt **1 extra card** to open the match.

---

## Turn Flow

1. **Match Suit or Rank**: Play a card matching either the active `currentSuit` or the `rank` of the top discard card.
2. **Draw or Pass**: If you cannot (or prefer not to) play, draw 1 card (`take-punishment` when no punishment chain is active and `drawCount === 0`). Your turn remains active so you may play the drawn card immediately, or choose **Pass Turn** (emits `take-punishment` with `drawCount >= 1`) to advance play.
3. **Finishing & Standings**: Players who empty their hands receive their rank (`1st`, `2nd`, `3rd`, …) while remaining active players finish out the match. When 1 active player remains, they receive the final rank and the match ends.

---

## Special Action Cards (Standard Preset)

| Card | Effect |
| :--- | :--- |
| **A♠** | Starts or increases a punishment chain by **+5 cards**. Counter only with **2♠**. |
| **Any 2** | Starts or increases a punishment chain by **+2 cards**. Counter with a matching-suit **2** (or **A♠** on **2♠**). Taking penalty cards clears the chain and keeps your turn active. |
| **5** | **Reverse**: Reverses turn direction (`clockwise` ↔ `counterclockwise`). In a **2-active-player** game, acts as a Skip so you go again immediately. Ignored on multi-card drops. |
| **7** | **Skip & Multi-Drop**: Played alone, skips the next active player. Include a **7** to drop multiple cards of the same matching `currentSuit` in one turn (skip/reverse do not trigger on multi-card drops). |
| **J & 8** | **Wild Suit Change**: Play on any non-punishment turn to declare a new `chosenSuit`. Consecutive suit changes by the immediate next player are blocked (the card falls back to its natural suit). |

---

## Blunders & Calling "Crazy"

Playing a card on your turn that violates the current matching, punishment, or multi-drop rules enters a server-managed **Blunder Window** (cards are held in server escrow in `room.blunderState` to prevent card duplication):

- **0–5 seconds (`revertTimeoutMs = 5000`)**: The blunderer may **Revert Move** (`revert-blunder`) to take back their cards without penalty.
- **0–8 seconds (`challengeTimeoutMs = 8000`)**: Any active opponent may **Call Crazy** (`call-crazy`) to penalize the blunderer (+2 cards in Standard mode; escrowed cards are returned and the turn stays with the blunderer).
- **After 8 seconds**: An authoritative server timer (backed by Redis Sorted Set `blunder:deadlines`) automatically resolves the blunder, returns the escrowed cards, applies the penalty, and advances the turn.

---

## Rule Presets (`backend/src/utils/rule-builder.ts`)

| Preset | A♠ Penalty | 2s Penalty | Reverse | Skip | Wild Suit Change | Multi-Drop (7) | Crazy Challenge | Illegal Turn Penalty |
| :--- | :---: | :---: | :--- | :--- | :--- | :---: | :--- | :---: |
| **Standard** | `+5` | `+2` | `5` | `7` | `J`, `8` | Enabled | Enabled (`+2`) | `2` |
| **Beginner** | `+3` | `+1` | `5` | `7` | `J`, `8` | Enabled | Enabled (`+1`) | `1` |
| **Hardcore** | `+7` | `+3` | `5` | `7` | `J`, `8` | Enabled | Enabled (`+3`) | `3` |
| **Chaos** | `+5` | `+2` | `5`, `Q` | `7`, `K` | `J`, `8`, `A` | Enabled | Enabled (`+2`) | `2` |
| **Classic** | `0` | `0` *(disabled)* | *(none)* | *(none)* | *(none)* | Disabled | Disabled | `1` |

*(Hosts can also supply custom `RuleConfig` overrides and optional `customRules` table notes up to 300 characters in the lobby UI / 500 characters in the backend schema.)*
