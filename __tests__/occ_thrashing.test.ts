import { randomUUID } from "node:crypto";
import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { executeFastMutation } from "../lib/redis-lua";
import { applyAddItem } from "../lib/room-logic";
import { getRedisClient } from "../lib/redis-rate-limit";
import { setRedisRoom } from "../lib/redis-actor";
import { RedisRoomRepository } from "../lib/room-repository";
import { installRedisMock, uninstallRedisMock } from "./helpers/redis-mock";
import { roomWithParticipants } from "./helpers/room-fixtures";

describe("optimistic concurrency", () => {
  const roomId = `test-occ-${randomUUID()}`;
  const repository = new RedisRoomRepository();
  const redis = getRedisClient();

  beforeAll(() => {
    if (!redis) installRedisMock();
  });

  beforeEach(async () => {
    await setRedisRoom(roomId, { ...roomWithParticipants(2), id: roomId });
  });

  afterAll(async () => {
    if (!redis) return uninstallRedisMock();
    await redis.del(`room_state:${roomId}`);
    await redis.quit();
  });

  it("commits every one of 100 concurrent playback updates once", async () => {
    const results = await Promise.all(
      Array.from({ length: 100 }, (_, position) =>
        executeFastMutation(
          roomId,
          "seek",
          {
            position,
            mediaRun: 0,
            roomGeneration: "legacy",
            nonce: randomUUID(),
          },
          "p0",
        ),
      ),
    );
    expect(results.every((result) => result.success)).toBe(true);
    const room = await repository.get(roomId);
    expect(room?.sequence).toBe(101);
    expect(new Set(room?.processedCommandNonces).size).toBe(100);
  });

  it("preserves 10 competing playlist additions across independent writers", async () => {
    const urls = Array.from({ length: 10 }, (_, index) => `vid_${index}`);
    const results = await Promise.all(
      urls.map((url) =>
        new RedisRoomRepository().mutateRoom(roomId, (room) => {
          if (!room || !applyAddItem(room, { url }, "p0", "p0"))
            throw new Error("Unexpected rejection");
          room.version++;
          return { status: "commit", next: room, value: url };
        }),
      ),
    );
    expect(results.every((result) => result.status === "committed")).toBe(true);
    const room = await repository.get(roomId);
    expect(room?.playlist.map((item) => item.url).sort()).toEqual(urls);
    expect(room?.version).toBe(11);
  });

  it("rejects a stale slow-state compare-and-set version", async () => {
    const snapshot = (await repository.get(roomId))!;
    const next = { ...snapshot, version: 2 };
    expect(await repository.compareAndSet(roomId, 1, next)).toBe(true);
    expect(await repository.compareAndSet(roomId, 1, next)).toBe(false);
  });
});
