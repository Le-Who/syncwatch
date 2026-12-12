# Persist room state through dirty marks

Live room changes update the cache first. Redis stores each pending database
write as a dirty room mark with a score that represents its pending write and
retry time. Each mark gets a later score, including marks made within one
millisecond. A new mutation during a retry window preserves the retry deadline
and advances the score by at least one millisecond. The worker acknowledges or
defers only the mark it read so a mutation during persistence remains queued.

A failed cache read or lease request moves the observed mark to the current
time if it still matches. Fifty repeated failures could otherwise fill the
entire first page and prevent the next room from being saved. A failed read
during shutdown leaves the mark in place. Shutdown processes other
rooms after a transient read or write failure and preserves retryable work. The
local queue claims each room before awaiting persistence, which leaves any new
mark available to a later flush.

Redis-less operation uses bounded process-local room storage. Reads and writes
clone mutable room snapshots so callers cannot change cached room state without a
repository write. Database hydration retains the room identity and starts a new
cache authority generation. The winning compare-and-swap stores that generation,
and normalization preserves it on subsequent reads.

With a five-second quiet period, a room changing every two seconds could wait
forever. The first Redis score is the current time in milliseconds. A repeated
mark uses the greater of the previous score plus one and the current time minus
one ten-second worker interval. This bounds how far a renewed mark can jump
ahead of older work under ordinary traffic and preserves a future retry score.
The worker takes up to fifty eligible rooms, ten at a time.

Only one periodic batch runs per process. Shutdown waits for it before taking
its final queue snapshot so a failed local write can rejoin the queue. Each
snapshot RPC gets an eight-second abort signal inside the ten-second worker
lease. The lock can still expire during a process pause, so a worker releases
it only when its random token still matches. Aborting a request does not prove
the database rolled it back. The SQL version check remains necessary.

Room hydration uses the same eight-second abort deadline. A stalled database
read could block every subsequent join on that socket. The installed client
can turn an unexpected HTTP response into an empty result. On a cache miss,
request an exact count on the unique room ID and accept only HTTP 200 with
zero or one row and a matching count. Only a confirmed empty array permits
creation. This adds work on cache misses and requires the PostgREST
`Content-Range` header. A failed or ambiguous read aborts the join before
cache creation. At ingress, stored strings exclude NUL and unpaired
surrogates, and media durations fit the SQL integer projection.
