# Order room mutations at the server

The server owns the shared playback timeline. Room mutation functions apply
changes in memory. The repository commits the version and any pending database
work together. The command service publishes events after commit. Fast mutations
use Redis Lua to apply authorization and the change atomically against the current leader and
participant role. The role and leader policy lives in TypeScript. Lua compares
the snapshots and returns a conflict if they have changed, so TypeScript can
reload and recheck authorization. Slow mutations use compare-and-swap and retry
against the new room snapshot when it changes.

A command's nonce supports a bounded, server-only idempotency history. Room
generation identifies the lifetime of an authority. A media run distinguishes
successive playbacks of an item, including when the same item plays again. Legacy
persisted rooms start at media run zero. A repeated Play on an already playing
room keeps the current playback anchor unless the request explicitly seeks. A
correction can move the anchor and set the nonce while preserving the playback
status. Playlist reordering preserves items that arrived concurrently, and
explicit Next and an accepted natural end share the same queue advance policy.

Buffering and recovery health belong to individual participants. A legacy
buffering command remains valid input and is an authorized no-op. Current clients
report provider health separately and reconcile to the latest canonical playback
for their current media epoch. Friends can keep watching while one participant
buffers, and the recovering provider can catch up locally. Legacy snapshots may
still contain the old room control mode. Current authorization derives from the
active room membership and roles.

Older callers can send flat Socket.IO command payloads. The server adapts those
payloads to the shared envelope and emits the legacy error event on rejection.
The nonce-correlated acknowledgement is the authoritative command response.

The browser and server share the same scalar nonce validator so both ends accept the same command identifiers.

Each repository read gives the caller a detached snapshot. A retry captures the
expected version before invoking the operation, so it can mutate that snapshot
in place and discard it on conflict. Reading a second copy added a full round
trip or a full serialization pass to each attempt. Redis and process-local
compare-and-swap require the generation to match as well as the version. A
restored room can reuse the last durable version. Only creation on a missing key
accepts version zero as the expected version. Local expiry belongs to the cache
entry and is replaced on write.

The socket takes a snapshot of the command's room and participant before the
first asynchronous check. The repository checks that participant on every
attempt. A later identity change cannot supply a different sender. The local
playback path shares the per-room ordering of queue commands. In memory-only
rooms the local cache owns a detached room and applies the playback change
without yielding between validation and commit. Only the timeline, history
and counters change. A
successful write renews the entry. Full reads and writes still copy the room.
This avoids copying a 500-item playlist on every seek without introducing
separate keys for permissions and playback.

Redis keeps one JSON string per room. JSON whitespace marks the start of the
format and separates membership, metadata and the timeline. JSON string
encoders escape those characters in field values. The gateway reads the
membership prefix for authorization. Lua rechecks membership and updates the
timeline suffix by byte offset, padding shorter replacements with spaces.
Playback therefore leaves queue and chat bytes untouched. The gateway receives
the room ID, sequence, server time and canonical playback.

Legacy strings remain readable. Rewriting the whole room through Lua's JSON
encoder rounded playlist durations and changed empty arrays to objects. On
the first successful playback change, Lua checks that the legacy bytes still
match the gateway's read before installing its reformatted metadata and the
updated timeline. A concurrent rename forces a retry even if permissions
are unchanged. A full compare-and-swap also writes the new format. Both
the gateway and Lua treat an absent legacy version as one.

When a durable commit records pending work, the room stays in Redis without
an expiry. Each later commit advances the pending score, even on a gateway
without a database connection. Otherwise a worker finishing an older write
could erase the newer request. The worker reads current state by room ID.
Only the bounded history determines duplicates. The last playback nonce can
outlive the history after a restore or a run of playlist edits.

The browser sends ordered IDs for a reorder. The server keeps the original
items and appends any unmentioned items in their current order. Metadata in a
500-item request could exceed the 50,000-byte command limit.

The player derives its preview from the same eligible set as the server.
When several shuffle candidates remain it shows a generic title. Only the
server samples the candidate on advancement.
