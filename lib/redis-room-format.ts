import type { Redis } from "ioredis";
import { normalizeRoomState, type RoomState } from "./types";

const ROOM_START = "{\n\t\r\n";
const MEMBERS_END = ",\n\t\n";
const TIMELINE_START = ",\n\t\t\n";
const MEMBERS_BYTES = 4096;

function encodeRoomParts(room: RoomState) {
  const {
    participants,
    leaderId,
    playlist = [],
    id,
    generation,
    currentMediaId,
    mediaRun,
    playback,
    processedCommandNonces,
    version,
    sequence,
    lastActivity,
    ...metadata
  } = room;
  const members = JSON.stringify({ participants, leaderId: leaderId ?? null });
  const body = JSON.stringify({ ...metadata, playlist });
  const timeline = JSON.stringify({
    id,
    generation,
    currentMediaId,
    mediaRun,
    playback,
    processedCommandNonces,
    version,
    sequence,
    lastActivity,
  });
  return {
    prefix:
      ROOM_START +
      members.slice(1, -1) +
      MEMBERS_END +
      body.slice(1, -1) +
      TIMELINE_START,
    timeline,
  };
}

export function encodeRedisRoom(room: RoomState) {
  const { prefix, timeline } = encodeRoomParts(room);
  return prefix + timeline.slice(1);
}

export async function readRedisMembers(redis: Redis, key: string) {
  for (let bytes = MEMBERS_BYTES; ; bytes *= 2) {
    const prefix = await redis.getrange(key, 0, bytes - 1);
    if (!prefix) return null;
    const marked = prefix.startsWith(ROOM_START);
    const end = marked ? prefix.indexOf(MEMBERS_END) : -1;
    if (end !== -1)
      return {
        room: normalizeRoomState(JSON.parse(prefix.slice(0, end) + "}")),
      };
    if (!marked || Buffer.byteLength(prefix) < bytes) {
      const raw =
        Buffer.byteLength(prefix) < bytes ? prefix : await redis.get(key);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      const room = normalizeRoomState(parsed);
      const parts = encodeRoomParts({
        ...parsed,
        generation: room.generation,
        mediaRun: room.mediaRun,
        sequence: room.sequence,
        version: room.version,
        playback: { ...parsed.playback, ...room.playback },
        processedCommandNonces: room.processedCommandNonces,
      });
      return { room, legacy: { raw, ...parts } };
    }
  }
}

export const READ_ROOM_PARTS = `
  local function read_legacy(raw)
    if not raw then return nil end
    local room = cjson.decode(raw)
    if type(room.version) ~= "number" then room.version = 1 end
    return room, nil, raw
  end
  local function room_part(key, size, delimiter)
    while true do
      local part = redis.call("GETRANGE", key, math.min(0, size), math.max(0, size) - 1)
      if #part == 0 then return nil end
      local first, last = string.find(part, delimiter, 1, true)
      if first then
        if size > 0 then return cjson.decode(string.sub(part, 1, first - 1) .. "}") end
        return cjson.decode("{" .. string.sub(part, last + 1)), #part - last
      end
      if #part < math.abs(size) then return read_legacy(part) end
      size = size * 2
    end
  end
  local function read_timeline(key)
    if redis.call("GETRANGE", key, 0, ${ROOM_START.length - 1}) ~= ${JSON.stringify(ROOM_START)} then
      return read_legacy(redis.call("GET", key))
    end
    return room_part(key, -16384, ${JSON.stringify(TIMELINE_START)})
  end
  local function read_members(key)
    return room_part(key, ${MEMBERS_BYTES}, ${JSON.stringify(MEMBERS_END)})
  end
`;
