import { getRedisClient } from "./redis-rate-limit";
import * as permissions from "./permissions";
import { normalizeRoomState } from "./types";
import type { PlaybackSnapshot } from "./room-playback";
import { READ_ROOM_PARTS, readRedisMembers } from "./redis-room-format";
import { MARK_DIRTY_FUNCTION } from "./dirty-rooms";
import { guardMutation } from "./room-shutdown";

const MAX_AUTH_SNAPSHOT_RETRIES = 32;

function waitForAuthorizationRetry(attempt: number) {
  const delayMs = Math.min(1 + Math.floor(attempt / 4), 20);
  return new Promise((resolve) => setTimeout(resolve, delayMs));
}

const LUA_FAST_MUTATION = `
  ${READ_ROOM_PARTS}
  ${MARK_DIRTY_FUNCTION}
  local room_key = KEYS[1]
  local mutation_type = ARGV[1]
  local mutation_payload = cjson.decode(ARGV[2])
  local participant_id = ARGV[3]
  local now = tonumber(ARGV[4])
  local authorized_leader_id = ARGV[5]
  local authorized_role = ARGV[6]

  local room, bytes, raw = read_timeline(room_key)
  if not room then return "ROOM_NOT_FOUND" end
  if not bytes and raw ~= ARGV[10] then return "VERSION_CONFLICT" end
  local members = bytes and read_members(room_key) or room
  if raw then room = cjson.decode(ARGV[12]) end

  local participant = members.participants[participant_id]
  if not participant then return "NOT_PARTICIPANT" end

  if type(mutation_payload.nonce) == "string" and type(room.processedCommandNonces) == "table" then
    for _, processed_nonce in ipairs(room.processedCommandNonces) do
      if processed_nonce == mutation_payload.nonce then return "DUPLICATE" end
    end
  end

  local active_leader_id = ""
  if type(members.leaderId) == "string" and members.participants[members.leaderId] ~= nil then
    active_leader_id = members.leaderId
  end
  local participant_role = participant.role
  if participant_role ~= "owner" and participant_role ~= "moderator" and participant_role ~= "viewer" then
    participant_role = "viewer"
  end
  if active_leader_id ~= authorized_leader_id or participant_role ~= authorized_role then
    return "VERSION_CONFLICT"
  end
  if ARGV[8] ~= "1" then return "UNAUTHORIZED" end

  if mutation_type == "buffering" then return "NO_CHANGE" end
  if mutation_payload.mediaRun ~= (room.mediaRun or 0) or mutation_payload.roomGeneration ~= (room.generation or "legacy") then
    return "STALE_MEDIA"
  end

  local playback = room.playback
  if mutation_type == "update_rate" then
    local rate = mutation_payload.rate
    if type(rate) ~= "number" or rate < 0.25 or rate > 4 then return "NO_CHANGE" end
    if playback.status == "playing" then
      local elapsed = math.max(0, now - playback.baseTimestamp) / 1000
      playback.basePosition = playback.basePosition + elapsed * playback.rate
      playback.baseTimestamp = now
    end
    playback.rate = rate
  elseif mutation_type == "play" or mutation_type == "pause" or mutation_type == "seek" or mutation_type == "sync_correction" then
    local position = mutation_payload.position
    if type(position) ~= "number" or position < 0 then return "NO_CHANGE" end
    if mutation_type == "play" then
      if playback.status == "playing" and not mutation_payload.forceSeek then return "NO_CHANGE" end
      playback.status = "playing"
    elseif mutation_type == "pause" then
      if playback.status == "paused" then return "NO_CHANGE" end
      playback.status = "paused"
    end
    playback.basePosition = position
    playback.baseTimestamp = now
  else
    return "NO_CHANGE"
  end

  playback.updatedBy = participant_id
  room.version = room.version + 1
  room.sequence = room.sequence + 1
  room.lastActivity = now
  local nonce = mutation_payload.nonce
  if type(nonce) == "string" then
    playback.lastActionNonce = nonce
    if type(room.processedCommandNonces) ~= "table" then room.processedCommandNonces = {} end
    local history = room.processedCommandNonces
    table.insert(history, nonce)
    while #history > 256 do table.remove(history, 1) end
  end

  local data = cjson.encode(room)
  local dirty = ARGV[9] == "1" or redis.call("ZSCORE", KEYS[2], room.id)
  if dirty then mark_dirty(KEYS[2], room.id, now) end
  local suffix = string.sub(data, 2)
  if bytes then
    local offset = redis.call("STRLEN", room_key) - bytes
    redis.call("SETRANGE", room_key, offset, suffix .. string.rep(" ", math.max(0, bytes - #suffix)))
  else
    redis.call("SET", room_key, ARGV[11] .. suffix)
  end
  if dirty then redis.call("PERSIST", room_key)
  else redis.call("EXPIRE", room_key, 86400) end
  if ARGV[7] == "compact" then
    return cjson.encode({
      id = room.id, sequence = room.sequence, lastActivity = now,
      currentMediaId = room.currentMediaId, mediaRun = room.mediaRun,
      generation = room.generation, playback = playback
    })
  end
  return redis.call("GET", room_key)
`;

async function commitFastMutation(
  roomId: string,
  mutationType: string,
  payload: any,
  participantId: string,
  reply: "compact" | "full" = "full",
  durable = false,
): Promise<
  | { success: true; state: PlaybackSnapshot }
  | { success: false; error: string; missingParticipant?: boolean }
> {
  const redisClient = getRedisClient();
  if (!redisClient) {
    return { success: false, error: "REDIS_REQUIRED" };
  }

  try {
    const key = `room_state:${roomId}`;
    for (let attempt = 0; attempt < MAX_AUTH_SNAPSHOT_RETRIES; attempt++) {
      const snapshot = await readRedisMembers(redisClient, key);
      if (!snapshot) return { success: false, error: "ROOM_NOT_FOUND" };
      const { room, legacy } = snapshot;
      const participant = room.participants[participantId];
      if (!Object.hasOwn(room.participants, participantId))
        return {
          success: false,
          error: "UNAUTHORIZED",
          missingParticipant: true,
        };
      const allowed = permissions.getParticipantPermissions(
        room,
        participantId,
      ).canControlPlayback;

      const result = await redisClient.eval(
        LUA_FAST_MUTATION,
        2,
        key,
        "pending_db_syncs",
        mutationType,
        JSON.stringify(payload),
        participantId,
        Date.now().toString(),
        room.leaderId ?? "",
        participant.role,
        reply,
        allowed ? "1" : "0",
        durable ? "1" : "0",
        legacy?.raw ?? "",
        legacy?.prefix ?? "",
        legacy?.timeline ?? "",
      );

      if (typeof result === "string") {
        if (result.startsWith("{")) {
          return {
            success: true,
            state: normalizeRoomState(JSON.parse(result)),
          };
        }
        if (result === "NOT_PARTICIPANT") {
          return {
            success: false,
            error: "UNAUTHORIZED",
            missingParticipant: true,
          };
        }
        if (result === "VERSION_CONFLICT") {
          await waitForAuthorizationRetry(attempt);
          continue;
        }
        return { success: false, error: result };
      }
      return { success: false, error: "UNKNOWN_ERROR" };
    }
    return { success: false, error: "VERSION_CONFLICT" };
  } catch (e) {
    console.error("Fast Mutation Lua Error:", e);
    return { success: false, error: "LUA_ERROR" };
  }
}

export const executeFastMutation = guardMutation(commitFastMutation);
