# SyncWatch

SyncWatch is a latency-tolerant, real-time, server-authoritative watch-party application. It coordinates synchronized media playback across multiple clients using an optimistic UI and server-ordered concurrency controls.

## Purpose

SyncWatch solves the problem of "pause loops", rubber-banding, and state drift during collaborative viewing over unreliable networks. It combines nonce-correlated optimistic client intents with server-ordered last-writer-wins playback, dynamic continuous clock synchronization, PID-style drift adjustment with hysteresis, and a comprehensive intent management system.

## Architecture & Core Modules

The system is designed for low-latency synchronization with eventual durability.

- **Frontend**: Next.js App Router, React 19, TailwindCSS v4, Zustand.
- **Backend (Gateway)**: A custom Node.js `server.ts` process hosts both the Next.js handler and Socket.IO.
- **Data Stores**:
  - _Redis_ holds live room state and provides Pub/Sub, atomic Lua mutations, worker locks and shared rate limits. Without a configured Redis client, a single process can use bounded local limits and in-memory room state. Multiple processes in that mode have separate rooms and limits.
  - _Supabase (PostgreSQL)_: Long-term durable storage of room configurations, playlists, and state snapshots.

### Synchronization Subsystem (The "Fast Path")

With Redis configured, `play`, `pause` and `seek` use the Lua script in `lib/redis-lua.ts`. The script checks the role and leader used for authorization and applies accepted commands in Redis execution order. The server checks the media run and room generation to reject delayed playback after a switch or restore. The room retains the latest 256 applied command nonces for deduplication. A nonce outside that history can be accepted again.

### Inline CAS Mutations (The "Slow Path" & Auto-Switching)

Operations like `add_item`, `reorder_playlist`, and `video_ended` are handled by mutation functions in `lib/room-logic.ts`, applied through the repository's serialized CAS (Compare-And-Swap) transaction in `lib/room-command-service.ts`.

- **Concurrency.** Slow commands mutate a detached snapshot and recheck membership, permissions, nonces and queue constraints after a conflict. CAS compares version and cache generation. Redis playback reads membership and updates the timeline without re-encoding the queue. Local playback shares the order of playlist edits.
- **Database synchronization.** With Supabase enabled, each Redis mutation marks the room for persistence in the same Lua invocation. The worker can combine changes. On a single server with Supabase alone, a successful write waits for database confirmation.
- **Presence.** Membership events retain the legacy payload and carry a versioned public roster as a second argument. Clients ignore stale rosters and request a snapshot when an event exposes missing room changes.
- **Automatic advancement.** When the server accepts `video_ended` with autoplay enabled, it advances if a successor exists. Otherwise playback ends at the ordinary item's duration. Temporary items are removed on completion. The server and Up Next preview use `lib/queue.ts` to select eligible items. A valid pin wins. With multiple shuffle choices the player shows “Shuffled video” until the server chooses.

### PlaybackIntentManager & Media Transitions

Because Native HTML5, YouTube iframe, and Twitch embed players fire lifecycle events asynchronously, the `PlaybackIntentManager` masks spurious native events from reaching the server.

- **Playback acknowledgements.** When the client emits play, pause or seek, it records the command nonce to suppress native player echoes. A matching `lastActionNonce` in `playback_updated` clears that guard. A newer canonical state can supersede it, and the guard expires after three seconds.
- **Media Transitions**: When `currentMediaId` changes during auto-advancement, native iframes often fire a `pause` event during load. The intent manager employs a state-based media transition guard with an active 8-second auto-expiry timeout, ensuring stale guards never permanently block events even if `onReady` fails to fire.
- **User Scrubber Intent**: Dragging the seeker bar suppresses buffer/pause events protecting against "rubber-banding" server correction locks.
- **Selective Event Passthrough**: The `ignoreEventsFor` method accepts a `passThroughUserActions` flag, allowing deliberate user play/pause clicks to bypass post-seek ignore windows while still filtering programmatic events.
- **Twitch Phantom-Pause Guard**: Twitch's embed API fires asynchronous PAUSE events after seek operations. The intent manager filters recent programmatic seeks and commands with `isRecentProgrammaticSeek` and `isRecentCommand`, preventing ghost pauses from corrupting sync state.

### Drift Correction & Hysteresis

The drift correction system (`lib/drift-math.ts`) uses hysteresis to prevent audible playback rate oscillation on YouTube. All thresholds are centralized in `lib/sync-config.ts` for single-location tuning. Rate correction starts at 0.6s and stops at 0.3s, avoiding rapid on/off toggling at the boundary. YouTube corrections are capped at ±3% to remain imperceptible to users.

### User Experience Enhancements

- **SyncStatusBadge**: A 5-state floating indicator (synced/syncing/drift/lost/offline) with smooth color transitions, a 2-second grace period after play transitions to eliminate false alarms, and an auto-hiding "In Sync ✓" pulse.
- **Disconnected Participant Dimming**: When a participant's socket drops, their avatar dims to 50% opacity with a red presence dot and "Reconnecting…" label within milliseconds, well before the 15-second cleanup removes them.
- **Scrubber Smoothing**: Progress bar uses CSS `transition: width 100ms linear` for compositor-level smoothing during rate correction, automatically disabled during active scrubbing for instant pointer tracking. `formatTime()` is throttled to ~1/s.
- **ReconnectingOverlay**: Shown when WebSocket disconnects, featuring auto-retry countdown and manual retry.
- **Toast Notifications**: Participant join/leave events shown via sonner toasts.
- **Keyboard Shortcuts**: Space (play/pause), M (mute), Arrow Left/Right (seek ±5s/±10s with Shift), Arrow Up/Down (volume ±5%), F (fullscreen), T (theater mode).
- **Double-Click Fullscreen**: Double-clicking the player area toggles fullscreen.

## Data & Control Flow

1. **Client Action**: User pauses the video. Client creates a unique nonce, optimistically updates local Zustand state, and emits a `pause` websocket command.
2. **Server Ingress**: `commands.ts` intercepts the event, validates it via Zod, and checks Redis rate limits.
3. **Atomic state mutation.** The server executes `LUA_FAST_MUTATION` in Redis. The script revalidates the permission snapshot and atomically applies accepted playback commands in Redis execution order.
4. **Broadcast**: The successful mutation is broadcast via Redis Pub/Sub to all connected clients across all horizontally scaled gateway nodes.
5. **Reconciliation.** Clients receive the compact playback update. A matching nonce acknowledges local intent. The client keeps the newest pending update for a different media run until a matching full snapshot arrives or a newer update supersedes it. If two full snapshots have the same sequence, the higher room version wins.
6. **Persistence**: The `db-sync` worker wakes up periodically and upserts the new room state from Redis into Postgres.

## Setup & Execution

### Prerequisites

- Node.js 24+
- Redis (Local or Upstash; optional for local/degraded single-process operation)
- A Supabase instance with the repository migrations applied for durable storage. Without credentials the server runs in ephemeral mode.

### Running the System

```bash
# Install dependencies
pnpm install

# Start development server
pnpm run dev

# Production build and run
pnpm run build
pnpm start
```

### Configuration Environment Variables

| Variable                    | Required   | Description                                                                                                                     |
| --------------------------- | ---------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `NEXT_PUBLIC_SUPABASE_URL`  | Persistence | URL of the Supabase instance.                                                                                                   |
| `SUPABASE_SERVICE_ROLE_KEY` | Persistence | Admin key for server components to bypass RLS.                                                                                  |
| `JWT_SECRET`                | Production | Cryptographic secret for signing session JWTs; startup fails in production when absent.                                         |
| `ALLOW_LEGACY_SOCKET_TOKEN` | No         | Temporarily enables browser-readable session tokens and signed legacy Socket.IO authentication during a rolling migration. |
| `NEXT_PUBLIC_APP_URL`       | Production | Canonical HTTP(S) origin used for Socket.IO CORS/origin enforcement and YouTube origin.                                         |
| `REDIS_URL`                 | No         | URI for Redis. Without it, limits and room state are bounded and process-local; deploy Redis for shared production enforcement. |
| `TRUST_PROXY`               | No         | Set to `true` only when a trusted proxy overwrites forwarded headers; otherwise direct peer addresses are used.                 |
| `YOUTUBE_API_KEY`           | No         | Enables stable YouTube searches (bypasses scraper worker).                                                                      |

## Operational Notes & Limitations

- **Stateful hosting required**. SyncWatch uses Socket.IO long-polling to open a room connection and upgrades to WebSocket when available. A proxy must preserve the public `Host` matching `NEXT_PUBLIC_APP_URL` and forward WebSocket upgrades. When multiple gateways are deployed, configure session affinity on `/socket.io/` so all polling requests for an Engine.IO session reach the same gateway. Redis shares room state and events across gateways.
- **Durability.** The Redis worker checks for marks at least five seconds old every ten seconds. Failed database writes remain pending and can be deferred for a minute. On SIGTERM or SIGINT the server stops accepting room mutations, waits for in-flight work and attempts a final flush. Allow time for shutdown. A Redis acknowledgement covers live state and pending work. Losing Redis before the database write can still lose changes. See [ADR 0013](docs/adr/0013-persist-room-state-through-dirty-marks.md).
- **Database lookups.** Preserve the PostgREST `Content-Range` header through any proxy. A cache miss requires an exact count and a successful authority claim before creating a room. Read and claim share an eight-second abort deadline. Each database write also gets eight seconds.
- **Room connections**. The client retries an unanswered join on reconnect with a fresh request ID. Each participant can have up to 32 connections per room. Close a tab before opening another at the limit. A rejoin on an existing connection needs no extra slot.
- **Media and text limits**. Playback positions and relative offsets must fit the JavaScript safe integer range. Fractional seconds are allowed. The database accepts durations through 2,147,483,647 seconds. Stored text must be well-formed Unicode without NUL. The browser validates a whole batch before fetching metadata. A playlist import keeps the first valid occurrence of each video ID.
- **YouTube providers.** Search prefers the Google API when configured. Google responses are limited to 256 KiB and HTML pages to 4 MiB after decompression. Search fallback and playlist lookup share four scraper workers per Node runtime. Identical concurrent queries share a five-second deadline. A new distinct query at capacity returns HTTP 503. Other playlist scrape failures can start a separate HTML fetch with a six-second deadline.
- **Browser Autoplay Policies**: Modern browsers aggressively block autoplay without user interaction. SyncWatch forces a "Initialize Stream Sync" confirmation click before mounting `react-player`.
- **Twitch Native Seek Quirks**: Twitch can emit asynchronous `PAUSE` events after timeline changes. SyncWatch uses the `PlaybackIntentManager` to recognize recent programmatic seeks and commands and filter these phantom pauses before they affect shared playback.
- **Session and origin boundary**. The app receives a random server-issued identity and a 30-day HttpOnly, `SameSite=Lax` cookie. Socket.IO uses the cookie for normal joins and reconnects. An explicit live recovery requests a 30-second, room-specific proof for the existing connection. In production the gateway checks the canonical origin and admits an originless polling GET only with same-origin browser metadata and the configured public host. Deploy TLS at the proxy and enable `TRUST_PROXY` only when that proxy sanitizes forwarding headers.
- **Legacy session migration**. Set `ALLOW_LEGACY_SOCKET_TOKEN=true` on all gateways while old browser bundles or supported cookie-less clients still need the legacy signed-token protocol. Cookie-less clients must continue to send the configured canonical origin. After those clients migrate, unset the flag across all gateways to keep new session credentials in HttpOnly cookies and require a scoped proof for live upgrades.
- **Rate limits**. Per minute, each IP can create 1,000 sessions, request 20 metadata lookups and 20 searches, fetch 10 playlists, and join rooms 1,000 times. Reusing a valid session cookie skips the new-session charge. Each participant gets 50 joins per minute and 60 commands per ten seconds. Rejected commands receive a nonce-correlated `RATE_LIMITED` acknowledgement. Redis uses sliding windows and the process-local fallback uses fixed windows.
- **Dependency boundary**: YouTube fallback searches execute in a worker with a timeout to contain failed or slow scraping. That boundary limits one request's work but is not a blanket security guarantee; keep `yt-search` and its dependency tree under audit and prefer the YouTube API key path for production traffic.

### Durable room upgrades

1. Back up PostgreSQL and Redis. Stop incoming traffic, drain the old gateways and check that `pending_db_syncs` is empty. Keep the cache available. Avoid mixing old and new writers.
2. Apply [the authority migration](supabase/migrations/20261212000000_room_authority.sql) after the existing migrations. It adds a key map and server-only RPCs and preserves existing room IDs and projections. Existing databases that have already applied migration 00011 can leave it in place.
3. Review unbound legacy rows using [ADR 0003](docs/adr/0003-serialize-room-snapshot-writers.md#identity). The previous UUIDv5 digest cannot recover a renamed slug. Bind ambiguous rows using verified historical keys before reopening links. Otherwise the first successful claim binds the old row.
4. Point all gateways at the same Redis and database. Room state, pending set and lease must support one multi-key script. Separate Redis Cluster slots are unsupported. Use a persistence policy appropriate for the tolerated data loss, such as AOF with synchronous fsync, and `noeviction`. Monitor memory, failed writes, oldest pending score and queue depth. Pending rooms have no expiry.
5. Verify a known room, a new room, a cold restore and a retry through the deployed PostgREST proxy. Confirm the queue drains and playlists survive reload. Keep a build that understands the new epoch available for rollback. Drain writes again before changing writers. Older builds cannot safely write claimed rooms or distinguish keys that shared a UUID.

## Testing Strategy

- **Unit and integration tests (`pnpm test`)**: Vitest runs deterministic tests including fast-path command logic with a Redis test double. Suites that need disposable services skip by default.
- **Delivery order**. Run `pnpm test:delivery` on Node 24 to enumerate 129,444 delivery orders of one to five room changes. Run `pnpm test:delivery --presence` for the 390,805 orders that also allow membership snapshots at the same playback sequence. See the [original analysis](docs/audits/2026-12-12-runtime.md) and [follow-up measurements and proofs](docs/audits/2026-12-12-follow-up.md) and [durability verification](docs/audits/2026-12-12-durability.md).
- **Browser acceptance**. Follow [e2e/README.md](e2e/README.md) for independent browser sessions, transport recovery and synchronized playback.

The production Lua suite runs compare-and-swap, permission races and playback
commands against a disposable Redis database. Set `SYNCWATCH_TEST_REDIS_URL`
to opt in.

```bash
pnpm exec cross-env SYNCWATCH_TEST_REDIS_URL=redis://127.0.0.1:6379/15 vitest run __tests__/integration/fast-path-redis.test.ts
```

Set `REDIS_URL` to a separate disposable database for the concurrent writers
in `__tests__/occ_thrashing.test.ts`. Without it that suite installs a test
double. The persistence queue suite also requires
`SYNCWATCH_TEST_DB_SYNC_REDIS=1` and an empty database because the real worker
enumerates the pending queue. The test replaces the database RPC locally.

```bash
pnpm exec cross-env REDIS_URL=redis://127.0.0.1:6379/15 SYNCWATCH_TEST_DB_SYNC_REDIS=1 vitest run __tests__/integration/db-sync-redis.test.ts
```

The Supabase concurrency suite requires a separate disposable database with
the repository migrations applied. Its fixture needs `DELETE` on
`public.rooms` for the test service role, in addition to the grants in the
migrations. Set `SYNCWATCH_TEST_DB_DEADLOCK=1`, `SYNCWATCH_TEST_SUPABASE_URL`,
and `SYNCWATCH_TEST_SUPABASE_SERVICE_ROLE_KEY` in the process environment, then
run `pnpm exec vitest run __tests__/rpc_deadlock.test.ts`.

## Technical Debt & Improvement Backlog

- The `disconnect` handler cleanup delay (15s) is a UX trade-off: too short causes false removals on network blips, too long leaves stale entries. The 1s debounce on the dimming visual could be added if brief flickers prove noticeable.
- The 3-second join grace period means a new joiner may be ~3s out of sync initially. Rate correction still applies during the window.

## Fixed Issues Log

| Issue                        | File                                                                | Description                                                                                                                                                                                                                                                                                                                            |
| ---------------------------- | ------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Sync loop death              | `hooks/usePlaybackSync.ts`                                          | Early returns (`!getIsReady()`, `getSeeking()`, `isRecentCommand()`) exited `syncPlayback` without rescheduling `setTimeout`, permanently killing the sync loop. Fixed by rescheduling with 200ms retry on all early exits.                                                                                                            |
| Double room_state emit       | `lib/socket/commands.ts`                                            | Fast path success both emitted `room_state` directly to local sockets AND published via PubSub (which re-emitted). Clients on the same node received the event twice. Fixed with conditional logic: PubSub when Redis is available, direct emit as single-node fallback.                                                               |
| PubSub handler cross-fire    | `lib/socket/pubsub.ts`                                              | Two separate `pmessage` handlers on the same ioredis subscriber caused both to fire on every message. The `room_events` handler lacked a prefix guard and would process `queue_wakeup` messages. Fixed by merging into a single handler with explicit `channel.startsWith()` routing.                                                  |
| Death pause feedback loop    | `lib/store.ts`, `components/Player.tsx`, `hooks/usePlaybackSync.ts` | Three interacting bugs: (1) double nonce — `sendCommand` overwrote `emitCommand`'s nonce, breaking echo protection; (2) command-type/status-type mismatch in `markCommandEmitted`; (3) sync loop overrode user intent after 1.5s barrier expired. Fixed by removing duplicate nonce, normalizing types, and adding intent-aware guard. |
| Media transition deadlock    | `lib/playback-intent-manager.ts`                                    | `setMediaTransition` could permanently block events if `onReady` never fired. Fixed with active 8-second auto-expiry `setTimeout`.                                                                                                                                                                                                     |
| Twitch phantom pause         | `components/Player.tsx`, `lib/playback-intent-manager.ts`           | Twitch embed fires asynchronous PAUSE after seek. Fixed with `isRecentProgrammaticSeek` / `isRecentCommand` guards in `handleNativePause`.                                                                                                                                                                                                                         |
| Stale-state rollback flicker | `hooks/usePlaybackSync.ts`                                          | Owner `sync_correction` broadcast echoed back and triggered a visible rollback. Fixed by tagging emissions with nonce via `markCommandEmitted`.                                                                                                                                                                                        |
| YouTube rate oscillation     | `lib/drift-math.ts`                                                 | Playback rate toggled rapidly when drift hovered at 0.5s boundary, causing audible pitch changes. Fixed with hysteresis (start=0.6s, stop=0.3s).                                                                                                                                                                                       |
| Stale wakeUp closure         | `components/Player.tsx`                                             | `wakeUp` function closed over stale `isSleeping` state, causing event listener churn on every render. Fixed by using `isSleepingRef` for stable identity.                                                                                                                                                                              |
| BufferingOverlay getState    | `components/overlays/BufferingOverlay.tsx`                          | `BufferingOverlay` called `useStore.getState()` during render to read `updatedBy`, which is non-reactive. Fixed by using a Zustand selector hook.                                                                                                                                                                                      |
| Clock sync cold-start        | `lib/store.ts`                                                      | First `room_state` payload computed clock offset as 0 (RTT samples not yet collected), causing spurious hard seeks on join. Fixed by adding a `clockSyncReady` flag.                                                                                                                                                                   |
| Sequence capture race        | `lib/store.ts`                                                      | `sendCommand` read `sequence` before `set()` applied the increment, emitting stale values. Fixed by reading after state update.                                                                                                                                                                                                        |
| Double-seek in controlled    | `hooks/usePlaybackSync.ts`                                          | Missing `return` after follower hard-seek caused code to fall through to the iframe-aware seek block, firing two seeks per sync cycle.                                                                                                                                                                                                 |
| Participant-local buffering  | `lib/playback-health.ts`, `hooks/usePlaybackSync.ts`                | Provider stalls update only that participant's health. Healthy friends keep following canonical playback; the recovering client catches up by provider-aware rate correction or a hard seek to current server time.                                                                                                                    |
| Cold-start ghost seek        | `hooks/usePlaybackSync.ts`, `components/Player.tsx`                 | Single-sample clock offset caused hard-seek within 1–3s of joining. Fixed with 3-second join grace period.                                                                                                                                                                                                                             |
| Pause debounce too short     | `components/Player.tsx`                                             | 50ms window missed YouTube's second-wave pause events at 60–100ms. Increased to 150ms.                                                                                                                                                                                                                                                 |
| Scrubber visual jitter       | `components/Scrubber.tsx`                                           | Raw 60fps progress bar updates caused wobble during rate correction. Fixed with CSS `transition: width 100ms linear` and `formatTime` throttled to 1/s.                                                                                                                                                                                |
| Badge false flash            | `components/SyncStatusBadge.tsx`                                    | Stale driftRef during pause→play caused false "Sync Lost" flash. Fixed with 2-second grace period after status transitions.                                                                                                                                                                                                            |
| Ghost participant window     | `lib/socket/connection.ts`, `lib/socket.ts`, `lib/store.ts`         | Disconnected participant remained fully visible for 15s cleanup window. Fixed with immediate `participant_disconnected` event + UI dimming.                                                                                                                                                                                            |
