# Room durability and delivery verification, 12 December 2026

This pass addresses the open implementation findings in the
[follow-up audit](2026-12-12-follow-up.md). The comparison starts at
`b9d0c7d`, the saved tree after that audit. The measurements below use
separate trials. Combining speedups across reports would be misleading.

## Failure cases and checks

| Failure | Change and evidence |
| --- | --- |
| A slug and its literal UUIDv5 address the same row. Opening the literal UUID returned the history of `watch-история`. | [The migration suite](../../__tests__/persistence-migrations.test.ts) opens the literal first and checks the verified slug still has its original ID. New colliding keys retain independent names in both creation orders. A before/after comparison covers every column of the seeded room, member, playlist and playback rows. |
| A delayed version 90 overwrites a restore from version 4. Two claims can race a save. | The [SQL writer](../../supabase/migrations/20261212000000_room_authority.sql) fences by epoch before comparing versions. Tests reject a retired writer before and after the current save, an untagged old request and a divergent equal version. The [join test](../../__tests__/socket-input-validation.test.ts) forces a serialization failure, reads again and claims an epoch above the JavaScript exact integer range. |
| A playlist upsert can modify a different room's item with the same UUID. | An ownership check after the upsert aborts the transaction. Tests compare the old item and verify the failed room and new binding are absent. The concurrent experiment below also checks rollback over a populated room. |
| A process exits between acceptance and queuing. | On the saved baseline a child exited immediately after a successful create or seek. Redis held version 1 or version 2 at position 27, both with no mark and a 24-hour TTL. In [the same exit test](../../__tests__/integration/db-sync-redis.test.ts) each room is pinned and a different process can flush it. The database response is simulated in this test. |
| A failed mark, expired lease or older acknowledgement can leave an unsaved edit. A stale cache can survive a rejected write. | [Redis Lua tests](../../__tests__/integration/fast-path-redis.test.ts) inject a wrong-type queue and compare both live values byte for byte. Queue tests replace the hydration and worker locks, advance a mark during a write, and require a stale cache to disappear only when the observed score and lease still match. |
| An HTTP 204 or SQL error 22P02 could discard work. Fifty busy leases could starve the next room. | [Worker tests](../../__tests__/db-sync-worker.test.ts) exercise returned and thrown errors, retry, starvation, shutdown, eviction and concurrent database-only writes. [Read tests](../../__tests__/persistence-read-failure.test.ts) reject ambiguous counts, inconsistent reservations and missing or unexpected epochs. |
| Reordered presence erases a rejoin. A seek hides a dropped rename and the first refresh is lost. | [Session tests](../../__tests__/session-recovery.test.ts) replay all 720 permutations of five presence changes and a snapshot. A separate test drops the rename and first reply, delivers a stale broadcast, then confirms the second request recovers the name. Sleep cancels retries. |
| Lua rounded metadata, changed empty arrays and read incomplete legacy timelines. | Redis tests exercise raw legacy JSON, missing versions, concurrent membership removal and rename, a 500-item Unicode queue, bounded nonce history, shorter writes and lease replacement. |
| Five distinct scraper requests admitted five workers. Oversized responses were accepted. One playlist contained six rows for two valid videos. | [Worker limits](../../__tests__/youtube-worker-limits.test.ts) and route tests cover overload, exit, timeout, parser retries, decoded byte caps, a deeply nested page and recommendations. Fixtures use the installed parser without live provider traffic. |

## PostgreSQL concurrency

A disposable PostgreSQL 17.12 cluster applied all 13 migrations. Two
connections assumed `service_role`. For each race, connection A executed
the first operation inside an open transaction. Connection B started the
competing call. A third connection verified A appeared in
`pg_blocking_pids` for B before allowing A to commit.

Twenty rounds produced 60 observed waits. Each pair of claims at epoch 0,
version 4 produced one epoch 1 and one SQLSTATE `40001`. All 40 retired
writes at versions 90 and 95 failed to replace the stored snapshot, on
either side of the new version 5 commit. All 20 slug and literal pairs
produced distinct room IDs and snapshots, ten in each order. All 20
cross-room item conflicts raised `23505`. The losing room's original
JSON, playback row and item were unchanged. This exercised SQL directly.
It leaves the hosted PostgREST proxy and its response headers unverified.

The locking and ordering arguments, including assumptions, are in
[ADR 0003](../adr/0003-serialize-room-snapshot-writers.md),
[ADR 0012](../adr/0012-recover-room-state-by-connection-epoch.md)
and [ADR 0013](../adr/0013-persist-room-state-through-dirty-marks.md).

## Playback latency

Seven pairs alternated which revision ran first in fresh Node 24.13.0
processes on Windows. Each trial sent 56 seeks over a loopback Socket.IO
WebSocket with five participants, a populated shuffle history, a full
256-nonce history and either 10 or 500 items. The first 11 seeks warmed
the process. Each measured sample ran through the handler, limiter,
repository and event bus. Assertions checked publication, acknowledgement,
nonce, position and sequence, then compared the final version and queue.
The trials used Redis 8.12.2 or local memory with database persistence
disabled. The playback benchmark excludes the database-only write cost.

Times in milliseconds are medians of seven per-process measurements.
The median and p95 of each trial use ranks 23 and 43 of 45 sorted samples.

| Seek acknowledgement | Before | After | Faster pairs |
| --- | ---: | ---: | ---: |
| Redis, 500 items, median | 8.697 | 2.537 | 7/7 |
| Redis, 500 items, p95 | 10.031 | 3.381 | 7/7 |
| Redis, 10 items, median | 2.630 | 2.449 | 4/7 |
| Redis, 10 items, p95 | 3.619 | 3.557 | 5/7 |
| Local, 500 items, median | 0.179 | 0.182 | 3/7 |
| Local, 500 items, p95 | 0.267 | 0.266 | 4/7 |
| Local, 10 items, median | 0.255 | 0.263 | 4/7 |
| Local, 10 items, p95 | 0.356 | 0.388 | 4/7 |

Large Redis rooms improved by 3.43× at the median and 2.97× at p95.
The individual median ratios ranged from 1.64× to 9.78×. Small rooms
and local memory show no consistent gain. Slow edits and full reads
still copy room data. Rosters cost bandwidth proportional to participant
count. The prior runtime source measure grew from 12,587 to 13,287 lines
and from 398,201 to 419,336 bytes. This work adds persistence, concurrency
and recovery logic. It does not establish a 50% size reduction, a general
100× speedup or a production reliability multiplier.

## Verification scope

- `pnpm test --maxWorkers=1` passed 949 tests with 49 conditional skips.
  The [disposable Redis run](../../README.md#testing-strategy) passed 51
  tests, covering 48 conditional Redis cases and three overlapping contention
  tests. The hosted Supabase concurrency fixture remained disabled.
- `pnpm test:delivery` and `pnpm test:delivery --presence` reported zero
  prefix and terminal failures over 129,444 and 390,805 orders respectively.
  The bounds overlap. The four mixed-event tests also passed. The model
  assumes complete delivery in one generation.
- Two serial production-build Chrome runs passed all 15 cases each across
  the multiplayer, degraded-network, transport, player, theme and final-wave
  suites. They used isolated Redis and deterministic media. The second run
  included the lost-refresh correction.
- TypeScript, production build, ESLint, comment checks against the worktree
  and `756724f`, and Knip passed.

Production data was untouched. Follow the [upgrade procedure](../../README.md#durable-room-upgrades)
before starting new writers. A Redis host failure, a network partition
between independent caches, live third-party behavior and long-term
failure rates remain outside these experiments.
