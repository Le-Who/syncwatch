import { queueAfterCurrent } from "./queue";
import { randomUUID } from "crypto";
import { PlaylistItem, RoomState } from "./types";
import { getParticipantPermissions } from "./permissions";

export const FAST_COMMAND_TYPES = [
  "play",
  "pause",
  "seek",
  "update_rate",
  "buffering",
  "sync_correction",
] as const;

export type FastCommandType = (typeof FAST_COMMAND_TYPES)[number];
type FastCommandResult = "changed" | "unchanged" | "unauthorized" | "invalid";

export function isFastCommand(type: string): type is FastCommandType {
  return (FAST_COMMAND_TYPES as readonly string[]).includes(type);
}

function clampStart(item: {
  lastPosition?: number;
  startPosition?: number;
  duration: number;
}): number {
  let start = item.lastPosition ?? item.startPosition ?? 0;
  if (item.duration > 0 && start >= item.duration - 5) {
    start = 0;
    item.lastPosition = 0;
  }
  return start;
}

function snapshotActiveItemPosition(room: RoomState): void {
  const activeItem = room.playlist.find((i) => i.id === room.currentMediaId);
  if (activeItem) activeItem.lastPosition = currentPlaybackPosition(room);
}

function currentPlaybackPosition(room: RoomState): number {
  const elapsed =
    room.playback.status === "playing"
      ? Math.max(0, Date.now() - room.playback.baseTimestamp) / 1000
      : 0;
  return room.playback.basePosition + elapsed * room.playback.rate;
}

export function applyFastCommand(
  room: RoomState,
  type: string,
  payload: any,
  participantId: string,
  participantNickname: string,
  now = Date.now(),
): FastCommandResult {
  if (!isFastCommand(type)) return "invalid";

  if (!getParticipantPermissions(room, participantId).canControlPlayback)
    return "unauthorized";
  if (type === "buffering") return "unchanged";

  const playback = room.playback;
  if (type === "update_rate") {
    const rate = payload?.rate;
    if (!Number.isFinite(rate) || rate < 0.25 || rate > 4) return "invalid";
    if (playback.status === "playing") {
      playback.basePosition +=
        (Math.max(0, now - playback.baseTimestamp) / 1000) * playback.rate;
      playback.baseTimestamp = now;
    }
    playback.rate = rate;
  } else {
    if (!Number.isFinite(payload?.position) || payload.position < 0)
      return "invalid";
    if (type === "play") {
      if (playback.status === "playing" && !payload.forceSeek)
        return "unchanged";
      playback.status = "playing";
    } else if (type === "pause") {
      if (playback.status === "paused") return "unchanged";
      playback.status = "paused";
    }
    playback.basePosition = payload.position;
    playback.baseTimestamp = now;
  }
  playback.updatedBy =
    type === "sync_correction" ? participantId : participantNickname;
  if (payload.nonce) playback.lastActionNonce = payload.nonce;
  return "changed";
}

function saveFlashback(room: RoomState): void {
  if (!room.currentMediaId) return;
  room.flashbacks ??= {};
  room.flashbacks[room.currentMediaId] = {
    position: currentPlaybackPosition(room),
    savedAt: Date.now(),
  };
}

function resetReadiness(room: RoomState): void {
  for (const participant of Object.values(room.participants)) {
    participant.ready = false;
    participant.readyMediaId = null;
  }

  const currentItem = room.playlist.find((i) => i.id === room.currentMediaId);
  if (currentItem) currentItem.readyParticipants = {};
}

function createPlaylistItem(
  payload: any,
  participantId: string,
  participantNickname: string,
): PlaylistItem {
  return {
    id: randomUUID(),
    url: payload.url,
    provider: payload.provider || "unknown",
    title: payload.title || "Unknown Video",
    duration: payload.duration || 0,
    addedBy: participantNickname,
    requesterId: participantId,
    author: payload.author,
    startPosition: payload.startPosition || 0,
    lastPosition: payload.startPosition || 0,
    thumbnail: payload.thumbnail,
    aspectRatio: payload.aspectRatio,
    isTemporary: Boolean(payload.isTemporary),
    readyParticipants: {},
  };
}

export function applyAddItem(
  room: RoomState,
  payload: any,
  participantId: string,
  participantNickname: string,
): boolean {
  return applyAddItems(
    room,
    { items: [payload], insertMode: payload.insertMode },
    participantId,
    participantNickname,
    "unknown",
  );
}

function applyAddItems(
  room: RoomState,
  payload: any,
  participantId: string,
  participantNickname: string,
  defaultProvider = "youtube",
): boolean {
  const { canAddPlaylist, canEditPlaylist } = getParticipantPermissions(
    room,
    participantId,
  );
  const items = payload.items;
  if (
    !canAddPlaylist ||
    !Array.isArray(items) ||
    !items.length ||
    room.playlist.length + items.length > 500
  )
    return false;

  const urls = new Set(room.playlist.map((item) => item.url));
  for (const { url } of items) {
    if (typeof url !== "string" || !url.trim() || urls.has(url)) return false;
    urls.add(url);
  }

  const added = items.map((item) =>
    createPlaylistItem(
      { ...item, provider: item.provider || defaultProvider },
      participantId,
      participantNickname,
    ),
  );
  const currentIndex =
    canEditPlaylist && payload.insertMode === "next"
      ? room.playlist.findIndex((item) => item.id === room.currentMediaId)
      : -1;
  room.playlist.splice(
    currentIndex < 0 ? room.playlist.length : currentIndex + 1,
    0,
    ...added,
  );

  if (!room.currentMediaId) {
    room.currentMediaId = added[0].id;
    room.playback.basePosition = added[0].startPosition ?? 0;
    room.playback.baseTimestamp = Date.now();
    if (room.playback.status !== "playing") room.playback.status = "paused";
    resetReadiness(room);
  }
  return true;
}

function applyRemoveItem(
  room: RoomState,
  payload: { itemId: string },
): boolean {
  const index = room.playlist.findIndex((item) => item.id === payload.itemId);
  if (index < 0) return false;
  const [removed] = room.playlist.splice(index, 1);
  delete room.flashbacks?.[removed.id];
  if (room.nextMediaId === removed.id) room.nextMediaId = null;
  room.shufflePlayedIds = room.shufflePlayedIds?.filter(
    (id) => id !== removed.id,
  );

  if (room.currentMediaId === removed.id) {
    const newHead = room.playlist[0];
    room.currentMediaId = newHead?.id ?? null;
    if (room.nextMediaId === room.currentMediaId) room.nextMediaId = null;
    if (!newHead || room.playback.status !== "playing")
      room.playback.status = "paused";
    room.playback.basePosition = newHead ? clampStart(newHead) : 0;
    room.playback.baseTimestamp = Date.now();
    resetReadiness(room);
  }
  return true;
}

function applyReorderPlaylist(room: RoomState, payload: any): boolean {
  if (!Array.isArray(payload.playlist)) return false;

  const itemMap = new Map<string, PlaylistItem>();
  for (const item of room.playlist) itemMap.set(item.id, item);

  const reconciled: PlaylistItem[] = [];
  for (const newItem of payload.playlist) {
    const item = itemMap.get(newItem.id);
    if (item) {
      reconciled.push(item);
      itemMap.delete(newItem.id);
    }
  }
  for (const leftoverItem of itemMap.values()) {
    reconciled.push(leftoverItem);
  }
  room.playlist = reconciled;
  return true;
}

function applySetMedia(
  room: RoomState,
  payload: any,
  participantNickname: string,
): boolean {
  const targetItem = room.playlist.find((i) => i.id === payload.itemId);
  if (!targetItem) return false;

  snapshotActiveItemPosition(room);

  room.currentMediaId = payload.itemId;
  if (room.nextMediaId === payload.itemId) room.nextMediaId = null;
  room.shufflePlayedIds = [payload.itemId];
  room.playback.status =
    room.playback.status === "playing" ? "playing" : "paused";
  room.playback.basePosition = clampStart(targetItem);
  room.playback.baseTimestamp = Date.now();
  room.playback.updatedBy = participantNickname;
  resetReadiness(room);
  return true;
}

function advanceQueue(
  room: RoomState,
  payload: { currentMediaId?: string | null },
  participantId: string,
  actor: string,
  natural: boolean,
): boolean {
  if (
    !getParticipantPermissions(room, participantId).canControlPlayback ||
    payload.currentMediaId !== room.currentMediaId
  )
    return false;
  const currentId = room.currentMediaId;
  const index = room.playlist.findIndex((item) => item.id === currentId);
  const current = room.playlist[index];
  if (!current) return false;
  const { eligible, played, choices } = queueAfterCurrent(
    room,
    index,
    !natural || room.settings.autoplayNext,
  );
  const next =
    choices.length > 1
      ? choices[Math.floor(Math.random() * choices.length)]
      : choices[0];
  if (!next && !natural && !current.isTemporary) return false;
  if (current.isTemporary) delete room.flashbacks?.[current.id];
  else current.lastPosition = currentPlaybackPosition(room);
  room.playlist = eligible;
  room.shufflePlayedIds = [...played];
  if (next) {
    room.nextMediaId = null;
    room.currentMediaId = next.id;
    room.playback.status = "playing";
    room.playback.basePosition = clampStart(next);
  } else {
    room.currentMediaId = current.isTemporary ? null : currentId;
    room.playback.status = "ended";
    room.playback.basePosition = current.isTemporary ? 0 : current.duration;
  }
  room.playback.baseTimestamp = Date.now();
  room.playback.updatedBy = actor;
  resetReadiness(room);
  return true;
}

function applyClearPlaylist(room: RoomState): boolean {
  if (room.playlist.length === 0) return false;

  room.playlist = [];
  room.currentMediaId = null;
  room.nextMediaId = null;
  room.shufflePlayedIds = [];
  room.leaderId = null;
  room.flashbacks = {};
  room.playback.status = "paused";
  room.playback.basePosition = 0;
  room.playback.baseTimestamp = Date.now();
  resetReadiness(room);
  return true;
}

function applyUpdateSettings(room: RoomState, payload: any): boolean {
  const { autoplayNext, looping, shuffle } = {
    ...room.settings,
    ...payload.settings,
  };
  room.settings = {
    autoplayNext,
    looping,
    ...(shuffle !== undefined ? { shuffle } : {}),
  };
  return true;
}

export function applyVideoEnded(
  room: RoomState,
  payload: any,
  participantId: string,
  participantNickname: string,
): boolean {
  return advanceQueue(room, payload, participantId, participantNickname, true);
}

function applySetNextItem(room: RoomState, payload: any): boolean {
  if (!room.currentMediaId) return false;

  const currentIndex = room.playlist.findIndex(
    (i) => i.id === room.currentMediaId,
  );
  const targetIndex = room.playlist.findIndex((i) => i.id === payload.itemId);
  if (
    currentIndex === -1 ||
    targetIndex === -1 ||
    currentIndex === targetIndex
  ) {
    return false;
  }

  const [target] = room.playlist.splice(targetIndex, 1);
  const newCurrentIndex = room.playlist.findIndex(
    (i) => i.id === room.currentMediaId,
  );
  room.playlist.splice(newCurrentIndex + 1, 0, target);
  room.nextMediaId = target.id;
  return true;
}

function applyShufflePlaylist(room: RoomState): boolean {
  if (room.playlist.length < 3 || !room.currentMediaId) {
    return false;
  }

  const current = room.playlist.find((i) => i.id === room.currentMediaId);
  const rest = room.playlist.filter((i) => i.id !== room.currentMediaId);
  for (let i = rest.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [rest[i], rest[j]] = [rest[j], rest[i]];
  }
  room.playlist = current ? [current, ...rest] : rest;
  return true;
}

function applyMediaReady(
  room: RoomState,
  payload: any,
  participantId: string,
): boolean {
  const participant = room.participants[participantId];
  if (!participant || payload.mediaId !== room.currentMediaId) return false;

  const currentItem = room.playlist.find((i) => i.id === room.currentMediaId);
  if (!currentItem) return false;

  const ready = payload.ready !== false;
  participant.ready = ready;
  currentItem.readyParticipants ??= {};
  currentItem.readyParticipants[participantId] = ready;
  return true;
}

function applyRewind(
  room: RoomState,
  payload: any,
  participantNickname: string,
): boolean {
  if (!room.currentMediaId) return false;

  saveFlashback(room);
  const duration =
    room.playlist.find((i) => i.id === room.currentMediaId)?.duration || 0;
  const nextPosition = Math.max(
    0,
    duration > 0
      ? Math.min(duration, currentPlaybackPosition(room) + payload.seconds)
      : currentPlaybackPosition(room) + payload.seconds,
  );

  room.playback.basePosition = nextPosition;
  room.playback.baseTimestamp = Date.now();
  room.playback.updatedBy = participantNickname;
  return true;
}

function applyFlashback(room: RoomState, participantNickname: string): boolean {
  if (!room.currentMediaId) return false;

  const flashback = room.flashbacks?.[room.currentMediaId];
  if (!flashback) return false;

  const currentPosition = currentPlaybackPosition(room);
  room.flashbacks[room.currentMediaId] = {
    position: currentPosition,
    savedAt: Date.now(),
  };
  room.playback.basePosition = flashback.position;
  room.playback.baseTimestamp = Date.now();
  room.playback.updatedBy = participantNickname;
  return true;
}

function applySendChat(
  room: RoomState,
  payload: any,
  participantId: string,
  participantNickname: string,
  now = Date.now(),
): boolean {
  const participant = room.participants[participantId];
  const message =
    typeof payload.message === "string" ? payload.message.trim() : "";
  if (!participant || !message) return false;

  room.chat ??= [];
  room.chat.push({
    id: randomUUID(),
    participantId,
    nickname: participantNickname || participant.nickname,
    message: message.slice(0, 500),
    sentAt: now,
  });

  if (room.chat.length > 200) {
    room.chat = room.chat.slice(-200);
  }

  return true;
}

export function canApplySlowCommand(
  room: RoomState,
  participantId: string,
  type: string,
) {
  if (!Object.hasOwn(room.participants, participantId)) return false;
  const permissions = getParticipantPermissions(room, participantId);
  switch (type) {
    case "next":
    case "video_ended":
    case "rewind":
    case "flashback":
    case "update_duration":
      return permissions.canControlPlayback;
    case "add_item":
    case "add_items":
    case "send_chat":
    case "media_ready":
    case "update_nickname":
    case "request_leader":
    case "claim_host":
      return true;
    case "remove_item":
    case "reorder_playlist":
    case "set_media":
    case "clear_playlist":
    case "set_next_item":
    case "toggle_item_temporary":
    case "shuffle_playlist":
      return permissions.canEditPlaylist;
    case "update_settings":
    case "update_room_name":
      return permissions.canManageRoom;
    case "update_role":
    case "transfer_owner":
    case "kick_participant":
      return permissions.isOwner;
    case "release_leader":
      return permissions.isLeader || permissions.isOwnerOrMod;
    default:
      return false;
  }
}

export function applySlowCommand(
  room: RoomState,
  type: string,
  payload: any,
  participantId: string,
  participantNickname: string,
  now = Date.now(),
): boolean {
  if (!canApplySlowCommand(room, participantId, type)) return false;
  const actor = room.participants[participantId];
  switch (type) {
    case "add_item":
      return applyAddItem(room, payload, participantId, participantNickname);
    case "add_items":
      return applyAddItems(room, payload, participantId, participantNickname);
    case "remove_item":
      return applyRemoveItem(room, payload);
    case "reorder_playlist":
      return applyReorderPlaylist(room, payload);
    case "set_media":
      return applySetMedia(room, payload, participantNickname);
    case "next":
      return advanceQueue(
        room,
        payload,
        participantId,
        participantNickname,
        false,
      );
    case "clear_playlist":
      return applyClearPlaylist(room);
    case "update_settings":
      return applyUpdateSettings(room, payload);
    case "video_ended":
      return applyVideoEnded(room, payload, participantId, participantNickname);
    case "update_duration": {
      const item = room.playlist.find((i) => i.id === payload.mediaId);
      if (!item || !Number.isFinite(payload.duration) || payload.duration <= 0)
        return false;
      item.duration = payload.duration;
      return true;
    }
    case "set_next_item":
      return applySetNextItem(room, payload);
    case "toggle_item_temporary": {
      const item = room.playlist.find((i) => i.id === payload.itemId);
      if (!item) return false;
      item.isTemporary = !item.isTemporary;
      return true;
    }
    case "shuffle_playlist":
      return applyShufflePlaylist(room);
    case "request_leader":
      if (room.leaderId && Object.hasOwn(room.participants, room.leaderId))
        return false;
      room.leaderId = participantId;
      return true;
    case "release_leader":
      if (!room.leaderId) return false;
      room.leaderId = null;
      return true;
    case "media_ready":
      return applyMediaReady(room, payload, participantId);
    case "rewind":
      return applyRewind(room, payload, participantNickname);
    case "flashback":
      return applyFlashback(room, participantNickname);
    case "send_chat":
      return applySendChat(
        room,
        payload,
        participantId,
        participantNickname,
        now,
      );
    case "update_room_name":
      if (typeof payload.name !== "string" || !payload.name.trim())
        return false;
      room.name = payload.name.trim().slice(0, 100);
      return true;
    case "update_nickname":
      if (typeof payload.nickname !== "string" || !payload.nickname.trim())
        return false;
      actor.nickname = payload.nickname.trim().slice(0, 50);
      return true;
    case "claim_host":
      if (Object.values(room.participants).some((p) => p.role === "owner"))
        return false;
      actor.role = "owner";
      return true;
    case "transfer_owner":
    case "kick_participant":
    case "update_role": {
      const id = payload.targetParticipantId;
      if (id === participantId || !Object.hasOwn(room.participants, id))
        return false;
      const target = room.participants[id];
      if (type === "kick_participant") {
        delete room.participants[id];
        if (room.leaderId === id) room.leaderId = null;
      } else if (type === "transfer_owner") {
        if (target.id === actor.id) return false;
        actor.role = "moderator";
        target.role = "owner";
      } else {
        if (payload.role !== "moderator" && payload.role !== "viewer")
          return false;
        target.role = payload.role;
      }
      return true;
    }
    default:
      return false;
  }
}
