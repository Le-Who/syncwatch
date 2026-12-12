import { EventEmitter } from "node:events";
import { afterEach, expect, it, vi } from "vitest";
import { readYoutubeText, runYoutubeWorker } from "../lib/youtube-worker";

const workers: EventEmitter[] = [];
vi.mock("worker_threads", async () => {
  const { EventEmitter } = await import("node:events");
  class Worker extends EventEmitter {
    constructor() {
      super();
      workers.push(this);
    }
    postMessage() {}
    terminate() {
      return new Promise<number>((resolve) => this.once("exit", resolve));
    }
  }
  return { Worker, default: { Worker } };
});

afterEach(async () => {
  for (const worker of workers) worker.emit("exit", 0);
  workers.length = 0;
  await vi.runAllTimersAsync();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("shares four slots across routes until exit, even after timeout or success", async () => {
  vi.useFakeTimers();
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response("<html/>")),
  );
  const start = (query: string | { listId: string }) =>
    runYoutubeWorker(query).catch((error: Error) => error.message);
  const first = start("same");
  const duplicate = start("same");
  const rest = [start("b"), start({ listId: "c" }), start("d")];
  vi.resetModules();
  const separateRoute = await import("../lib/youtube-worker");
  const overflow = separateRoute
    .runYoutubeWorker({ listId: "e" })
    .catch((error: Error) => error.message);
  await vi.advanceTimersByTimeAsync(0);
  expect(workers).toHaveLength(4);
  expect(await overflow).toMatch(/busy/i);
  workers[0].emit("message", "ok");
  expect(await Promise.all([first, duplicate])).toEqual(["ok", "ok"]);
  await vi.advanceTimersByTimeAsync(5000);
  expect(await Promise.all(rest)).toEqual(["Timeout", "Timeout", "Timeout"]);
  expect(await start("new")).toMatch(/busy/i);
  workers[1].emit("exit", 1);
  const resumed = start("new");
  await vi.advanceTimersByTimeAsync(0);
  expect(workers).toHaveLength(5);
  workers[4].emit("message", "resumed");
  expect(await resumed).toBe("resumed");
});

it("aborts a stalled page read without extending a late duplicate's deadline", async () => {
  vi.useFakeTimers();
  const fetch = vi.fn(
    (_url: string, _options: RequestInit) => new Promise<Response>(() => {}),
  );
  vi.stubGlobal("fetch", fetch);
  const first = runYoutubeWorker("slow");
  const outcome = expect(first).rejects.toThrow("Timeout");
  await vi.advanceTimersByTimeAsync(4999);
  expect(runYoutubeWorker("slow")).toBe(first);
  expect(fetch).toHaveBeenCalledOnce();
  const signal = fetch.mock.calls[0][1].signal;
  expect(signal?.aborted).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  await outcome;
  expect(signal?.aborted).toBe(true);
});

it("rejects a large scraper response before sending it to the parser", async () => {
  vi.useFakeTimers();
  const fetch = vi.fn(
    async () => new Response(new Uint8Array(4 * 1024 * 1024 + 1)),
  );
  vi.stubGlobal("fetch", fetch);
  await expect(runYoutubeWorker("large")).rejects.toThrow("too large");
  expect(fetch).toHaveBeenCalledOnce();
});

it("accepts the final UTF-8 byte exactly at the cap across chunks", async () => {
  vi.useFakeTimers();
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array([0x61, 0xc3]));
      controller.enqueue(new Uint8Array([0xa9]));
      controller.close();
    },
  });
  await expect(readYoutubeText(new Response(body), 3)).resolves.toBe("aé");
  expect(body.locked).toBe(false);
});

it("holds an errored worker's slot until exit and lets its query be retried", async () => {
  vi.useFakeTimers();
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response("<html/>")),
  );
  for (let i = 0; i < 4; i++) {
    const pending = runYoutubeWorker("crash");
    workers[i].emit("error", new Error("parser crashed"));
    await expect(pending).rejects.toThrow("parser crashed");
  }
  await expect(runYoutubeWorker("crash")).rejects.toThrow(/busy/i);
  workers[0].emit("exit", 1);
  const retry = runYoutubeWorker("crash");
  await vi.advanceTimersByTimeAsync(0);
  expect(workers).toHaveLength(5);
  workers[4].emit("message", "ok");
  await expect(retry).resolves.toBe("ok");
});
