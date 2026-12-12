# Bound YouTube search and playlist imports

YouTube search prefers the configured Google API and uses the scraper when its
key is absent, the request fails, or the API circuit breaker is open. Google
gets four seconds and 256 KiB. YouTube HTML gets 4 MiB per response on both
the scraper and independent playlist fallback paths. Server-side fetch counts
bytes after decompression, cancels a stream on overflow and never parses a
truncated prefix. Content-Length cannot enforce these limits.

The installed `yt-search` transport buffers the entire page. We fetch the page
ourselves and run its parser in a worker so a slow parse can be terminated.
Search and playlist lookup share four worker slots per Node.js runtime across
route module instances. Identical concurrent scraper queries share a worker
and its original five-second deadline. Each request pays its rate-limit charge.
Network and parse failures allow up to three retries within that deadline.
Oversized pages skip retries. A result, worker error, silent exit or timeout
settles the request and triggers cancellation and termination. Only worker
exit releases the slot. A distinct query at capacity gets HTTP 503. Other
playlist scrape failures can use an independent six-second HTML fallback.

The worker projects the fields the API consumes before posting a result.
Some scraper objects include functions that structured cloning rejects.
The projected JSON must fit in 4 MiB. Search transfers at most five videos.
Playlist lookup transfers the full list from the fetched page.
The routes skip malformed rows individually. Playlist import keeps the first
valid occurrence of each video ID in provider order. The HTML fallback walks
playlist containers iteratively, ignores recommendations outside the list
and skips entries explicitly tied to another playlist. Without a list container
it accepts legacy playlist rows and video lockups tied to the requested list.
The media composer aborts superseded searches and ignores their late replies.

The scraper parser exports are internal to `yt-search`. The real worker test
parses local search and playlist fixtures with the installed package to detect
incompatible upgrades. Route and worker limit tests use controlled responses
and worker events to exercise timeouts, overload, recovery and body limits.
