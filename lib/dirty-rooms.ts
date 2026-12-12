import type { RoomState } from "./types";

export const MARK_DIRTY_FUNCTION = `
  local function mark_dirty(key, room_id, now)
    local previous = redis.call("ZSCORE", key, room_id)
    local score = now
    if previous then score = math.max(now - 10000, tonumber(previous) + 1) end
    return redis.call("ZADD", key, score, room_id)
  end
`;

export const localDirtyRooms = new Map<string, { state?: RoomState }>();

export function getLocalDirty(roomId: string) {
  return localDirtyRooms.get(roomId)?.state;
}

export function markLocalDirty(roomId: string, state?: RoomState) {
  localDirtyRooms.set(roomId, { state: state ?? getLocalDirty(roomId) });
}
