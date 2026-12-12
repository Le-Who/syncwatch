---
name: verify-room-delivery
description: Check SyncWatch convergence when changing compact playback delivery, room snapshots, or media run ordering.
---

Run `pnpm test:delivery` with Node 24 at the repository root. Require exit zero,
129,444 traces, and zero prefix and terminal failures. Run
`pnpm test:delivery --presence` and require 390,805 traces with both failure
counts at zero. Run
`pnpm exec vitest run __tests__/mixed-event-order.test.ts` to confirm the model
matches the events produced by two command services.

`scripts/check-delivery.mjs` drives `reduceCanonicalRoomEvent` in
`lib/room-event-reducer.ts` with every delivery order for one to five seeks,
renames, switches and same-item replays. The extended check adds a full
snapshot with a new participant timestamp at the same sequence. Both assume
one generation, increasing room versions and complete delivery. Each
command advances sequence, except for a presence snapshot. Neither check
models standalone presence events, packet loss, reconnects or providers.

For a failure, replay the printed commands in server order and deliver the
numbered events in the reported order. The first event has version 2.
Check the media run and event type against `lib/room-command-service.ts`.
If the protocol changes, revise the generator and two-service regression
together. Preserve the highest delivered sequence as applied or pending.

Baseline `756724f` lost newer pending playback on an older seek. In the
working tree based on that commit, removing the version tie-break failed
41,856 extended orders. The corrected working tree passed both bounds with
Node 24.13.0. Advance the reference only after checking the generator against
the server and rerunning the checks.
