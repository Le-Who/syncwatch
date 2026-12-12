/**
 * @vitest-environment node
 */
import { describe, expect, it, vi } from "vitest";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";

import { runYoutubeWorker } from "../lib/youtube-worker";

describe("YouTube worker module", () => {
  it("terminates a stalled playlist scraper at the five-second deadline", async () => {
    const moduleRoot = mkdtempSync(join(tmpdir(), "syncwatch-yts-"));
    const channel = new BroadcastChannel(moduleRoot);
    const terminate = vi.spyOn(Worker.prototype, "terminate");
    vi.useFakeTimers();
    try {
      const mock = join(moduleRoot, "node_modules", "yt-search");
      mkdirSync(mock, { recursive: true });
      writeFileSync(
        join(mock, "index.js"),
        `exports._parsePlaylistInitialData = () => {
          new BroadcastChannel(${JSON.stringify(moduleRoot)}).postMessage("started");
          setInterval(() => {}, 1000);
        };`,
      );
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => new Response("<html/>")),
      );
      const cwd = vi.spyOn(process, "cwd").mockReturnValue(moduleRoot);
      const started = once(channel, "message");
      const pending = runYoutubeWorker({ listId: "PLslow" });
      cwd.mockRestore();
      await started;
      vi.advanceTimersByTime(5000);
      await expect(pending).rejects.toThrow("Timeout");
      expect(terminate).toHaveBeenCalledOnce();
      await terminate.mock.results[0].value;
    } finally {
      channel.close();
      vi.useRealTimers();
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
      rmSync(moduleRoot, { recursive: true, force: true });
    }
  });

  it("retries transient HTTP and parser failures with the installed scraper", async () => {
    const video = {
      title: { simpleText: "Episode" },
      videoId: "abc",
      thumbnail: { thumbnails: [{ url: "https://example.com/abc.jpg" }] },
      lengthText: { simpleText: "2:23" },
    };
    const html = (data: object) =>
      new Response(
        `<script>var ytInitialData = ${JSON.stringify(data)};</script>`,
      );
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(new Response("", { status: 503 }))
      .mockResolvedValueOnce(
        html({
          itemSectionRenderer: {
            contents: [{ videoRenderer: video }, { videoRenderer: video }],
          },
        }),
      )
      .mockResolvedValueOnce(new Response("<html>Incomplete</html>"))
      .mockResolvedValueOnce(
        html({
          microformat: {
            title: "Fixture",
            urlCanonical: "https://www.youtube.com/playlist?list=PL123",
          },
          sidebar: {
            playlistSidebarRenderer: {
              items: [{ stats: [{ simpleText: "1 video" }] }],
            },
          },
          playlistVideoListRenderer: {
            contents: [{ playlistVideoRenderer: video }],
          },
        }),
      );
    vi.stubGlobal("fetch", fetch);
    try {
      expect(await runYoutubeWorker("Episode")).toMatchObject({
        videos: [{ title: "Episode", seconds: 143 }],
      });
      expect(await runYoutubeWorker({ listId: "PL123" })).toMatchObject({
        title: "Fixture",
        videos: [
          { title: "Episode", videoId: "abc", duration: { seconds: 143 } },
        ],
      });
      expect(fetch).toHaveBeenCalledTimes(4);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
