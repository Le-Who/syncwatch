import { describe, it, expect, vi, beforeEach } from "vitest";
import { GET } from "../route";
import { runYoutubeWorker, YoutubeBusyError } from "@/lib/youtube-worker";
import { checkRedisRateLimit } from "@/lib/redis-rate-limit";

vi.mock("@/lib/youtube-worker", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/youtube-worker")>()),
  runYoutubeWorker: vi.fn(),
}));

vi.mock("@/lib/redis-rate-limit", () => ({
  checkRedisRateLimit: vi.fn().mockReturnValue(true),
}));

describe("GET /api/youtube/playlist", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.unstubAllGlobals();
    vi.mocked(checkRedisRateLimit).mockResolvedValue(true);
  });

  const createRequest = (url: string) => {
    return new Request(url);
  };

  it("should return 400 Bad Request if listId is missing", async () => {
    const req = createRequest("http://localhost:3000/api/youtube/playlist");
    const response = await GET(req);

    expect(response.status).toBe(400);
    const data = await response.json();
    expect(data.error).toBe("listId missing or invalid");
  });

  it("should return mapped playlist videos on successful search", async () => {
    const mockYtsResponse = {
      title: "My Awesome Playlist",
      videos: [
        {
          title: "Test Video 1",
          videoId: "test_id_1",
          duration: { seconds: 120 },
          thumbnail: "https://img.youtube.com/vi/test_id_1/hqdefault.jpg",
        },
        {
          title: "Test Video 2",
          videoId: "test_id_2",
        },
      ],
    };

    vi.mocked(runYoutubeWorker).mockResolvedValue(mockYtsResponse as any);

    const req = createRequest(
      "http://localhost:3000/api/youtube/playlist?listId=PL12345",
    );
    const response = await GET(req);

    expect(response.status).toBe(200);
    expect(checkRedisRateLimit).toHaveBeenCalledWith(
      "api:youtube-playlist:unknown",
      10,
      60000,
    );
    const data = await response.json();

    expect(runYoutubeWorker).toHaveBeenCalledWith({ listId: "PL12345" });
    expect(data.title).toBe("My Awesome Playlist");
    expect(data.videos).toHaveLength(2);

    expect(data.videos[0]).toEqual({
      title: "Test Video 1",
      url: "https://www.youtube.com/watch?v=test_id_1",
      duration: 120,
      thumbnail: "https://img.youtube.com/vi/test_id_1/hqdefault.jpg",
    });

    expect(data.videos[1]).toEqual({
      title: "Test Video 2",
      url: "https://www.youtube.com/watch?v=test_id_2",
      duration: 0,
      thumbnail: "",
    });
  });

  it("preserves the first occurrence of each playable video in order", async () => {
    vi.mocked(runYoutubeWorker).mockResolvedValue({
      title: "Mixed",
      videos: [
        { title: "First", videoId: "first" },
        { title: "Unavailable" },
        { title: "Second", videoId: "second" },
        { title: "Repeated", videoId: "first" },
      ],
    });
    const response = await GET(
      createRequest("http://localhost/api/youtube/playlist?listId=PLmixed"),
    );
    expect(
      (await response.json()).videos.map((v: { title: string }) => v.title),
    ).toEqual(["First", "Second"]);
  });

  it("should handle completely missing playlist title gracefully", async () => {
    const mockYtsResponse = {
      videos: [],
    };
    vi.mocked(runYoutubeWorker).mockResolvedValue(mockYtsResponse as any);

    const req = createRequest(
      "http://localhost:3000/api/youtube/playlist?listId=PL12345",
    );
    const response = await GET(req);

    expect(response.status).toBe(200);
    const data = await response.json();
    expect(data.title).toBe("Unknown Playlist");
  });

  it("rejects scraper overload without starting an independent fallback", async () => {
    vi.mocked(runYoutubeWorker).mockRejectedValue(new YoutubeBusyError());
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const response = await GET(
      createRequest("http://localhost/api/youtube/playlist?listId=PLbusy"),
    );
    expect(response.status).toBe(503);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("excludes recommendations explicitly linked to another playlist", async () => {
    vi.mocked(runYoutubeWorker).mockRejectedValue(new Error("offline"));
    const data = {
      contents: [
        { playlistVideoRenderer: { videoId: "keep", title: "Mine" } },
        {
          lockupViewModel: {
            contentId: "other",
            rendererContext: {
              commandContext: {
                onTap: {
                  innertubeCommand: {
                    watchEndpoint: { playlistId: "PLOther" },
                  },
                },
              },
            },
          },
        },
      ],
    };
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValue(
          new Response(`var ytInitialData = ${JSON.stringify(data)};`),
        ),
    );
    const response = await GET(
      createRequest("http://localhost/api/youtube/playlist?listId=PLmine"),
    );
    expect((await response.json()).videos).toEqual([
      expect.objectContaining({ title: "Mine" }),
    ]);
  });

  it("returns only the playlist when recommendations lack playlist IDs", async () => {
    vi.mocked(runYoutubeWorker).mockRejectedValue(new Error("offline"));
    const data = {
      contents: [
        {
          richShelfRenderer: {
            contents: [{ lockupViewModel: { contentId: "ad" } }],
          },
        },
        {
          playlistVideoListRenderer: {
            contents: [
              { playlistVideoRenderer: { videoId: "mine" } },
              { lockupViewModel: { contentId: "also-mine" } },
            ],
          },
        },
        { lockupViewModel: { contentId: "other" } },
        { playlistVideoRenderer: { videoId: "outside-list" } },
      ],
      sidebar: { playlistVideoRenderer: { videoId: "extra" } },
    };
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValue(
          new Response(`var ytInitialData = ${JSON.stringify(data)};`),
        ),
    );
    const response = await GET(
      createRequest("http://localhost/api/youtube/playlist?listId=PLmine"),
    );
    expect(
      (await response.json()).videos.map((v: { url: string }) => v.url),
    ).toEqual([
      "https://www.youtube.com/watch?v=mine",
      "https://www.youtube.com/watch?v=also-mine",
    ]);
  });

  it("keeps playlist order and durations through deeply nested provider data", async () => {
    vi.mocked(runYoutubeWorker).mockRejectedValue(new Error("offline"));
    const nest = (leaf: string) =>
      "[".repeat(12_000) + leaf + "]".repeat(12_000);
    const badge = nest('{"text":"2:23"}');
    const entry = nest(
      `{"lockupViewModel":{"contentId":"mine","badges":${badge}}}`,
    );
    const data = `{"contents":{"playlistVideoListRenderer":{"contents":[${entry},{"playlistVideoRenderer":{"videoId":"second"}}]}}}`;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(`var ytInitialData = ${data};`)),
    );
    const response = await GET(
      createRequest("http://localhost/api/youtube/playlist?listId=PLdeep"),
    );
    expect(response.status).toBe(200);
    expect((await response.json()).videos).toMatchObject([
      { duration: 143, url: "https://www.youtube.com/watch?v=mine" },
      { url: "https://www.youtube.com/watch?v=second" },
    ]);
  });

  it("cancels oversized HTML even with a misleading Content-Length and a complete prefix", async () => {
    vi.mocked(runYoutubeWorker).mockRejectedValue(new Error("offline"));
    const cancel = vi.fn();
    const body = new ReadableStream(
      {
        start(controller) {
          controller.enqueue(
            new TextEncoder().encode('var ytInitialData = {"contents":[]};'),
          );
          controller.enqueue(new Uint8Array(4 * 1024 * 1024));
        },
        pull(controller) {
          controller.close();
        },
        cancel,
      },
      { highWaterMark: 0 },
    );
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValue(
          new Response(body, { headers: { "content-length": "8" } }),
        ),
    );
    const response = await GET(
      createRequest("http://localhost/api/youtube/playlist?listId=PLhuge"),
    );
    expect(response.status).toBe(500);
    expect(cancel).toHaveBeenCalledOnce();
  });

  it("should fall back to parsing YouTube playlist HTML if yt-search throws an error", async () => {
    vi.mocked(runYoutubeWorker).mockRejectedValue(new Error("yts crashed"));
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(
          `<html><head><title>Fallback</title></head><body><script>
          var ytInitialData = {
            "metadata": {
              "playlistMetadataRenderer": { "title": "Fallback Playlist" }
            },
            "contents": {
              "twoColumnBrowseResultsRenderer": {
                "tabs": [{
                  "tabRenderer": {
                    "content": {
                      "sectionListRenderer": {
                        "contents": [{
                          "itemSectionRenderer": {
                            "contents": [{
                              "lockupViewModel": {
                                "contentId": "fallback123",
                                "contentType": "LOCKUP_CONTENT_TYPE_VIDEO",
                                "contentImage": {
                                  "thumbnailViewModel": {
                                    "image": {
                                      "sources": [{
                                        "url": "https://img.youtube.com/vi/fallback123/hqdefault.jpg",
                                        "width": 480,
                                        "height": 360
                                      }]
                                    },
                                    "overlays": [{
                                      "thumbnailBottomOverlayViewModel": {
                                        "badges": [{
                                          "thumbnailBadgeViewModel": { "text": "1:23" }
                                        }]
                                      }
                                    }]
                                  }
                                },
                                "metadata": {
                                  "lockupMetadataViewModel": {
                                    "title": { "content": "Fallback Video" },
                                    "metadata": {
                                      "contentMetadataViewModel": {
                                        "metadataRows": [{
                                          "metadataParts": [{
                                            "text": { "content": "Fallback Channel" }
                                          }]
                                        }]
                                      }
                                    }
                                  }
                                },
                                "rendererContext": {
                                  "commandContext": {
                                    "onTap": {
                                      "innertubeCommand": {
                                        "watchEndpoint": {
                                          "videoId": "fallback123",
                                          "playlistId": "PL12345",
                                          "index": 0
                                        }
                                      }
                                    }
                                  }
                                }
                              }
                            }]
                          }
                        }]
                      }
                    }
                  }
                }]
              }
            }
          };
          </script></body></html>`,
          { status: 200, headers: { "content-type": "text/html" } },
        ),
      ),
    );

    const req = createRequest(
      "http://localhost:3000/api/youtube/playlist?listId=PL12345",
    );
    const response = await GET(req);

    expect(response.status).toBe(200);
    const data = await response.json();
    expect(data.title).toBe("Fallback Playlist");
    expect(data.videos).toEqual([
      {
        title: "Fallback Video",
        url: "https://www.youtube.com/watch?v=fallback123",
        duration: 83,
        thumbnail: "https://img.youtube.com/vi/fallback123/hqdefault.jpg",
        author: "Fallback Channel",
      },
    ]);
  });
});
