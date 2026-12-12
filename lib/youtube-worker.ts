import { Worker } from "worker_threads";
import { setTimeout as wait } from "node:timers/promises";

export async function readYoutubeText(
  response: Response,
  maxBytes = 4 * 1024 * 1024,
) {
  const reader = response.body?.getReader();
  if (!reader) throw new Error("Missing YouTube response");
  try {
    if (!response.ok) throw new Error(`YouTube HTTP ${response.status}`);
    const decoder = new TextDecoder();
    let remaining = maxBytes;
    let text = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return text + decoder.decode();
      remaining -= value.byteLength;
      if (remaining < 0) throw new RangeError("YouTube response too large");
      text += decoder.decode(value, { stream: true });
    }
  } catch (error) {
    void reader.cancel().catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }
}

const workerCode = `
  import { parentPort, workerData } from 'node:worker_threads';
  import { createRequire } from 'node:module';
  import { join } from 'node:path';
  import { pathToFileURL } from 'node:url';
  import { promisify } from 'node:util';
  const require = createRequire(pathToFileURL(join(workerData.moduleRoot, 'package.json')));
  const yts = require('yt-search');

  const search = typeof workerData.query === 'string';
  const parse = promisify(search ? yts._parseSearchResultInitialData : yts._parsePlaylistInitialData);
  parentPort.on('message', async (html) => {
    let result;
    try {
      result = await parse(html);
    } catch (error) {
      parentPort.postMessage({ parseError: String(error) });
      return;
    }
    const data = search
      ? { videos: result.filter(yts._videoFilter).slice(0, 5).map(video => ({
          title: video.title,
          url: video.url,
          seconds: video.seconds,
          thumbnail: video.thumbnail,
          author: { name: video.author?.name },
        })) }
      : { title: result.title, videos: result.videos.filter(Boolean).map(video => ({
          title: video.title,
          videoId: video.videoId,
          duration: { seconds: video.duration?.seconds },
          thumbnail: video.thumbnail,
        })) };
    if (Buffer.byteLength(JSON.stringify(data)) > 4 * 1024 * 1024)
      throw new Error('YouTube result too large');
    parentPort.postMessage(data);
  });
`;

const workerUrl = new URL(
  `data:text/javascript;base64,${Buffer.from(workerCode).toString("base64")}`,
);

type Query = string | { listId: string };
type ScraperPool = {
  active: Map<string, Promise<unknown>>;
  workers: Set<Worker>;
};
const runtime = globalThis as typeof globalThis & {
  youtubeScrapers?: ScraperPool;
};
const pool: ScraperPool = (runtime.youtubeScrapers ??= {
  active: new Map(),
  workers: new Set(),
});

export class YoutubeBusyError extends Error {}

export function runYoutubeWorker(query: Query) {
  const key = JSON.stringify(query);
  const active = pool.active.get(key);
  if (active) return active;
  if (pool.workers.size >= 4)
    return Promise.reject(new YoutubeBusyError("YouTube scraper busy"));
  const result = scrape(query).finally(() => pool.active.delete(key));
  pool.active.set(key, result);
  return result;
}

async function fetchAndParse(
  query: Query,
  worker: Worker,
  signal: AbortSignal,
) {
  const path =
    typeof query === "string"
      ? "results?search_query=" + encodeURIComponent(query)
      : "playlist?list=" + encodeURIComponent(query.listId);
  for (let attempt = 0; ; attempt++) {
    try {
      const response = await fetch(
        `https://www.youtube.com/${path}&hl=en&gl=US`,
        {
          signal,
          cache: "no-store",
          headers: { accept: "text/html", "accept-language": "en-US" },
        },
      );
      const html = await readYoutubeText(response);
      signal.throwIfAborted();
      const reply = new Promise<{ parseError?: string }>((resolve) =>
        worker.once("message", resolve),
      );
      worker.postMessage(html);
      const parsed = await reply;
      if (parsed.parseError) throw new Error(parsed.parseError);
      return parsed;
    } catch (error) {
      if (attempt >= 3 || error instanceof RangeError || signal.aborted)
        throw error;
      await wait(333 * 2 ** attempt, undefined, { signal });
    }
  }
}

async function scrape(query: Query) {
  const worker = new Worker(workerUrl, {
    workerData: { query, moduleRoot: process.cwd() },
  });
  pool.workers.add(worker);
  const controller = new AbortController();
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await new Promise<unknown>((resolve, reject) => {
      timeout = setTimeout(() => reject(new Error("Timeout")), 5000);
      worker.once("error", reject);
      worker.once("exit", (code) => {
        pool.workers.delete(worker);
        reject(new Error(`Worker exited without a result (code ${code})`));
      });
      fetchAndParse(query, worker, controller.signal).then(resolve, reject);
    });
  } finally {
    clearTimeout(timeout);
    controller.abort();
    void worker
      .terminate()
      .catch((error) =>
        console.error("YouTube worker termination failed", error),
      );
  }
}
