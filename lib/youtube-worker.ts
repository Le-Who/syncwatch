import { Worker } from "worker_threads";

const workerCode = `
  import { parentPort, workerData } from 'node:worker_threads';
  import { createRequire } from 'node:module';
  import { join } from 'node:path';
  import { pathToFileURL } from 'node:url';
  const require = createRequire(pathToFileURL(join(workerData.moduleRoot, 'package.json')));
  const yts = require('yt-search');

  if (workerData.probe === true) {
    parentPort.postMessage({ ready: true });
  } else {
    yts(workerData.query).then((res) => {
      const videos = Array.isArray(res.videos) ? res.videos.filter(Boolean) : [];
      const data = typeof workerData.query === 'string'
        ? { videos: videos.slice(0, 5).map(video => ({
            title: video.title,
            url: video.url,
            seconds: video.seconds,
            thumbnail: video.thumbnail,
            author: { name: video.author?.name },
          })) }
        : { title: res.title, videos: videos.map(video => ({
            title: video.title,
            videoId: video.videoId,
            duration: { seconds: video.duration?.seconds },
            thumbnail: video.thumbnail,
          })) };
      parentPort.postMessage({ success: true, data });
    }).catch((err) => {
      parentPort.postMessage({ success: false, error: err.message });
    });
  }
`;

export function createYoutubeWorkerModuleUrl(): URL {
  return new URL(
    `data:text/javascript;base64,${Buffer.from(workerCode).toString("base64")}`,
  );
}

type Query = string | { listId: string };
const activeScrapes = new Map<string, Promise<unknown>>();

export function runYoutubeWorker(query: Query) {
  const key = JSON.stringify(query);
  const active = activeScrapes.get(key);
  if (active) return active;
  const result = scrape(query).finally(() => activeScrapes.delete(key));
  activeScrapes.set(key, result);
  return result;
}

async function scrape(query: Query) {
  const worker = new Worker(createYoutubeWorkerModuleUrl(), {
    workerData: { query, moduleRoot: process.cwd() },
  });
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await new Promise<unknown>((resolve, reject) => {
      timeout = setTimeout(() => reject(new Error("Timeout")), 5000);
      worker.once("message", (msg) => {
        if (msg.success) resolve(msg.data);
        else reject(new Error(msg.error));
      });
      worker.once("error", reject);
      worker.once("exit", (code) =>
        reject(new Error(`Worker exited without a result (code ${code})`)),
      );
    });
  } finally {
    clearTimeout(timeout);
    void worker.terminate();
  }
}
