# Persist room state through dirty marks

## Acknowledgement boundary

With Redis and PostgreSQL enabled, a successful Redis mutation both records
the room ID in `pending_db_syncs` and changes the live JSON. The two commands
run in one Lua invocation. A process can exit before any subsequent call,
so queuing from a post-commit callback left a loss window. Both playback
and full compare-and-swap validate the operation and prepare the replacement
before marking it. A mark error stops the write. Redis scripts provide
isolation but do not roll back earlier commands on execution errors. A
failure after marking can leave redundant work.

Pending rooms have no TTL. Activity and disconnect expiry requests leave
them pinned. A worker restoring the ordinary 24-hour TTL must also remove
the matching mark. The deployment must provide enough memory, a persistence
policy suitable for the loss budget and a single Redis execution domain
for the room, lock and pending set. The application cannot recover unflushed
changes if Redis loses those keys.

With PostgreSQL alone, the server serializes same-room CAS writes and waits
for an applied receipt before changing the cache or acknowledging the edit.
Playback takes the same path. A rejected database request leaves the prior
snapshot available. An explicit authority conflict invalidates that cache.
An aborted request can have committed, so equal-state retries must work.
Local dirty marks used by the queue helpers retain pending state across LRU
eviction. Memory-only operation without either service stays ephemeral.

## Progress and recovery

One periodic batch runs per process. Every ten seconds it takes up to fifty
marks at least five seconds old, ten rooms at a time. Waiting for five quiet
seconds would starve a room changing every two seconds. Repeated marks take
the greater of the previous score plus one millisecond and the current time
minus ten seconds. This distinguishes writes made in one millisecond and
preserves a future retry deadline.

The worker and shutdown flush acquire a ten-second per-room lease before
reading the cache. An acknowledgement checks both the owner token and
observed score. A later mark or replacement lease prevents removal. On a
`covered` or `retired` receipt the same check guards removal of the stale
cache copy. Continuing to serve that branch would allow commands that never
persist or eventually overwrite the winning branch. A missing receipt,
invalid payload or transport error keeps the work pending. A confirmed
missing cache entry can clear a legacy orphan mark.

A failed read or contested lease moves the observed mark behind older
eligible work. Fifty such failures could otherwise block the entire queue.
The periodic worker defers a failed database write for a minute. Flush
failures leave work available to other workers. Shutdown closes admission
to mutations, awaits in-flight writes and the active batch, then attempts
a final flush. A hard process kill can interrupt this attempt.

## Restores

A database write gets an eight-second abort signal. A restore shares an
eight-second deadline across the read and claim. The client can interpret
unexpected HTTP responses as empty results. Require HTTP 200, an exact
PostgREST count and either zero rows or one consistent snapshot or vacant
reservation with a decimal epoch. Preserve the `Content-Range` header at
the proxy. An ambiguous read aborts the join. The database also checks the
[observed version and epoch](0003-serialize-room-snapshot-writers.md)
before changing authority.
