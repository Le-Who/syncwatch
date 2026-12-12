/**
 * @vitest-environment node
 */
import { describe, expect, it, vi } from "vitest";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";

import {
  createYoutubeWorkerModuleUrl,
  runYoutubeWorker,
} from "../lib/youtube-worker";

async function runWorker(workerData: object) {
  const worker = new Worker(createYoutubeWorkerModuleUrl(), {
    workerData,
  });
  try {
    const [message] = await once(worker, "message");
    return message;
  } finally {
    await worker.terminate();
  }
}

describe("YouTube worker module", () => {
  it("loads the installed scraper in a real Node worker", async () => {
    expect(await runWorker({ moduleRoot: process.cwd(), probe: true })).toEqual(
      {
        ready: true,
      },
    );
  });

  it("terminates a stalled playlist scraper at the five-second deadline", async () => {
    const moduleRoot = mkdtempSync(join(tmpdir(), "syncwatch-yts-"));
    const terminate = vi.spyOn(Worker.prototype, "terminate");
    vi.useFakeTimers();
    try {
      const mock = join(moduleRoot, "node_modules", "yt-search");
      mkdirSync(mock, { recursive: true });
      writeFileSync(
        join(mock, "index.js"),
        "module.exports = () => new Promise(() => setInterval(() => {}, 1000));",
      );
      const cwd = vi.spyOn(process, "cwd").mockReturnValue(moduleRoot);
      const pending = runYoutubeWorker({ listId: "PLslow" });
      cwd.mockRestore();
      vi.advanceTimersByTime(5000);
      await expect(pending).rejects.toThrow("Timeout");
      expect(terminate).toHaveBeenCalledOnce();
      await terminate.mock.results[0].value;
    } finally {
      vi.useRealTimers();
      vi.restoreAllMocks();
      rmSync(moduleRoot, { recursive: true, force: true });
    }
  });

  it("transfers search and playlist videos whose duration has a toString method", async () => {
    const moduleRoot = mkdtempSync(join(tmpdir(), "syncwatch-yts-"));
    try {
      const mock = join(moduleRoot, "node_modules", "yt-search");
      mkdirSync(mock, { recursive: true });
      writeFileSync(
        join(mock, "index.js"),
        `module.exports = async query => ({
          title: "Fixture",
          videos: [{ title: query.listId || query, videoId: "abc", url: "https://youtu.be/abc", seconds: 143,
            duration: { seconds: 143, toString() { return "2:23"; } } }]
        });`,
      );
      expect(await runWorker({ moduleRoot, query: "Episode" })).toMatchObject({
        success: true,
        data: { videos: [{ title: "Episode", seconds: 143 }] },
      });
      expect(
        await runWorker({ moduleRoot, query: { listId: "PL123" } }),
      ).toMatchObject({
        success: true,
        data: {
          title: "Fixture",
          videos: [
            { title: "PL123", videoId: "abc", duration: { seconds: 143 } },
          ],
        },
      });
    } finally {
      rmSync(moduleRoot, { recursive: true, force: true });
    }
  });
});
