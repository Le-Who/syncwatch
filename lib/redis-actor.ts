import { getRedisClient } from "./redis-rate-limit";
import { applyPlayback, type PlaybackCommand } from "./room-playback";
import { normalizeRoomState, type RoomState } from "./types";
import { LRUCache } from "./lru-cache";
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

export function mutateLocalPlayback(
  roomId: string,
  command: PlaybackCommand,
  actor: string,
  now: number,
) {
  const room = localRooms.get(roomId);
  const result = applyPlayback(room ?? null, command, actor, now);
  if (room && result.status === "applied") localRooms.set(roomId, room);
  return result;
}

export async function getRedisRoom(roomId: string): Promise<any | null> {
  const redisClient = getRedisClient();
  if (!redisClient) return structuredClone(localRooms.get(roomId) ?? null);
  const data = await redisClient.get(`room_state:${roomId}`);
  return data ? normalizeRoomState(JSON.parse(data)) : null;
}

export async function setRedisRoom(roomId: string, state: any): Promise<void> {
  const redisClient = getRedisClient();
  if (redisClient) {
    await redisClient.set(
      `room_state:${roomId}`,
      JSON.stringify(state),
      "EX",
      86400,
    );
  } else {
    localRooms.set(roomId, normalizeRoomState(structuredClone(state)));
  }
}

export async function expireRedisRoom(
  roomId: string,
  ttlSeconds: number,
): Promise<void> {
  const redisClient = getRedisClient();
  if (redisClient) {
    await redisClient.expire(`room_state:${roomId}`, ttlSeconds);
  } else {
    localRooms.expire(roomId, ttlSeconds * 1000);
  }
}

export async function setRedisRoomCAS(
  roomId: string,
  state: any,
  expectedVersion: number,
): Promise<boolean> {
  const redisClient = getRedisClient();
  const generation = state.generation || "legacy";
  if (!redisClient) {
    const existing = localRooms.get(roomId);
    if (
      existing
        ? existing.version !== expectedVersion ||
          existing.generation !== generation
        : expectedVersion !== 0
    )
      return false;
    await setRedisRoom(roomId, state);
    return true;
  }

  const script = `
    local val = redis.call("get", KEYS[1])
    if val then
      local decoded = cjson.decode(val)
      local generation = decoded.generation
      if type(generation) ~= "string" or generation == "" then generation = "legacy" end
      if decoded.version ~= tonumber(ARGV[2]) or generation ~= ARGV[3] then return 0 end
    elseif tonumber(ARGV[2]) ~= 0 then
      return 0
    end
    redis.call("set", KEYS[1], ARGV[1], "EX", 86400)
    return 1
  `;
  try {
    const result = await redisClient.eval(
      script,
      1,
      `room_state:${roomId}`,
      JSON.stringify(state),
      expectedVersion,
      generation,
    );
    return result === 1;
  } catch (e) {
    console.error("CAS Lua Error:", e);
    return false;
  }
}
