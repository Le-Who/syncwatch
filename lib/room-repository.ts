import type { Participant, RoomState } from "./types";
import {
  applyPlayback,
  playbackReceipt,
  type PlaybackCommand,
  type PlaybackMutationResult,
} from "./room-playback";
import {
  expireRedisRoom,
  getRedisRoom,
  mutateLocalPlayback,
  setRedisRoomCAS,
} from "./redis-actor";
import { executeFastMutation } from "./redis-lua";
import { getRedisClient } from "./redis-rate-limit";

export type RoomMutationDecision<T> =
  | { status: "commit"; next: RoomState; value: T }
  | { status: "return"; value: T };

export type RoomMutationResult<T> =
  | { status: "committed"; room: RoomState; value: T }
  | { status: "returned"; value: T }
  | { status: "contended" };

export interface RoomRepository {
  get(roomId: string): Promise<RoomState | null>;
  compareAndSet(
    roomId: string,
    expectedVersion: number,
    next: RoomState,
  ): Promise<boolean>;
  mutateRoom<T>(
    roomId: string,
    operation: (
      room: RoomState | null,
    ) => RoomMutationDecision<T> | Promise<RoomMutationDecision<T>>,
  ): Promise<RoomMutationResult<T>>;
  mutatePlayback(
    roomId: string,
    command: PlaybackCommand,
    actor: Pick<Participant, "id">,
  ): Promise<PlaybackMutationResult>;
  expire(roomId: string, ttlSeconds: number): Promise<void>;
}

type Clock = () => number;

const MAX_CAS_ATTEMPTS = 64;

function waitForRetry(attempt: number) {
  const delayMs = Math.min(1 + Math.floor(attempt / 4), 20);
  return new Promise((resolve) => setTimeout(resolve, delayMs));
}

abstract class SerializedRoomRepository implements RoomRepository {
  private readonly roomOperations = new Map<string, Promise<unknown>>();

  constructor(protected readonly now: Clock = Date.now) {}

  abstract get(roomId: string): Promise<RoomState | null>;
  abstract compareAndSet(
    roomId: string,
    expectedVersion: number,
    next: RoomState,
  ): Promise<boolean>;
  abstract expire(roomId: string, ttlSeconds: number): Promise<void>;

  protected serialize<T>(roomId: string, operation: () => Promise<T>) {
    const prior = this.roomOperations.get(roomId) ?? Promise.resolve();
    const current = prior.then(operation, operation);
    let tail: Promise<void>;
    const cleanup = () => {
      if (this.roomOperations.get(roomId) === tail) {
        this.roomOperations.delete(roomId);
      }
    };
    tail = current.then(cleanup, cleanup);
    this.roomOperations.set(roomId, tail);
    return current;
  }

  async mutateRoom<T>(
    roomId: string,
    operation: (
      room: RoomState | null,
    ) => RoomMutationDecision<T> | Promise<RoomMutationDecision<T>>,
  ): Promise<RoomMutationResult<T>> {
    return this.serialize(roomId, async () => {
      for (let attempt = 0; attempt < MAX_CAS_ATTEMPTS; attempt++) {
        const room = await this.get(roomId);
        const expectedVersion = room?.version ?? 0;
        const decision = await operation(room);
        if (decision.status === "return") {
          return { status: "returned", value: decision.value };
        }
        if (await this.compareAndSet(roomId, expectedVersion, decision.next)) {
          return {
            status: "committed",
            room: decision.next,
            value: decision.value,
          };
        }
        await waitForRetry(attempt);
      }
      return { status: "contended" };
    });
  }

  async mutatePlayback(
    roomId: string,
    command: PlaybackCommand,
    actor: Pick<Participant, "id">,
  ): Promise<PlaybackMutationResult> {
    const result = await this.mutateRoom<PlaybackMutationResult>(
      roomId,
      (room) => {
        const value = applyPlayback(room, command, actor.id, this.now());
        return room && value.status === "applied"
          ? { status: "commit", next: room, value }
          : { status: "return", value };
      },
    );
    return result.status === "contended"
      ? { status: "rejected", code: "CONTENTION" }
      : result.value;
  }
}

export class InMemoryRoomRepository extends SerializedRoomRepository {
  private readonly rooms = new Map<string, RoomState>();
  private readonly expiryTimers = new Map<
    string,
    ReturnType<typeof setTimeout>
  >();

  constructor(initialRooms: RoomState[] = [], now: Clock = Date.now) {
    super(now);
    for (const room of initialRooms)
      this.rooms.set(room.id, structuredClone(room));
  }

  async get(roomId: string) {
    const room = this.rooms.get(roomId);
    return room ? structuredClone(room) : null;
  }

  async compareAndSet(
    roomId: string,
    expectedVersion: number,
    next: RoomState,
  ) {
    const existing = this.rooms.get(roomId);
    if (
      existing &&
      (existing.version !== expectedVersion ||
        (existing.generation || "legacy") !== (next.generation || "legacy"))
    )
      return false;
    if (!existing && expectedVersion !== 0) return false;
    this.rooms.set(roomId, structuredClone(next));
    clearTimeout(this.expiryTimers.get(roomId));
    this.expiryTimers.delete(roomId);
    return true;
  }

  async expire(roomId: string, ttlSeconds: number) {
    if (!this.rooms.has(roomId)) return;
    const existingTimer = this.expiryTimers.get(roomId);
    if (existingTimer) clearTimeout(existingTimer);
    const remove = () => {
      this.rooms.delete(roomId);
      this.expiryTimers.delete(roomId);
    };
    if (ttlSeconds <= 0) return remove();
    const timer = setTimeout(remove, ttlSeconds * 1_000);
    timer.unref?.();
    this.expiryTimers.set(roomId, timer);
  }
}

export class RedisRoomRepository extends SerializedRoomRepository {
  constructor(
    now: Clock = Date.now,
    private readonly durable = false,
  ) {
    super(now);
  }
  async get(roomId: string) {
    return (await getRedisRoom(roomId)) as RoomState | null;
  }

  async compareAndSet(
    roomId: string,
    expectedVersion: number,
    next: RoomState,
  ) {
    return setRedisRoomCAS(roomId, next, expectedVersion, this.durable);
  }

  async mutatePlayback(
    roomId: string,
    command: PlaybackCommand,
    actor: Pick<Participant, "id">,
  ): Promise<PlaybackMutationResult> {
    if (!getRedisClient()) {
      if (this.durable) return super.mutatePlayback(roomId, command, actor);
      return this.serialize(roomId, async () =>
        mutateLocalPlayback(roomId, command, actor.id, this.now()),
      );
    }

    const result = await executeFastMutation(
      roomId,
      command.type,
      command.payload,
      actor.id,
      "compact",
      this.durable,
    );
    if (!result.success) {
      if (result.missingParticipant)
        return { status: "rejected", code: "NOT_PARTICIPANT" };
      const code = result.error;
      if (code === "DUPLICATE" || code === "NO_CHANGE")
        return { status: "ignored", code };
      switch (code) {
        case "ROOM_NOT_FOUND":
          return { status: "rejected", code: "NOT_JOINED" };
        case "STALE_MEDIA":
          return { status: "rejected", code };
        case "UNAUTHORIZED":
          return { status: "rejected", code: "NOT_PERMITTED" };
        case "VERSION_CONFLICT":
          return { status: "rejected", code: "CONTENTION" };
        default:
          return { status: "rejected", code: "INVALID_COMMAND" };
      }
    }
    return playbackReceipt(result.state);
  }

  async expire(roomId: string, ttlSeconds: number) {
    await expireRedisRoom(roomId, ttlSeconds);
  }
}

export const roomRepository: RoomRepository = new RedisRoomRepository();
export const durableRoomRepository: RoomRepository = new RedisRoomRepository(
  Date.now,
  true,
);
