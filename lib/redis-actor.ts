import { getRedisClient } from "./redis-rate-limit";
import { applyPlayback, type PlaybackCommand } from "./room-playback";
import { normalizeRoomState, type RoomState } from "./types";
import { LRUCache } from "./lru-cache";
import {
  getLocalDirty,
  markLocalDirty,
  MARK_DIRTY_FUNCTION,
} from "./dirty-rooms";
import { encodeRedisRoom, READ_ROOM_PARTS } from "./redis-room-format";
import { assertAcceptingMutations, guardMutation } from "./room-shutdown";
import type { Redis } from "ioredis";

export const pubClient = getRedisClient;
let cachedSubClient: Redis | null = null;
export const subClient = () => {
  if (!cachedSubClient) {
    cachedSubClient = getRedisClient()?.duplicate() || null;
  }
  return cachedSubClient;
};

const localRooms = new LRUCache<string, RoomState>(500);

type LocalRoomWriter = (room: RoomState) => Promise<boolean>;
let localWriter: LocalRoomWriter | undefined;
const pendingLocalWrites = new Map<string, Promise<void>>();

export function configureLocalRoomWriter(writer: LocalRoomWriter) {
  localWriter = writer;
}

function readLocalRoom(roomId: string) {
  return localRooms.get(roomId) ?? getLocalDirty(roomId);
}

function writeLocalRoom(roomId: string, room: RoomState, durable: boolean) {
  localRooms.set(roomId, room);
  if (durable || getLocalDirty(roomId)) markLocalDirty(roomId, room);
}

export function mutateLocalPlayback(
  roomId: string,
  command: PlaybackCommand,
  actor: string,
  now: number,
  durable = false,
) {
  assertAcceptingMutations();
  const room = readLocalRoom(roomId);
  const result = applyPlayback(room ?? null, command, actor, now);
  if (room && result.status === "applied")
    writeLocalRoom(roomId, room, durable);
  return result;
}

export async function getRedisRoom(roomId: string): Promise<any | null> {
  const redisClient = getRedisClient();
  if (!redisClient) {
    while (pendingLocalWrites.has(roomId)) await pendingLocalWrites.get(roomId);
    return structuredClone(readLocalRoom(roomId) ?? null);
  }
  const data = await redisClient.get(`room_state:${roomId}`);
  return data ? normalizeRoomState(JSON.parse(data)) : null;
}

export async function setRedisRoom(roomId: string, state: any): Promise<void> {
  const redisClient = getRedisClient();
  if (redisClient) {
    await redisClient.set(
      `room_state:${roomId}`,
      encodeRedisRoom(state),
      "EX",
      86400,
    );
  } else {
    writeLocalRoom(roomId, normalizeRoomState(structuredClone(state)), false);
  }
}

export async function expireRedisRoom(
  roomId: string,
  ttlSeconds: number,
): Promise<void> {
  const redisClient = getRedisClient();
  if (redisClient) {
    await redisClient.eval(
      `if redis.call("ZSCORE", KEYS[2], ARGV[1]) then return 0 end
       return redis.call("EXPIRE", KEYS[1], ARGV[2])`,
      2,
      `room_state:${roomId}`,
      "pending_db_syncs",
      roomId,
      ttlSeconds,
    );
  } else if (!getLocalDirty(roomId)) {
    localRooms.expire(roomId, ttlSeconds * 1000);
  }
}

async function commitRoomCAS(
  roomId: string,
  state: any,
  expectedVersion: number,
  durable = false,
  claim?: string,
): Promise<boolean> {
  const redisClient = getRedisClient();
  const generation = state.generation || "legacy";
  if (!redisClient) {
    while (pendingLocalWrites.has(roomId)) await pendingLocalWrites.get(roomId);
    const existing = readLocalRoom(roomId);
    if (
      existing
        ? existing.version !== expectedVersion ||
          existing.generation !== generation
        : expectedVersion !== 0
    )
      return false;
    const next = normalizeRoomState(structuredClone(state));
    if (durable && localWriter) {
      const { promise, resolve } = Promise.withResolvers<void>();
      pendingLocalWrites.set(roomId, promise);
      try {
        if (!(await localWriter(next))) {
          localRooms.expire(roomId, 0);
          throw new Error("Room authority changed during write");
        }
        writeLocalRoom(roomId, next, false);
      } finally {
        pendingLocalWrites.delete(roomId);
        resolve();
      }
    } else writeLocalRoom(roomId, next, durable);
    return true;
  }

  const script = `
    ${READ_ROOM_PARTS}
    ${MARK_DIRTY_FUNCTION}
    if KEYS[3] and redis.call("GET", KEYS[3]) ~= ARGV[6] then return 0 end
    local decoded = read_timeline(KEYS[1])
    if decoded then
      local generation = decoded.generation
      if type(generation) ~= "string" or generation == "" then generation = "legacy" end
      if decoded.version ~= tonumber(ARGV[2]) or generation ~= ARGV[3] then return 0 end
    elseif tonumber(ARGV[2]) ~= 0 then
      return 0
    end
    local dirty = ARGV[7] == "1" or redis.call("ZSCORE", KEYS[2], ARGV[4])
    if dirty then mark_dirty(KEYS[2], ARGV[4], tonumber(ARGV[5])) end
    redis.call("SET", KEYS[1], ARGV[1])
    if not dirty then redis.call("EXPIRE", KEYS[1], 86400) end
    return 1
  `;
  try {
    const keys = [`room_state:${roomId}`, "pending_db_syncs"];
    if (claim !== undefined) keys.push(`hydrate_lock:${roomId}`);
    const result = await redisClient.eval(
      script,
      keys.length,
      ...keys,
      encodeRedisRoom(state),
      expectedVersion,
      generation,
      roomId,
      Date.now(),
      claim ?? "",
      durable ? "1" : "0",
    );
    return result === 1;
  } catch (e) {
    console.error("CAS Lua Error:", e);
    return false;
  }
}

export const setRedisRoomCAS = guardMutation(commitRoomCAS);
