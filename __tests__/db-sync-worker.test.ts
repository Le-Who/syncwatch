/** @vitest-environment node */
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import type { Redis } from "ioredis";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { roomWithParticipants } from "./helpers/room-fixtures";

class RedisTransport {
  pending = new Map<string, number>();
  rooms = new Map<string, string>();
  failedReads = new Set<string>();
  locks = new Map<string, string>();

  async zadd(_key: string, score: number, member: string) {
    this.pending.set(member, score);
    return 1;
  }
  async zrem(_key: string, member: string) {
    return Number(this.pending.delete(member));
  }
  async eval(
    script: string,
    keys: number,
    key: string,
    ...args: (string | number)[]
  ) {
    const [member, score, retry] = args.slice(keys - 1) as [
      string,
      string | number,
      (number | string)?,
    ];
    if (key.startsWith("db_sync_lock:")) {
      return this.locks.get(key) === member
        ? Number(this.locks.delete(key))
        : 0;
    }
    if (keys === 3 && this.locks.get(String(args[1])) !== args[5]) return 0;
    if ((keys !== 1 && keys !== 3) || key !== "pending_db_syncs")
      throw new Error("Unexpected Lua keys");
    if (retry === undefined) {
      const previous = this.pending.get(member);
      const now = Number(score);
      this.pending.set(
        member,
        previous === undefined ? now : Math.max(now - 10_000, previous + 1),
      );
      return 1;
    }
    if (String(this.pending.get(member)) !== String(score)) return 0;
    if (retry === "") return Number(this.pending.delete(member));
    this.pending.set(member, Number(retry));
    return 1;
  }
  async zrangebyscore(
    _key: string,
    min: string,
    max: number | string,
    ...options: Array<string | number>
  ) {
    const limit = options.indexOf("LIMIT");
    const offset = limit === -1 ? 0 : Number(options[limit + 1]);
    const count = limit === -1 ? Infinity : Number(options[limit + 2]);
    return [...this.pending]
      .filter(
        ([, score]) =>
          score >= (min === "-inf" ? -Infinity : Number(min)) &&
          score <= (max === "+inf" ? Infinity : Number(max)),
      )
      .sort((a, b) => a[1] - b[1])
      .slice(offset, offset + count)
      .flatMap(([id, score]) =>
        options.includes("WITHSCORES") ? [id, String(score)] : [id],
      );
  }
  async get(key: string) {
    if (this.failedReads.has(key)) throw new Error("Redis read unavailable");
    return this.rooms.get(key) ?? null;
  }
  async set(
    key: string,
    value: string,
    _px?: string,
    _ttl?: number,
    nx?: string,
  ) {
    if (nx && this.locks.has(key)) return null;
    if (nx) this.locks.set(key, value);
    else this.rooms.set(key, value);
    return "OK";
  }
  async del(key: string) {
    return Number(this.locks.delete(key));
  }
  async expire() {
    return 1;
  }
}

const redisGlobal = globalThis as unknown as { redisClient: Redis | null };
let sync: typeof import("../lib/db-sync");
let actor: typeof import("../lib/redis-actor");
let redis: RedisTransport;
let snapshots: Array<{ name: string; version: number }>;
let failRpc: "returned" | "thrown" | null;
let rpcCode: string;
let client: SupabaseClient;

beforeEach(async () => {
  vi.resetModules();
  vi.useFakeTimers();
  vi.setSystemTime(1_000_000);
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  redis = new RedisTransport();
  redisGlobal.redisClient = redis as unknown as Redis;
  sync = await import("../lib/db-sync");
  actor = await import("../lib/redis-actor");
  snapshots = [];
  failRpc = null;
  rpcCode = "08006";
  client = {
    rpc: (
      name: string,
      args: { p_state: { name: string; version: number } },
    ) => ({
      abortSignal: async () => {
        if (name !== "commit_room_snapshot") throw new Error("Unexpected RPC");
        if (failRpc === "thrown")
          throw { code: rpcCode, message: "RPC unavailable" };
        if (failRpc === "returned")
          return {
            data: null,
            error: { code: rpcCode, message: "RPC unavailable" },
          };
        snapshots.push(structuredClone(args.p_state));
        return { data: "applied", status: 200, error: null };
      },
    }),
  } as unknown as SupabaseClient;
});

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
  redisGlobal.redisClient = null;
});

async function enqueue(id = "room-one", name = "First snapshot") {
  const room = roomWithParticipants(1);
  room.id = id;
  room.name = name;
  await actor.setRedisRoom(id, room);
  sync.markRoomForSync(id);
  return room;
}

describe("database sync queue failure recovery", () => {
  it("waits for the database, serializes competing CAS and keeps rejected playback out of memory", async () => {
    redisGlobal.redisClient = null;
    const room = roomWithParticipants(1);
    const blocker = Promise.withResolvers<void>();
    const writer = vi.fn(async (value: typeof room) => {
      await blocker.promise;
      return (await sync.forcePersistRoom(value, client)) === "applied";
    });
    actor.configureLocalRoomWriter(writer);
    let acknowledged = false;
    const first = actor
      .setRedisRoomCAS(room.id, room, 0, true)
      .then((ok) => (acknowledged = ok));
    const other = actor.setRedisRoomCAS(
      room.id,
      { ...room, name: "loser" },
      0,
      true,
    );
    await Promise.resolve();
    expect(acknowledged).toBe(false);
    expect(writer).toHaveBeenCalledOnce();
    blocker.resolve();
    expect(await Promise.all([first, other])).toEqual([true, false]);
    const { durableRoomRepository } = await import("../lib/room-repository");
    const seek = () =>
      durableRoomRepository.mutatePlayback(
        room.id,
        {
          type: "seek",
          payload: {
            position: 4,
            roomGeneration: "legacy",
            mediaRun: 0,
            nonce: "seek",
          },
        },
        { id: "p0" },
      );
    failRpc = "returned";
    await expect(seek()).rejects.toMatchObject({ code: "08006" });
    expect((await actor.getRedisRoom(room.id)).version).toBe(room.version);
    failRpc = null;
    await expect(seek()).resolves.toMatchObject({ status: "applied" });
    expect(snapshots).toMatchObject([
      { version: room.version },
      { version: room.version + 1, playback: { basePosition: 4 } },
    ]);
    writer.mockResolvedValueOnce(false);
    const current = await actor.getRedisRoom(room.id);
    await expect(
      actor.setRedisRoomCAS(
        room.id,
        { ...current, version: current.version + 1 },
        current.version,
        true,
      ),
    ).rejects.toThrow(/authority/);
    expect(await actor.getRedisRoom(room.id)).toBeNull();
  });

  it("retains a mark when the database proxy returns no write receipt", async () => {
    await enqueue();
    const database = createClient("http://127.0.0.1", "fixture", {
      auth: { persistSession: false },
      global: { fetch: async () => new Response(null, { status: 204 }) },
    });
    await sync.flushDbSyncQueue(database);
    expect(redis.pending.has("room-one")).toBe(true);
    await sync.flushDbSyncQueue(client);
    expect(snapshots).toHaveLength(1);
  });
  it("keeps an unsaved local room alive after 500 other rooms evict it", async () => {
    redisGlobal.redisClient = null;
    const room = roomWithParticipants(1);
    expect(await actor.setRedisRoomCAS(room.id, room, 0, true)).toBe(true);
    for (let i = 0; i < 500; i++)
      await actor.setRedisRoom("other-" + i, { ...room, id: "other-" + i });
    expect((await actor.getRedisRoom(room.id))?.version).toBe(room.version);
    await sync.flushDbSyncQueue(client);
    expect(snapshots).toMatchObject([{ name: room.name }]);
  });

  it("drains in-flight writes before the final snapshot and disallows a late commit", async () => {
    redisGlobal.redisClient = null;
    const { guardMutation, stopRoomMutations } =
      await import("../lib/room-shutdown");
    const room = await enqueue();
    const release = Promise.withResolvers<void>();
    const edit = guardMutation(async () => {
      await release.promise;
      await actor.setRedisRoom(room.id, { ...room, name: "Last" });
      sync.markRoomForSync(room.id);
    });
    const pending = edit();
    const stopping = stopRoomMutations().then(() =>
      sync.flushDbSyncQueue(client),
    );
    await expect(edit()).rejects.toThrow(/shutting down/);
    expect(snapshots).toEqual([]);
    release.resolve();
    await Promise.all([pending, stopping]);
    expect(snapshots).toMatchObject([{ name: "Last" }]);
    await expect(
      actor.setRedisRoomCAS(
        room.id,
        { ...room, version: room.version + 1 },
        room.version,
        true,
      ),
    ).rejects.toThrow(/shutting down/);
  });

  it("does not let 50 contested locks block another healthy room", async () => {
    for (let i = 0; i < 50; i++) {
      await enqueue("busy-" + i);
      redis.locks.set("db_sync_lock:busy-" + i, "other");
    }
    sync.startDbSyncWorker(client);
    await vi.advanceTimersByTimeAsync(1);
    await enqueue("healthy", "Next room");
    await vi.advanceTimersByTimeAsync(20_000);
    expect(snapshots).toMatchObject([{ name: "Next room" }]);
  });
  it("aborts a stalled write before its lease expires so other rooms and retries proceed", async () => {
    await enqueue();
    const attempts: string[] = [];
    let aborted = false;
    const database = createClient("http://127.0.0.1", "fixture", {
      auth: { persistSession: false },
      global: {
        fetch: async (_, init) => {
          attempts.push(JSON.parse(String(init?.body)).p_state.name);
          if (attempts.length > 1) return Response.json("applied");
          return new Promise<Response>((_, reject) => {
            init?.signal?.addEventListener("abort", () => {
              aborted = true;
              reject(init.signal?.reason);
            });
          });
        },
      },
    });
    sync.startDbSyncWorker(database);
    await vi.advanceTimersByTimeAsync(10_000);
    await enqueue("room-two", "Second snapshot");
    await vi.advanceTimersByTimeAsync(9_000);
    expect(attempts).toEqual(["First snapshot"]);
    expect(aborted).toBe(true);
    expect(redis.locks.size).toBe(0);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(attempts).toEqual(["First snapshot", "Second snapshot"]);
    await vi.advanceTimersByTimeAsync(70_000);
    expect(attempts).toEqual([
      "First snapshot",
      "Second snapshot",
      "First snapshot",
    ]);
    expect(redis.pending.size).toBe(0);
  });

  it("flushes work claimed by an in-flight local worker if that write fails", async () => {
    redisGlobal.redisClient = null;
    await enqueue();
    const release = Promise.withResolvers<{ error: { code: string } }>();
    const blockedClient = {
      rpc: () => ({ abortSignal: () => release.promise }),
    } as unknown as SupabaseClient;
    const timer = sync.startDbSyncWorker(blockedClient);
    await vi.advanceTimersByTimeAsync(10_000);
    if (timer) clearInterval(timer);
    const flushing = sync.flushDbSyncQueue(client);
    release.resolve({ error: { code: "08006" } });
    await flushing;
    expect(snapshots).toMatchObject([{ name: "First snapshot" }]);
  });

  it("does not release another worker's replacement lock after a slow RPC", async () => {
    await enqueue();
    const lock = "db_sync_lock:room-one";
    const release = Promise.withResolvers<{ error: null }>();
    const blockedClient = {
      rpc: () => ({ abortSignal: () => release.promise }),
    } as unknown as SupabaseClient;
    sync.startDbSyncWorker(blockedClient);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(redis.locks.has(lock)).toBe(true);
    redis.locks.set(lock, "other-worker");
    release.resolve({ error: null });
    await vi.advanceTimersByTimeAsync(0);
    expect(redis.locks.get(lock)).toBe("other-worker");
  });

  it("retains a worker task after a failed room read and persists it after recovery", async () => {
    await enqueue();
    redis.failedReads.add("room_state:room-one");
    sync.startDbSyncWorker(client);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(redis.pending.has("room-one")).toBe(true);
    expect(snapshots).toEqual([]);

    redis.failedReads.clear();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(snapshots).toMatchObject([{ name: "First snapshot" }]);
    expect(redis.pending.size).toBe(0);
  });

  it("persists the next room when a full batch of cache reads keeps failing", async () => {
    for (let index = 0; index < 50; index++) {
      const room = await enqueue(`failed-${index}`);
      redis.failedReads.add(`room_state:${room.id}`);
    }
    sync.startDbSyncWorker(client);
    await vi.advanceTimersByTimeAsync(1);
    await enqueue("healthy", "Healthy snapshot");
    await vi.advanceTimersByTimeAsync(20_000);
    expect(snapshots).toMatchObject([{ name: "Healthy snapshot" }]);
    expect(redis.pending.size).toBe(50);

    redis.failedReads.clear();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(snapshots).toHaveLength(51);
    expect(redis.pending.size).toBe(0);
  });

  it.each(["returned", "thrown"] as const)(
    "keeps failed %s RPC flushes queued for a later successful flush",
    async (failure) => {
      await enqueue();
      failRpc = failure;
      await sync.flushDbSyncQueue(client);
      expect(redis.pending.has("room-one")).toBe(true);
      expect(snapshots).toEqual([]);

      failRpc = null;
      await sync.flushDbSyncQueue(client);
      expect(snapshots).toMatchObject([{ name: "First snapshot" }]);
      expect(redis.pending.size).toBe(0);
    },
  );

  it("continues flushing other rooms when one room read fails", async () => {
    await enqueue("unavailable");
    await enqueue("healthy", "Healthy snapshot");
    redis.failedReads.add("room_state:unavailable");
    await expect(sync.flushDbSyncQueue(client)).resolves.toBeUndefined();
    expect([...redis.pending.keys()]).toEqual(["unavailable"]);
    expect(snapshots).toMatchObject([{ name: "Healthy snapshot" }]);
  });

  it("acknowledges a confirmed missing room without preventing healthy rooms from syncing", async () => {
    sync.markRoomForSync("missing");
    await enqueue("healthy", "Healthy snapshot");
    await sync.flushDbSyncQueue(client);
    expect(redis.pending.size).toBe(0);
    expect(snapshots).toMatchObject([{ name: "Healthy snapshot" }]);
  });

  it("drops a confirmed missing worker room while persisting healthy rooms", async () => {
    sync.markRoomForSync("missing");
    await enqueue("healthy", "Healthy snapshot");
    sync.startDbSyncWorker(client);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(redis.pending.size).toBe(0);
    expect(snapshots).toMatchObject([{ name: "Healthy snapshot" }]);
  });

  it("retries pending work after Redis queue enumeration recovers", async () => {
    await enqueue();
    vi.spyOn(redis, "zrangebyscore").mockRejectedValueOnce(
      new Error("Redis unavailable"),
    );
    sync.startDbSyncWorker(client);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(redis.pending.has("room-one")).toBe(true);
    expect(snapshots).toEqual([]);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(redis.pending.size).toBe(0);
    expect(snapshots).toMatchObject([{ name: "First snapshot" }]);
  });

  it("leaves a persisted room retryable when Redis acknowledgement fails", async () => {
    await enqueue();
    vi.spyOn(redis, "eval").mockRejectedValueOnce(
      new Error("Redis unavailable"),
    );
    await sync.flushDbSyncQueue(client);
    expect(redis.pending.has("room-one")).toBe(true);
    expect(snapshots).toMatchObject([{ name: "First snapshot" }]);
    await sync.flushDbSyncQueue(client);
    expect(redis.pending.size).toBe(0);
    expect(snapshots).toHaveLength(2);
  });

  it("dequeues a successful local flush so repeated flushes do not duplicate RPC writes", async () => {
    redisGlobal.redisClient = null;
    await enqueue();
    await sync.flushDbSyncQueue(client);
    await sync.flushDbSyncQueue(client);
    sync.startDbSyncWorker(client);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(snapshots).toMatchObject([{ name: "First snapshot" }]);
  });

  it("backs off worker RPC failures and retries the latest room snapshot after recovery", async () => {
    const room = await enqueue();
    failRpc = "returned";
    sync.startDbSyncWorker(client);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(redis.pending.get(room.id)).toBe(1_070_000);
    expect(redis.locks.size).toBe(0);
    room.name = "Recovered snapshot";
    room.version += 1;
    await actor.setRedisRoom(room.id, room);
    failRpc = null;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(snapshots).toEqual([]);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(snapshots).toMatchObject([
      { name: "Recovered snapshot", version: 2 },
    ]);
    expect(redis.pending.size).toBe(0);
    expect(redis.locks.size).toBe(0);
  });

  it("retains locally queued state through worker RPC failure", async () => {
    redisGlobal.redisClient = null;
    await enqueue();
    failRpc = "thrown";
    sync.startDbSyncWorker(client);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(snapshots).toEqual([]);
    failRpc = null;
    await vi.advanceTimersByTimeAsync(20_000);
    expect(snapshots).toMatchObject([{ name: "First snapshot" }]);
  });

  it("retains a local dirty mark arriving while a flush persists an older snapshot", async () => {
    redisGlobal.redisClient = null;
    const room = await enqueue();
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const blockedClient = {
      rpc: (name: string, args: unknown) => ({
        abortSignal: async (signal: AbortSignal) => {
          started.resolve();
          await release.promise;
          return client.rpc(name, args as any).abortSignal(signal);
        },
      }),
    } as unknown as SupabaseClient;
    const firstFlush = sync.flushDbSyncQueue(blockedClient);
    await started.promise;
    room.name = "Newer snapshot";
    room.version += 1;
    await actor.setRedisRoom(room.id, room);
    sync.markRoomForSync(room.id);
    release.resolve();
    await firstFlush;
    await sync.flushDbSyncQueue(client);
    await sync.flushDbSyncQueue(client);
    expect(snapshots).toMatchObject([
      { name: "First snapshot", version: 1 },
      { name: "Newer snapshot", version: 2 },
    ]);
  });

  it.each(["flush", "worker"] as const)(
    "preserves a Redis dirty mark arriving during an in-flight %s write",
    async (mode) => {
      const room = await enqueue();
      const started = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const blockedClient = {
        rpc: (name: string, args: unknown) => ({
          abortSignal: async (signal: AbortSignal) => {
            started.resolve();
            await release.promise;
            return client.rpc(name, args as any).abortSignal(signal);
          },
        }),
      } as unknown as SupabaseClient;
      let firstFlush: Promise<void> | undefined;
      if (mode === "worker") {
        sync.startDbSyncWorker(blockedClient);
        await vi.advanceTimersByTimeAsync(10_000);
      } else firstFlush = sync.flushDbSyncQueue(blockedClient);
      await started.promise;
      const oldScore = redis.pending.get(room.id)!;
      room.name = "Newer snapshot";
      room.version += 1;
      await actor.setRedisRoom(room.id, room);
      sync.markRoomForSync(room.id);
      expect(redis.pending.get(room.id)).toBeGreaterThan(oldScore);
      release.resolve();
      await firstFlush;
      await vi.advanceTimersByTimeAsync(0);
      expect(redis.pending.has(room.id)).toBe(true);
      await sync.flushDbSyncQueue(client);
      expect(snapshots).toMatchObject([
        { name: "First snapshot", version: 1 },
        { name: "Newer snapshot", version: 2 },
      ]);
      expect(redis.pending.size).toBe(0);
    },
  );

  it("does not overwrite a newer Redis dirty mark with an older worker write's backoff", async () => {
    const room = await enqueue();
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const blockedClient = {
      rpc: () => ({
        abortSignal: async () => {
          started.resolve();
          await release.promise;
          return {
            data: null,
            error: { code: "08006", message: "RPC unavailable" },
          };
        },
      }),
    } as unknown as SupabaseClient;
    sync.startDbSyncWorker(blockedClient);
    await vi.advanceTimersByTimeAsync(10_000);
    await started.promise;
    room.name = "Newer snapshot";
    await actor.setRedisRoom(room.id, room);
    sync.markRoomForSync(room.id);
    const newScore = redis.pending.get(room.id);
    release.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(redis.pending.get(room.id)).toBe(newScore);
    await sync.flushDbSyncQueue(client);
    expect(snapshots).toMatchObject([{ name: "Newer snapshot" }]);
  });

  it("keeps a task when another worker holds its lock and persists after release", async () => {
    await enqueue();
    redis.locks.set("db_sync_lock:room-one", "other-worker");
    sync.startDbSyncWorker(client);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(redis.pending.has("room-one")).toBe(true);
    expect(snapshots).toEqual([]);
    expect(redis.locks.has("db_sync_lock:room-one")).toBe(true);
    redis.locks.clear();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(snapshots).toMatchObject([{ name: "First snapshot" }]);
    expect(redis.pending.size).toBe(0);
  });

  it.each(["returned", "thrown"] as const)(
    "retains an invalid-UUID %s RPC task until corrected and releases its lock",
    async (failure) => {
      await enqueue();
      failRpc = failure;
      rpcCode = "22P02";
      sync.startDbSyncWorker(client);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(redis.pending.size).toBe(1);
      expect(redis.locks.size).toBe(0);
      failRpc = null;
      await vi.advanceTimersByTimeAsync(80_000);
      expect(snapshots).toMatchObject([{ name: "First snapshot" }]);
      expect(redis.pending.size).toBe(0);
    },
  );

  it("limits a worker tick to fifty rooms and drains the remaining room next tick", async () => {
    for (let i = 0; i < 51; i++) await enqueue(`room-${i}`, `Room ${i}`);
    sync.startDbSyncWorker(client);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(snapshots).toHaveLength(50);
    expect([...redis.pending.keys()]).toEqual(["room-50"]);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(snapshots).toHaveLength(51);
    expect(snapshots[50]).toMatchObject({ name: "Room 50" });
    expect(redis.pending.size).toBe(0);
  });
});
