import { getRedisClient } from "./redis-rate-limit";
import * as permissions from "./permissions";
import { normalizeRoomState } from "./types";
import type { PlaybackSnapshot } from "./room-playback";

const MAX_AUTH_SNAPSHOT_RETRIES = 32;

function waitForAuthorizationRetry(attempt: number) {
  const delayMs = Math.min(1 + Math.floor(attempt / 4), 20);
  return new Promise((resolve) => setTimeout(resolve, delayMs));
}

const LUA_FAST_MUTATION = `
  local room_key = KEYS[1]
  local mutation_type = ARGV[1]
  local mutation_payload = cjson.decode(ARGV[2])
  local participant_id = ARGV[3]
  local now = tonumber(ARGV[4])
  local authorized_leader_id = ARGV[5]
  local authorized_role = ARGV[6]

  local val = redis.call("get", room_key)
  if not val then return "ROOM_NOT_FOUND" end

  local room = cjson.decode(val)

  local participant = room.participants[participant_id]
  if not participant then return "UNAUTHORIZED" end

  if type(mutation_payload.nonce) == "string" and type(room.processedCommandNonces) == "table" then
    for _, processed_nonce in ipairs(room.processedCommandNonces) do
      if processed_nonce == mutation_payload.nonce then return "DUPLICATE" end
    end
  end

  local active_leader_id = ""
  if type(room.leaderId) == "string" and room.participants[room.leaderId] ~= nil then
    active_leader_id = room.leaderId
  end
  local participant_role = participant.role
  if participant_role ~= "owner" and participant_role ~= "moderator" and participant_role ~= "viewer" then
    participant_role = "viewer"
  end
  if active_leader_id ~= authorized_leader_id or participant_role ~= authorized_role then
    return "VERSION_CONFLICT"
  end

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
  redis.call("set", room_key, data, "EX", 86400)
  if ARGV[7] == "compact" then
    return cjson.encode({
      id = room.id, sequence = room.sequence, lastActivity = now,
      currentMediaId = room.currentMediaId, mediaRun = room.mediaRun,
      generation = room.generation, playback = playback
    })
  end
  return data
`;

export async function executeFastMutation(
  roomId: string,
  mutationType: string,
  payload: any,
  participantId: string,
  reply: "compact" | "full" = "full",
): Promise<
  | { success: true; state: PlaybackSnapshot }
  | { success: false; error: string; missingParticipant?: boolean }
> {
  const redisClient = getRedisClient();
  if (!redisClient) {
    return { success: false, error: "REDIS_REQUIRED" };
  }

  try {
    for (let attempt = 0; attempt < MAX_AUTH_SNAPSHOT_RETRIES; attempt++) {
      const serializedRoom = await redisClient.get(`room_state:${roomId}`);
      if (!serializedRoom) return { success: false, error: "ROOM_NOT_FOUND" };

      const room = normalizeRoomState(JSON.parse(serializedRoom));
      const participant = room.participants[participantId];
      if (!Object.hasOwn(room.participants, participantId))
        return {
          success: false,
          error: "UNAUTHORIZED",
          missingParticipant: true,
        };
      if (
        payload?.nonce &&
        room.processedCommandNonces?.includes(payload.nonce)
      )
        return { success: false, error: "DUPLICATE" };
      if (
        !permissions.getParticipantPermissions(room, participantId)
          .canControlPlayback
      ) {
        return { success: false, error: "UNAUTHORIZED" };
      }

      const result = await redisClient.eval(
        LUA_FAST_MUTATION,
        1,
        "room_state:" + roomId,
        mutationType,
        JSON.stringify(payload),
        participantId,
        Date.now().toString(),
        room.leaderId ?? "",
        participant.role,
        reply,
      );

      if (typeof result === "string") {
        if (result.startsWith("{")) {
          return {
            success: true,
            state: normalizeRoomState(JSON.parse(result)),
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
