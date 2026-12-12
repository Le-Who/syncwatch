/**
 * @vitest-environment node
 */
import { spawnSync } from "node:child_process";
import { describe, expect, it, vi } from "vitest";
import { roomWithParticipants } from "./helpers/room-fixtures";
import {
  InMemoryRoomRepository,
  RedisRoomRepository,
  type RoomRepository,
} from "../lib/room-repository";

function repository(kind: "memory" | "redis"): RoomRepository {
  if (kind === "redis") {
    (globalThis as unknown as { redisClient: unknown }).redisClient = null;
    return new RedisRoomRepository();
  }
  return new InMemoryRoomRepository();
}

describe("serialized room repository operations", () => {
  it("keeps local playback detached, ordered with edits, and immune to stale writes", async () => {
    const rooms = repository("redis");
    const room = { ...roomWithParticipants(2), id: "local-playback" };
    await rooms.compareAndSet(room.id, 0, room);
    const old = (await rooms.get(room.id))!;
    const seek = (id: string, nonce = crypto.randomUUID()) =>
      rooms.mutatePlayback(
        room.id,
        {
          type: "seek",
          payload: {
            position: 9,
            mediaRun: 0,
            roomGeneration: "legacy",
            nonce,
          },
        },
        { id },
      );
    const edit = rooms.mutateRoom(room.id, (current) => {
      current!.leaderId = "p0";
      current!.version++;
      return { status: "commit", next: current!, value: null };
    });
    const blocked = seek("p1");
    expect((await edit).status).toBe("committed");
    expect(await blocked).toMatchObject({ code: "NOT_PERMITTED" });
    const nonce = crypto.randomUUID();
    const result = await seek("p0", nonce);
    if (result.status !== "applied") throw new Error(result.code);
    expect(result.room).not.toHaveProperty("playlist");
    result.playback.basePosition = 999;
    expect(await seek("p0", nonce)).toMatchObject({ code: "DUPLICATE" });
    expect(await rooms.compareAndSet(room.id, old.version, old)).toBe(false);
    expect(await rooms.get(room.id)).toMatchObject({
      version: old.version + 2,
      playback: { basePosition: 9 },
      processedCommandNonces: [nonce],
    });
  });

  it.each(["memory", "redis"] as const)(
    "keeps a successful %s rewrite past the previous expiry",
    async (kind) => {
      vi.useFakeTimers();
      try {
        const rooms = repository(kind);
        const room = roomWithParticipants(1);
        room.id = "renewed";
        expect(await rooms.compareAndSet(room.id, 0, room)).toBe(true);
        await rooms.expire(room.id, 1);
        const next = { ...room, version: room.version + 1 };
        expect(await rooms.compareAndSet(room.id, room.version, next)).toBe(
          true,
        );
        next.participants.p0.nickname = "Uncommitted";
        vi.advanceTimersByTime(1_000);
        expect(await rooms.get(room.id)).toMatchObject({
          version: room.version + 1,
          participants: { p0: { nickname: "p0" } },
        });
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("normalizes the omitted generation when committing a legacy room", async () => {
    const rooms = repository("redis");
    const room = {
      ...roomWithParticipants(1),
      id: "legacy-cas",
      generation: undefined,
    };
    expect(await rooms.compareAndSet(room.id, 0, room)).toBe(true);
    const current = (await rooms.get(room.id))!;
    expect(current.generation).toBe("legacy");
    expect(
      await rooms.compareAndSet(room.id, current.version, {
        ...current,
        version: current.version + 1,
      }),
    ).toBe(true);
  });

  it.each(["memory", "redis"] as const)(
    "rejects a delayed %s CAS after the room is restored at the same version",
    async (kind) => {
      const rooms = repository(kind);
      const room = {
        ...roomWithParticipants(1),
        id: "rehydrated",
        generation: "fresh",
      };
      expect(await rooms.compareAndSet(room.id, 0, room)).toBe(true);
      const stale = {
        ...room,
        generation: "retired",
        version: room.version + 1,
      };
      expect(await rooms.compareAndSet(room.id, room.version, stale)).toBe(
        false,
      );
      expect(await rooms.get(room.id)).toMatchObject(room);
    },
  );

  it.each(["memory", "redis"] as const)(
    "rejects the %s caller without poisoning the next same-room operation",
    async (kind) => {
      const roomRepository = repository(kind);
      const expectedError = new Error(`${kind}-operation-failed`);

      const first = roomRepository.mutateRoom("room-a", async () => {
        throw expectedError;
      });
      const second = roomRepository.mutateRoom("room-a", async () => ({
        status: "return",
        value: "second-operation-ran",
      }));

      await expect(first).rejects.toBe(expectedError);
      await expect(second).resolves.toEqual({
        status: "returned",
        value: "second-operation-ran",
      });
    },
  );

  it("does not block a different room behind a rejected operation", async () => {
    const roomRepository = new InMemoryRoomRepository();
    let releaseFirst!: () => void;
    const release = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const first = roomRepository.mutateRoom("room-a", async () => {
      markStarted();
      await release;
      throw new Error("room-a-failed");
    });
    await started;

    await expect(
      roomRepository.mutateRoom("room-b", async () => ({
        status: "return",
        value: "room-b-ran",
      })),
    ).resolves.toEqual({ status: "returned", value: "room-b-ran" });

    releaseFirst();
    await expect(first).rejects.toThrow("room-a-failed");
  });

  it.each(["InMemoryRoomRepository", "RedisRoomRepository"])(
    "does not leave an unhandled rejected serialization tail for %s",
    (repositoryName) => {
      const source = `
        const { default: repositoryModule } = await import('./lib/room-repository.ts');
        globalThis.redisClient = null;
        const repository = new repositoryModule.${repositoryName}();
        let callerCaught = false;
        await repository.mutateRoom('room-a', async () => {
          throw new Error('expected-operation-failure');
        }).catch(() => { callerCaught = true; });
        if (!callerCaught) process.exit(2);
        await new Promise((resolve) => setImmediate(resolve));
        console.log('caller-caught-without-unhandled-tail');
      `;

      const child = spawnSync(
        process.execPath,
        ["--import", "tsx", "--input-type=module", "--eval", source],
        {
          cwd: process.cwd(),
          encoding: "utf8",
          timeout: 30_000,
        },
      );

      expect(child.status, child.stderr).toBe(0);
      expect(child.stdout).toContain("caller-caught-without-unhandled-tail");
      expect(child.stderr).not.toContain("expected-operation-failure");
    },
    35_000,
  );
});
