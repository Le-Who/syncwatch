import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import yts from "yt-search";
import * as rateLimit from "@/lib/redis-rate-limit";

vi.mock("yt-search", () => {
  return {
    default: vi.fn(),
  };
});
vi.mock("@/lib/redis-rate-limit");

vi.mock("worker_threads", () => {
  const { EventEmitter } = require("events");
  class MockWorker extends EventEmitter {
    constructor(
      _code: string,
      private options: any,
    ) {
      super();
    }
    postMessage() {
      const options = this.options;
      setTimeout(async () => {
        if (options.workerData.query === "silent-exit") {
          this.emit("exit", 0);
          return;
        }
        if ((global as any).forceWorkerThrow) {
          this.emit("error", new Error("yts crashed"));
          return;
        }

        try {
          const ytsModule = await import("yt-search");
          const ytsMock = ytsModule.default as unknown as import("vitest").Mock;
          const res = await ytsMock(options.workerData.query);
          this.emit("message", res);
        } catch (err: any) {
          this.emit("error", err);
        }
      }, 0);
    }
    async terminate() {
      this.emit("exit", 0);
    }
  }
  return {
    default: { Worker: MockWorker },
    Worker: MockWorker,
    __esModule: true,
  };
});

describe("GET /api/youtube/search", () => {
  let GET: typeof import("../route").GET;
  const mockProvider = (google = vi.fn()) =>
    vi.stubGlobal("fetch", (url: string) =>
      url.startsWith("https://www.youtube.com/")
        ? Promise.resolve(new Response("<html/>"))
        : google(url),
    );
  beforeEach(async () => {
    vi.resetModules();
    vi.resetAllMocks();
    GET = (await import("../route")).GET;
    vi.mocked(rateLimit.checkRedisRateLimit).mockResolvedValue(true);
    delete process.env.YOUTUBE_API_KEY;
    mockProvider();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const createRequest = (url: string, ip: string = "127.0.0.1") => {
    return new Request(url, {
      headers: new Headers({
        "x-forwarded-for": ip,
      }),
    });
  };

  it("should return 429 Too Many Requests if rate limit is exceeded", async () => {
    vi.mocked(rateLimit.checkRedisRateLimit).mockResolvedValueOnce(false);

    const req = createRequest(
      "http://localhost:3000/api/youtube/search?q=test",
    );
    const response = await GET(req);

    expect(response.status).toBe(429);
    const data = await response.json();
    expect(data.error).toBe("Too many requests");
    expect(rateLimit.checkRedisRateLimit).toHaveBeenCalledWith(
      "api:youtube-search:unknown",
      20,
      60_000,
    );
  });

  it("should return 400 Bad Request if query is missing", async () => {
    const req = createRequest("http://localhost:3000/api/youtube/search");
    const response = await GET(req);

    expect(response.status).toBe(400);
    const data = await response.json();
    expect(data.error).toBe("Query missing or invalid");
  });

  it("should return mapped video results on successful search", async () => {
    const mockYtsResponse = {
      videos: [
        {
          title: "Test Video 1",
          url: "https://youtube.com/watch?v=123",
          seconds: 120,
          thumbnail: "https://img.youtube.com/vi/123/0.jpg",
          author: { name: "Test Author" },
        },
        {
          title: "Test Video 2",
          url: "https://youtube.com/watch?v=456",
          seconds: 60,
          thumbnail: "https://img.youtube.com/vi/456/0.jpg",
        },
      ],
    };

    vi.mocked(yts).mockResolvedValue(mockYtsResponse as any);

    const req = createRequest(
      "http://localhost:3000/api/youtube/search?q=testquery",
    );
    const response = await GET(req);

    expect(response.status).toBe(200);
    const data = await response.json();

    expect(data.videos).toHaveLength(2);
    expect(data.videos[0]).toEqual({
      title: "Test Video 1",
      url: "https://youtube.com/watch?v=123",
      duration: 120,
      thumbnail: "https://img.youtube.com/vi/123/0.jpg",
      author: "Test Author",
    });

    expect(data.videos[1].author).toBe("Unknown");
  });

  it("keeps playable search results when another row has no URL", async () => {
    vi.mocked(yts).mockResolvedValueOnce({
      videos: [
        { title: "Unavailable" },
        { title: "Valid", url: "https://youtu.be/clip" },
      ],
    } as any);
    const response = await GET(
      createRequest("http://localhost/api/youtube/search?q=mixed"),
    );
    expect((await response.json()).videos).toEqual([
      expect.objectContaining({ title: "Valid" }),
    ]);
  });

  it("shares overlapping scrapes, still charges each request and retries failures", async () => {
    const lookup = () =>
      GET(createRequest("http://localhost/api/youtube/search?q=retry"));
    vi.mocked(yts).mockRejectedValue(new Error("offline"));
    const responses = await Promise.all([lookup(), lookup()]);
    expect(responses.map((r) => r.status)).toEqual([503, 503]);
    expect(rateLimit.checkRedisRateLimit).toHaveBeenCalledTimes(2);
    expect(yts).toHaveBeenCalledTimes(1);
    vi.mocked(yts).mockResolvedValueOnce({ videos: [] } as any);
    expect((await lookup()).status).toBe(200);
    expect(yts).toHaveBeenCalledTimes(2);
  });

  it("skips Google results with missing video IDs", async () => {
    vi.stubEnv("YOUTUBE_API_KEY", "test-only");
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        Response.json({
          items: [
            { id: {}, snippet: { title: "Missing ID" } },
            { id: { videoId: "valid" }, snippet: { title: "Found" } },
          ],
        }),
      ),
    );
    try {
      const response = await GET(
        createRequest("http://localhost/api/youtube/search?q=google"),
      );
      expect((await response.json()).videos).toEqual([
        expect.objectContaining({ title: "Found" }),
      ]);
    } finally {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }
  });

  it("falls back when Google's decoded body exceeds 256 KiB", async () => {
    vi.stubEnv("YOUTUBE_API_KEY", "test-only");
    mockProvider(
      vi
        .fn()
        .mockResolvedValue(
          Response.json({ items: [], padding: "é".repeat(131_072) }),
        ),
    );
    vi.mocked(yts).mockResolvedValueOnce({
      videos: [{ title: "Scraped", url: "https://youtu.be/ok" }],
    } as any);
    try {
      const response = await GET(
        createRequest("http://localhost/api/youtube/search?q=big"),
      );
      expect((await response.json()).videos).toEqual([
        expect.objectContaining({ title: "Scraped" }),
      ]);
    } finally {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }
  });

  it("bypasses Google for one minute after five failures", async () => {
    const time = vi.spyOn(Date, "now").mockReturnValue(1000);
    const google = vi.fn().mockRejectedValue(new Error("offline"));
    vi.stubEnv("YOUTUBE_API_KEY", "test-only");
    mockProvider(google);
    vi.mocked(yts).mockResolvedValue({ videos: [] } as any);
    const lookup = (i: number) =>
      GET(createRequest(`http://localhost/api/youtube/search?q=breaker${i}`));
    try {
      for (let i = 0; i < 6; i++) expect((await lookup(i)).status).toBe(200);
      expect(google).toHaveBeenCalledTimes(5);
      time.mockReturnValue(61_001);
      expect((await lookup(6)).status).toBe(200);
      expect(google).toHaveBeenCalledTimes(6);
    } finally {
      time.mockRestore();
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }
  });

  it("returns 503 if both the Google API and its fallback fail", async () => {
    vi.stubEnv("YOUTUBE_API_KEY", "test-only");
    mockProvider(vi.fn().mockRejectedValue(new Error("unavailable")));
    vi.mocked(yts).mockRejectedValueOnce(new Error("worker failed"));
    try {
      const response = await GET(
        createRequest("http://localhost/api/youtube/search?q=double-failure"),
      );
      expect(response.status).toBe(503);
    } finally {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }
  });

  it("returns 503 if the worker exits cleanly without posting a result", async () => {
    const response = await GET(
      createRequest("http://localhost/api/youtube/search?q=silent-exit"),
    );
    expect(response.status).toBe(503);
  });

  it("should return 503 if yt-search throws an error resulting in service unavailability", async () => {
    (global as any).forceWorkerThrow = true;

    const req = createRequest(
      "http://localhost:3000/api/youtube/search?q=errorquery",
    );
    const response = await GET(req);

    expect(response.status).toBe(503);
    const data = await response.json();
    expect(data.error).toBe("Search service temporarily unavailable");

    delete (global as any).forceWorkerThrow;
  });
});
