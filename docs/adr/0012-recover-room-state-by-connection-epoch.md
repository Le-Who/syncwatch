# Recover room state by connection epoch

The client records the canonical delivery counter when the live socket drops.
Playback recovery requires a delivery newer than that counter for the current
media epoch. A delivery accepted after the last reconciliation tick and before
disconnect still belongs to the old connection. A fresh authoritative snapshot
can repeat the last playback sequence, so the delivery counter and sequence both
matter. Only the client can mark an authoritative recovery snapshot after
correlating it with the current transport and request. A request ID remains
optional for older clients.

An unanswered join keeps the room, nickname and participant across transport
changes. Each connected transport sends it once with a fresh request ID.
Explicit disconnect cancels the join. A reply carrying a retired request ID
cannot initialize the room. A presence refresh during a rejoin has its own
request ID. The join can still establish a new generation if the refresh
never answers. If the refresh answers first, a late join can complete the
handshake without reverting that generation. A terminal connection error or
initial join rejection returns the user to the join form.

Membership changes can increment the room version without advancing playback.
Within a generation, full snapshots compare sequence first and version second.
The reducer still accepts an equal pair for a fresh recovery frame. Compact
events preserve the version of the latest full snapshot.

A delayed departure can erase a rejoin. A per-participant counter would
also have to order ownership and leader changes across participants and
retain removal markers. Instead, each presence event carries the committed
public roster, leader, room ID, generation, version and sequence as a second
Socket.IO argument. Older clients keep their first argument. The cost grows
with the participant count and is independent of chat and playlist size.

Within one room generation the client retains the roster with the greatest
version it has received. A presence event replaces the roster only if newer.
A full snapshot can supply missing metadata while retaining a newer roster.
Compact playback leaves both roster and metadata versions unchanged. These
three cases preserve the maximum by induction, assuming a version identifies
one committed roster. A correlated change of generation resets both versions.
In `session-recovery.test.ts`, all 720 orders of five presence events and
one full snapshot converge after a departure, ownership handoff and rejoin.

A presence sequence ahead of local playback prompts a snapshot request.
So does a different generation or an unversioned event, except that a legacy
room still accepts legacy deltas until it sees a versioned roster. Requests
coalesce for up to 15 seconds. If the gap grows during a request, compare
the reply's full sequence with the new target. A compact seek that skips
a sequence can hide a missing rename, so it also triggers a refresh. A
delayed broadcast below that target leaves the request active. If an
unversioned change arrived during a request or a larger gap remains after
its reply, ask again. Retry an unanswered refresh every 15 seconds while
connected to that room. A current reply, disconnect or sleep cancels the
timer. Legacy deltas alone provide no ordering guarantee.

The server reserves a join before its first asynchronous step and processes
same-room joins in order so slower hydration cannot replace a newer snapshot or
clear its reservation. The join path checks for disconnect after asynchronous
room discovery, mutation, and departure work. A compare-and-swap reply can be
lost even if a socket was removed, so disconnect handling preserves the grace
cleanup for that participant. The server uses connection IDs to track which
sockets still hold a participant identity. The older disconnected flag remains
available during the reconnection grace period.

Joining and transferring a session both check the resulting set of connections
before each write. The 33rd distinct socket would displace a live socket on
normalization, so the server rejects it. Repeated joins on a retained socket
can still succeed.

The client cancels stale identity upgrades when joining again, even for the same
room, and uses a fresh correlation nonce after the new join. On the server, token
verification and room mutation remain bound to the original room, participant,
and socket. If an upgrade commits after disconnect cleanup began, the stale
request removes only its socket from the destination identity. The client bounds
the authentication response and its JSON parsing and separately bounds the join
and upgrade wait. Expired upgrades leave retained commands available for explicit
retry.

Sleep preserves the current room and mounted player so activity can reconnect.
The store records sleep before disconnect so the retry overlay stays closed. The
reconnect overlay uses an external countdown store and a cached snapshot that
keeps its identity until the data changes. This lets socket and timer effects
drive retries through `useSyncExternalStore`.

The store reports a dispatched join as true, an HTTP rejection as false, and a superseded connection attempt as null.

A compact playback update can arrive before the full snapshot for its media
run. Within a generation, keep the highest such update until the applied
sequence catches up. An earlier seek that still applies to the old run cannot
discard it. An accepted full snapshot updates the metadata watermark and
tries the pending update again. This costs one pending record per consumer.
The [delivery analysis](../audits/2026-12-12-runtime.md) describes the ordering
assumptions and a counterexample to clearing that record on every seek.
