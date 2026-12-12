# Bound the YouTube search fallback in a worker

YouTube search prefers the configured Google API and uses the scraper when its
key is absent, the request fails, or the API circuit breaker is open. The scraper
runs in a worker because its underlying promise can outlive a request deadline.
Search and playlist lookup share one worker implementation. Each invocation
gets five seconds. A result, error, exit without a message or timeout settles
the request and initiates termination. A failed playlist scrape can still use
the independent six-second HTML fallback.

The worker projects the fields the API consumes before posting a result.
Some scraper objects include functions that structured cloning rejects.
Search transfers at most five videos. Playlist lookup transfers the full list.
The routes skip malformed rows individually. Playlist import keeps the first
valid occurrence of each video ID in provider order. The HTML fallback skips
entries explicitly tied to another playlist.

Concurrent identical scraper queries in one module share a worker and its
original five-second deadline. Completion or failure removes the entry.
Requests still pay their own rate-limit charge. Google and HTML fetches
remain independent. The media composer aborts superseded searches and
ignores their late replies.

The route tests replace the worker boundary so response parsing and mapping can
run without a live scraper.
