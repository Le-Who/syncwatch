import { randomUUID } from "node:crypto";
import { Redis } from "ioredis";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  expireRedisRoom,
  getRedisRoom,
  setRedisRoom,
  setRedisRoomCAS,
} from "../../lib/redis-actor";
import { executeFastMutation } from "../../lib/redis-lua";
import { roomWithParticipants } from "../helpers/room-fixtures";

const redisUrl = process.env.SYNCWATCH_TEST_REDIS_URL;
const playbackContext = { roomGeneration: "legacy", mediaRun: 0 };

describe.skipIf(redisUrl === undefined)(
  "production Redis Lua on disposable Redis",
  () => {
    let redis: Redis;

    beforeAll(async () => {
      if (!redisUrl?.trim())
        throw new Error(
          "Set SYNCWATCH_TEST_REDIS_URL to a disposable Redis database.",
        );
      const target = new URL(redisUrl);
      if (target.protocol !== "redis:" && target.protocol !== "rediss:") {
        throw new Error(
          "SYNCWATCH_TEST_REDIS_URL must be a redis:// or rediss:// URL.",
        );
      }
      redis = new Redis(redisUrl, {
        lazyConnect: true,
        maxRetriesPerRequest: 0,
        retryStrategy: () => null,
      });
      await redis.connect();
      expect(await redis.ping()).toBe("PONG");
      vi.stubGlobal("redisClient", redis);
    });

    afterAll(() => {
      redis?.disconnect();
      vi.unstubAllGlobals();
    });

    function fixture(onTestFinished: (cleanup: () => Promise<void>) => void) {
      const room = roomWithParticipants(2);
      room.id = `lua-integration-${randomUUID()}`;
      onTestFinished(async () => {
        await redis.del(`room_state:${room.id}`, `hydrate_lock:${room.id}`);
        await redis.zrem("pending_db_syncs", room.id);
      });
      return room;
    }

    it("keeps both writes out of Redis when recording the dirty mark fails", async ({
      onTestFinished,
    }) => {
      const room = fixture(onTestFinished);
      const key = "room_state:" + room.id;
      await setRedisRoom(room.id, room);
      const before = await redis.get(key);
      const run = redis.eval.bind(redis);
      const log = vi.spyOn(console, "error").mockImplementation(() => {});
      const fail = vi
        .spyOn(redis, "eval")
        .mockImplementation(async (script, count, ...args) => {
          if (args[1] === "pending_db_syncs") args[1] = key;
          return run(script, count, ...args);
        });
      try {
        expect(
          await setRedisRoomCAS(
            room.id,
            { ...room, version: room.version + 1 },
            room.version,
            true,
          ),
        ).toBe(false);
        expect(await redis.get(key)).toBe(before);
        expect(
          await executeFastMutation(
            room.id,
            "seek",
            { ...playbackContext, position: 4 },
            "p0",
            "compact",
            true,
          ),
        ).toMatchObject({ success: false, error: "LUA_ERROR" });
        expect(await redis.get(key)).toBe(before);
        expect(log.mock.calls.map(([, error]) => String(error))).toEqual([
          expect.stringContaining("WRONGTYPE"),
          expect.stringContaining("WRONGTYPE"),
        ]);
      } finally {
        fail.mockRestore();
        log.mockRestore();
      }
    });

    it("preserves a large Unicode queue byte for byte without fetching it for playback authorization", async ({
      onTestFinished,
    }) => {
      const room = {
        ...fixture(onTestFinished),
        participants: roomWithParticipants(40).participants,
        storageEpoch: "9007199254740993",
      };
      room.playlist = Array.from({ length: 500 }, (_, index) => ({
        id: randomUUID(),
        url: `https://example.com/${index}`,
        provider: "file",
        title: `🎞️\n\t\n ${index}`,
        duration: 1.123456789012345,
        addedBy: "Київ",
      }));
      room.currentMediaId = room.playlist[0].id;
      room.participants.p39.nickname = "🍿".repeat(24);
      room.processedCommandNonces = Array.from(
        { length: 256 },
        () => "🍿".repeat(24) + randomUUID(),
      );
      await setRedisRoom(room.id, room);
      const before = (await redis.get(`room_state:${room.id}`))!;
      const fullRead = vi.spyOn(redis, "get");
      const ranges = vi.spyOn(redis, "getrange");
      try {
        for (const position of [10_000_000, 0, 23.5]) {
          const result = await executeFastMutation(
            room.id,
            "seek",
            { ...playbackContext, position, nonce: randomUUID() },
            "p39",
            "compact",
          );
          expect(result).toMatchObject({
            success: true,
            state: { playback: { basePosition: position } },
          });
        }
        expect(fullRead).not.toHaveBeenCalled();
        expect(ranges).toHaveBeenCalled();
        for (const [, start, end] of ranges.mock.calls) {
          expect(start).toBe(0);
          expect(Number(end)).toBeLessThan(Buffer.byteLength(before) / 2);
        }
      } finally {
        fullRead.mockRestore();
        ranges.mockRestore();
      }
      const after = (await redis.get(`room_state:${room.id}`))!;
      expect(after).toContain(
        before.slice(0, before.indexOf('"id":"' + room.id + '"')),
      );
      const stored = JSON.parse(after);
      expect(stored.playlist).toEqual(room.playlist);
      expect(stored.participants).toEqual(room.participants);
      expect(stored.storageEpoch).toBe(room.storageEpoch);
      expect(stored.processedCommandNonces).toHaveLength(256);
      expect(stored.processedCommandNonces[0]).toBe(
        room.processedCommandNonces[3],
      );
      expect(stored.version).toBe(room.version + 3);
      expect((await getRedisRoom(room.id)).playback.basePosition).toBe(23.5);
      expect(await setRedisRoomCAS(room.id, room, room.version)).toBe(false);
    });

    it("accepts the first full edit at the version inferred by a legacy read", async ({
      onTestFinished,
    }) => {
      const room = fixture(onTestFinished);
      const key = `room_state:${room.id}`;
      await redis.set(
        key,
        JSON.stringify({ ...room, version: undefined, generation: undefined }),
      );
      const previous = await getRedisRoom(room.id);
      expect(previous.version).toBe(1);
      const edited = {
        ...previous,
        name: "New name",
        version: previous.version + 1,
      };
      expect(await setRedisRoomCAS(room.id, edited, previous.version)).toBe(
        true,
      );
      expect(await setRedisRoomCAS(room.id, edited, previous.version)).toBe(
        false,
      );
      expect(await getRedisRoom(room.id)).toMatchObject({
        name: edited.name,
        version: 2,
      });
    });

    it.for(["compact", "spaced", "indented"])(
      "preserves metadata in a %s legacy string on the first seek",
      async (format, { onTestFinished }) => {
        const room = fixture(onTestFinished);
        room.playlist = [
          {
            id: randomUUID(),
            url: "https://example.com/video",
            title: "past",
            provider: "file",
            duration: 1.123456789012345,
            addedBy: "K",
          },
        ];
        const raw = JSON.stringify(
          room,
          null,
          format === "indented" ? "\n\t\r\n" : undefined,
        );
        const key = `room_state:${room.id}`;
        await redis.set(
          key,
          format === "spaced" ? raw.replace(',"name"', ',\n\t\n"name"') : raw,
          "EX",
          60,
        );
        expect(
          await executeFastMutation(
            room.id,
            "seek",
            { ...playbackContext, position: 24 },
            "p0",
            "compact",
          ),
        ).toMatchObject({ success: true });
        expect(JSON.parse((await redis.get(key))!)).toMatchObject({
          playlist: room.playlist,
          participants: room.participants,
          chat: [],
          playback: { basePosition: 24 },
        });
      },
    );

    it("normalizes an incomplete timeline before applying the first playback edit", async ({
      onTestFinished,
    }) => {
      const room = fixture(onTestFinished);
      const key = `room_state:${room.id}`;
      await redis.set(
        key,
        JSON.stringify({
          ...room,
          version: undefined,
          sequence: undefined,
          generation: "",
          mediaRun: null,
          playback: { status: "buffering" },
        }),
      );
      expect(
        await executeFastMutation(
          room.id,
          "seek",
          { ...playbackContext, position: 2 },
          "p0",
        ),
      ).toMatchObject({
        success: true,
        state: {
          version: 2,
          sequence: 2,
          generation: "legacy",
          mediaRun: 0,
          playback: { status: "paused", rate: 1, basePosition: 2 },
        },
      });
    });

    it("retries a legacy upgrade when another writer changes an unrelated field", async ({
      onTestFinished,
    }) => {
      const room = fixture(onTestFinished);
      const key = `room_state:${room.id}`;
      await redis.set(key, JSON.stringify(room));
      const updated = {
        ...room,
        name: "Concurrent rename",
        version: room.version + 1,
        sequence: room.sequence + 1,
      };
      const apply = redis.eval.bind(redis);
      const spy = vi
        .spyOn(redis, "eval")
        .mockImplementationOnce(async (script, count, ...args) => {
          await redis.set(key, JSON.stringify(updated));
          return apply(script, count, ...args);
        });
      try {
        expect(
          await executeFastMutation(
            room.id,
            "seek",
            { ...playbackContext, position: 2 },
            "p0",
          ),
        ).toMatchObject({ success: true });
        expect(spy).toHaveBeenCalledTimes(2);
        expect(await getRedisRoom(room.id)).toMatchObject({
          name: updated.name,
          version: updated.version + 1,
          sequence: updated.sequence + 1,
          playback: { basePosition: 2 },
        });
      } finally {
        spy.mockRestore();
      }
    });

    it("rejects playback if the participant leaves while the command is in flight", async ({
      onTestFinished,
    }) => {
      const room = fixture(onTestFinished);
      const key = `room_state:${room.id}`;
      await setRedisRoom(room.id, room);
      const apply = redis.eval.bind(redis);
      const spy = vi
        .spyOn(redis, "eval")
        .mockImplementationOnce(async (script, count, ...args) => {
          delete room.participants.p1;
          await setRedisRoom(room.id, room);
          return apply(script, count, ...args);
        });
      try {
        expect(
          await executeFastMutation(
            room.id,
            "seek",
            { ...playbackContext, position: 2 },
            "p1",
            "compact",
            true,
          ),
        ).toMatchObject({ success: false, missingParticipant: true });
        expect(await redis.zscore("pending_db_syncs", room.id)).toBeNull();
        expect(await redis.ttl(key)).toBeGreaterThan(0);
        expect(await getRedisRoom(room.id)).toMatchObject({
          sequence: room.sequence,
          playback: { basePosition: 0 },
        });
      } finally {
        spy.mockRestore();
      }
    });

    it("advances pending work even if a different gateway lacks database credentials", async ({
      onTestFinished,
    }) => {
      const room = fixture(onTestFinished);
      const score = async () =>
        Number(await redis.zscore("pending_db_syncs", room.id));
      expect(await setRedisRoomCAS(room.id, room, 0, true)).toBe(true);
      const initial = await score();
      expect(
        await setRedisRoomCAS(
          room.id,
          { ...room, version: room.version + 1 },
          room.version,
        ),
      ).toBe(true);
      const afterEdit = await score();
      expect(afterEdit).toBeGreaterThan(initial);
      expect(
        await executeFastMutation(
          room.id,
          "seek",
          { ...playbackContext, position: 17 },
          "p0",
          "compact",
        ),
      ).toMatchObject({ success: true });
      expect(await score()).toBeGreaterThan(afterEdit);
      expect(await redis.ttl(`room_state:${room.id}`)).toBe(-1);
    });

    it("reads legacy strings, mutates them and accepts their next full edit", async ({
      onTestFinished,
    }) => {
      const room = fixture(onTestFinished);
      const key = `room_state:${room.id}`;
      await redis.set(key, JSON.stringify(room), "EX", 60);
      const seek = (position: number) =>
        executeFastMutation(
          room.id,
          "seek",
          { ...playbackContext, position, nonce: randomUUID() },
          "p0",
          "compact",
        );
      expect((await seek(5)).success).toBe(true);
      const updated = await getRedisRoom(room.id);
      expect(updated.playback.basePosition).toBe(5);
      updated.name = "New name";
      const previous = updated.version;
      updated.version++;
      expect(await setRedisRoomCAS(room.id, updated, previous)).toBe(true);
      expect((await seek(10)).success).toBe(true);
      expect(JSON.parse((await redis.get(key))!)).toMatchObject({
        name: "New name",
        playback: { basePosition: 10 },
      });
      expect(await redis.ttl(key)).toBeGreaterThan(86_000);
    });

    it("fences creation and pins only committed changes until persistence", async ({
      onTestFinished,
    }) => {
      const room = fixture(onTestFinished);
      const key = `room_state:${room.id}`;
      const score = () => redis.zscore("pending_db_syncs", room.id);
      await redis.set(`hydrate_lock:${room.id}`, "current", "EX", 60);
      expect(await setRedisRoomCAS(room.id, room, 0, true, "expired")).toBe(
        false,
      );
      expect(await score()).toBeNull();
      expect(await redis.exists(key)).toBe(0);
      expect(await setRedisRoomCAS(room.id, room, 0, true, "current")).toBe(
        true,
      );
      expect(await redis.ttl(key)).toBe(-1);
      const initial = await score();
      expect(initial).not.toBeNull();
      expect(await setRedisRoomCAS(room.id, room, 0, true)).toBe(false);
      expect(await score()).toBe(initial);
      const nonce = randomUUID();
      const seek = () =>
        executeFastMutation(
          room.id,
          "seek",
          { ...playbackContext, position: 42, nonce },
          "p0",
          "compact",
          true,
        );
      expect((await seek()).success).toBe(true);
      const after = await score();
      expect(Number(after)).toBeGreaterThan(Number(initial));
      expect(await seek()).toMatchObject({
        success: false,
        error: "DUPLICATE",
      });
      expect(await score()).toBe(after);
      await expireRedisRoom(room.id, 1);
      expect(await redis.ttl(key)).toBe(-1);
      await redis.zrem("pending_db_syncs", room.id);
      await expireRedisRoom(room.id, 300);
      expect(await redis.ttl(key)).toBeGreaterThan(0);
    });

    it("expires playback deduplication after 256 later commands even when the anchor stays put", async ({
      onTestFinished,
    }) => {
      const room = fixture(onTestFinished);
      const nonce = randomUUID();
      room.playback.lastActionNonce = nonce;
      room.processedCommandNonces = Array.from({ length: 256 }, () =>
        randomUUID(),
      );
      await setRedisRoom(room.id, room);
      const retry = () =>
        executeFastMutation(
          room.id,
          "seek",
          { ...playbackContext, nonce, position: 8 },
          "p0",
        );
      await expect(retry()).resolves.toMatchObject({ success: true });
      await expect(retry()).resolves.toMatchObject({
        success: false,
        error: "DUPLICATE",
      });
      const stored = await getRedisRoom(room.id);
      expect(stored.processedCommandNonces).toHaveLength(256);
      expect(stored.playback.basePosition).toBe(8);
      expect(stored.sequence).toBe(room.sequence + 1);
    });

    it("applies CAS once and preserves the winner against an outdated version", async ({
      onTestFinished,
    }) => {
      const room = fixture(onTestFinished);
      await expect(
        setRedisRoomCAS(room.id, { ...room, generation: undefined }, 0),
      ).resolves.toBe(true);
      const retired = {
        ...room,
        generation: "retired",
        version: room.version + 1,
      };
      await expect(
        setRedisRoomCAS(room.id, retired, room.version),
      ).resolves.toBe(false);
      const winner = {
        ...room,
        version: room.version + 1,
        name: "Accepted CAS",
      };
      const stale = { ...winner, name: "Stale CAS" };

      await expect(
        setRedisRoomCAS(room.id, winner, room.version),
      ).resolves.toBe(true);
      await expect(setRedisRoomCAS(room.id, stale, room.version)).resolves.toBe(
        false,
      );
      expect(await getRedisRoom(room.id)).toMatchObject({
        name: winner.name,
        version: winner.version,
      });
    });

    it("detects a leader change in Lua and rechecks the viewer's permission", async ({
      onTestFinished,
    }) => {
      const room = fixture(onTestFinished);
      await setRedisRoom(room.id, room);
      const competingRoom = {
        ...room,
        leaderId: "p0",
        version: room.version + 1,
        sequence: room.sequence + 1,
      };
      const evalOnRedis = redis.eval.bind(redis);
      let luaResult: unknown;
      const evalSpy = vi
        .spyOn(redis, "eval")
        .mockImplementationOnce(async (script, numberOfKeys, ...args) => {
          await setRedisRoom(room.id, competingRoom);
          luaResult = await evalOnRedis(script, numberOfKeys, ...args);
          return luaResult;
        });
      try {
        await expect(
          executeFastMutation(
            room.id,
            "play",
            { ...playbackContext, position: 8 },
            "p1",
          ),
        ).resolves.toEqual({ success: false, error: "UNAUTHORIZED" });
        expect(luaResult).toBe("VERSION_CONFLICT");
        expect(await getRedisRoom(room.id)).toMatchObject({
          leaderId: "p0",
          sequence: competingRoom.sequence,
          playback: { status: "paused", basePosition: 0 },
        });
      } finally {
        evalSpy.mockRestore();
      }
    });

    it("returns only the committed playback fields and never subtracts negative elapsed time", async ({
      onTestFinished,
    }) => {
      const room = fixture(onTestFinished);
      room.playback = {
        ...room.playback,
        status: "playing",
        basePosition: 5,
        baseTimestamp: Date.now() + 60_000,
      };
      room.name = "unrelated room metadata";
      await setRedisRoom(room.id, room);
      const spy = vi.spyOn(redis, "eval");
      try {
        const result = await executeFastMutation(
          room.id,
          "update_rate",
          { ...playbackContext, rate: 2, nonce: randomUUID() },
          "p0",
          "compact",
        );
        expect(result).toMatchObject({
          success: true,
          state: { playback: { basePosition: 5, rate: 2 } },
        });
        const reply = JSON.parse(await spy.mock.results[0].value);
        expect(reply).not.toHaveProperty("playlist");
        expect(reply).not.toHaveProperty("participants");
        expect(await getRedisRoom(room.id)).toMatchObject({
          name: room.name,
          participants: room.participants,
          playback: { basePosition: 5, rate: 2 },
        });
      } finally {
        spy.mockRestore();
      }
    });

    it.for(["empty", "populated"])(
      "applies playback mutations and rejects a replay with %s collections",
      async (collections, { onTestFinished }) => {
        const room = fixture(onTestFinished);
        if (collections === "populated") {
          room.playlist = ["video-a", "video-b"].map((id) => ({
            id,
            url: `https://example.com/${id}.mp4`,
            provider: "file",
            title: id,
            duration: 100,
            addedBy: "p0",
          }));
          room.currentMediaId = "video-a";
          room.nextMediaId = "video-b";
          room.shufflePlayedIds = ["video-a"];
          room.chat = [
            {
              id: "m1",
              message: "hello",
              participantId: "p0",
              nickname: "p0",
              sentAt: 1,
            },
          ];
        }
        await setRedisRoom(room.id, room);
        const play = (
          type: "play" | "seek" | "pause",
          position: number,
          nonce = randomUUID(),
        ) =>
          executeFastMutation(
            room.id,
            type,
            { ...playbackContext, position, nonce },
            "p0",
          );

        await expect(play("play", 10)).resolves.toMatchObject({
          success: true,
          state: {
            sequence: room.sequence + 1,
            playback: { status: "playing", basePosition: 10 },
            playlist: room.playlist,
            chat: room.chat,
            shufflePlayedIds: room.shufflePlayedIds,
          },
        });
        const seekNonce = randomUUID();
        await expect(play("seek", 25, seekNonce)).resolves.toMatchObject({
          success: true,
          state: {
            sequence: room.sequence + 2,
            playback: { status: "playing", basePosition: 25 },
          },
        });
        await expect(play("seek", 99, seekNonce)).resolves.toEqual({
          success: false,
          error: "DUPLICATE",
        });
        await expect(play("pause", 26)).resolves.toMatchObject({
          success: true,
          state: {
            sequence: room.sequence + 3,
            playback: { status: "paused", basePosition: 26 },
          },
        });
        expect(await getRedisRoom(room.id)).toMatchObject({
          version: room.version + 3,
          sequence: room.sequence + 3,
          playback: { status: "paused", basePosition: 26, updatedBy: "p0" },
          playlist: room.playlist,
          chat: room.chat,
          nextMediaId: room.nextMediaId,
          shufflePlayedIds: room.shufflePlayedIds,
        });
      },
    );
  },
);
