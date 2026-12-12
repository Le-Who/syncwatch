export type CanonicalPlaybackStatus = "playing" | "paused" | "ended";
/** @deprecated Use CanonicalPlaybackStatus for in-memory room state. */
type LegacyPlaybackStatus = CanonicalPlaybackStatus | "buffering";
export type PlaybackStatus = CanonicalPlaybackStatus;

export const MAX_CONNECTION_IDS = 32;
const MAX_CONNECTION_ID_LENGTH = 128;
const MAX_PROCESSED_COMMAND_NONCES = 256;
const MAX_COMMAND_NONCE_LENGTH = 128;

export type ConnectionState = "connected" | "reconnecting" | "disconnected";
export type PlaybackHealth = "idle" | "ready" | "buffering" | "error";

export interface PlaybackState {
  status: PlaybackStatus;
  basePosition: number;
  baseTimestamp: number;
  rate: number;
  updatedBy: string;
  lastActionNonce?: string;
}

export interface PlaylistItem {
  id: string;
  url: string;
  provider: string;
  title: string;
  duration: number;
  addedBy: string;
  requesterId?: string;
  author?: string;
  startPosition?: number;
  lastPosition?: number;
  thumbnail?: string;
  aspectRatio?: number;
  isTemporary?: boolean;
  readyParticipants?: Record<string, boolean>;
}

export interface Participant {
  id: string;
  nickname: string;
  role: "owner" | "moderator" | "viewer";
  lastSeen: number;
  joinedAt: number;
  connection: ConnectionState;
  playbackHealth: PlaybackHealth;
  readyMediaId: string | null;
  connectionIds?: string[];
  lastDriftSeconds?: number;
  sessionToken?: string;
  ready?: boolean;
  disconnected?: boolean;
}

export interface ChatMessage {
  id: string;
  participantId: string;
  nickname: string;
  message: string;
  sentAt: number;
}

export interface RoomSettings {
  autoplayNext: boolean;
  looping: boolean;
  shuffle?: boolean;
  playlistMode?: "editable" | "append_only";
  requestLeaderOnPause?: boolean;
  unpauseWithoutLeader?: boolean;
  controlMode?: "open" | "controlled" | "hybrid";
}

export interface RoomState {
  id: string;
  name: string;
  settings: RoomSettings;
  participants: Record<string, Participant>;
  playlist: PlaylistItem[];
  chat: ChatMessage[];
  currentMediaId: string | null;
  mediaRun?: number;
  generation?: string;
  storageEpoch?: string;
  nextMediaId?: string | null;
  shufflePlayedIds?: string[];
  leaderId: string | null;
  playback: PlaybackState;
  flashbacks: Record<string, { position: number; savedAt: number }>;
  version: number;
  sequence: number;
  lastActivity: number;
  processedCommandNonces?: string[];
}

type LegacyRoomStateInput = Omit<
  Partial<RoomState>,
  "playback" | "participants" | "settings"
> & {
  playback?: Partial<Omit<PlaybackState, "status">> & {
    status?: LegacyPlaybackStatus;
  };
  participants?: Record<string, Partial<Participant>>;
  settings?: Partial<RoomSettings>;
};

function isConnectionState(value: unknown): value is ConnectionState {
  return (
    value === "connected" ||
    value === "reconnecting" ||
    value === "disconnected"
  );
}

function isPlaybackHealth(value: unknown): value is PlaybackHealth {
  return (
    value === "idle" ||
    value === "ready" ||
    value === "buffering" ||
    value === "error"
  );
}

function normalizeBoundedStringHistory(
  values: unknown,
  maxItems: number,
  maxLength: number,
): string[] {
  if (!Array.isArray(values)) return [];
  const newestFirst: string[] = [];
  const seen = new Set<string>();
  for (let index = values.length - 1; index >= 0; index--) {
    const value = values[index];
    if (
      typeof value !== "string" ||
      value.length === 0 ||
      value.length > maxLength ||
      seen.has(value)
    ) {
      continue;
    }
    seen.add(value);
    newestFirst.push(value);
    if (newestFirst.length === maxItems) break;
  }
  return newestFirst.reverse();
}

function normalizeParticipant(
  id: string,
  participant: Partial<Participant>,
): Participant {
  const lastSeen =
    typeof participant.lastSeen === "number"
      ? participant.lastSeen
      : Date.now();

  return {
    id: typeof participant.id === "string" ? participant.id : id,
    nickname:
      typeof participant.nickname === "string" ? participant.nickname : id,
    role:
      participant.role === "owner" ||
      participant.role === "moderator" ||
      participant.role === "viewer"
        ? participant.role
        : "viewer",
    lastSeen,
    joinedAt:
      typeof participant.joinedAt === "number"
        ? participant.joinedAt
        : lastSeen,
    connection: isConnectionState(participant.connection)
      ? participant.connection
      : "connected",
    playbackHealth: isPlaybackHealth(participant.playbackHealth)
      ? participant.playbackHealth
      : "idle",
    readyMediaId:
      typeof participant.readyMediaId === "string"
        ? participant.readyMediaId
        : null,
    connectionIds: normalizeBoundedStringHistory(
      participant.connectionIds,
      MAX_CONNECTION_IDS,
      MAX_CONNECTION_ID_LENGTH,
    ),
    ...(typeof participant.lastDriftSeconds === "number"
      ? { lastDriftSeconds: participant.lastDriftSeconds }
      : {}),
    ...(typeof participant.sessionToken === "string"
      ? { sessionToken: participant.sessionToken }
      : {}),
    ...(typeof participant.ready === "boolean"
      ? { ready: participant.ready }
      : {}),
    ...(typeof participant.disconnected === "boolean"
      ? { disconnected: participant.disconnected }
      : {}),
  };
}

export function normalizeRoomState(input: LegacyRoomStateInput): RoomState {
  const now = Date.now();
  const playback = input.playback ?? {};
  const playlist = Array.isArray(input.playlist) ? input.playlist : [];
  const played = Array.isArray(input.shufflePlayedIds)
    ? input.shufflePlayedIds
    : [];
  const playlistIds = played.length
    ? new Set(playlist.map((item) => item.id))
    : null;
  const participants = Object.fromEntries(
    Object.entries(input.participants ?? {}).map(([id, participant]) => [
      id,
      normalizeParticipant(id, participant),
    ]),
  );

  return {
    id: typeof input.id === "string" ? input.id : "",
    name: typeof input.name === "string" ? input.name : "",
    settings: {
      autoplayNext: input.settings?.autoplayNext ?? true,
      looping: input.settings?.looping ?? false,
      ...(typeof input.settings?.shuffle === "boolean"
        ? { shuffle: input.settings.shuffle }
        : {}),
      ...(input.settings?.playlistMode
        ? { playlistMode: input.settings.playlistMode }
        : {}),
      ...(typeof input.settings?.requestLeaderOnPause === "boolean"
        ? { requestLeaderOnPause: input.settings.requestLeaderOnPause }
        : {}),
      ...(typeof input.settings?.unpauseWithoutLeader === "boolean"
        ? { unpauseWithoutLeader: input.settings.unpauseWithoutLeader }
        : {}),
      ...(input.settings?.controlMode
        ? { controlMode: input.settings.controlMode }
        : {}),
    },
    participants,
    playlist,
    chat: Array.isArray(input.chat) ? input.chat : [],
    currentMediaId:
      typeof input.currentMediaId === "string" ? input.currentMediaId : null,
    mediaRun:
      Number.isSafeInteger(input.mediaRun) && input.mediaRun! >= 0
        ? input.mediaRun
        : 0,
    generation: input.generation || "legacy",
    ...(input.storageEpoch !== undefined && { storageEpoch: input.storageEpoch }),
    nextMediaId: playlist.some((item) => item.id === input.nextMediaId)
      ? input.nextMediaId
      : null,
    shufflePlayedIds: playlistIds
      ? played.filter((id) => playlistIds.has(id))
      : [],
    leaderId:
      typeof input.leaderId === "string" &&
      Object.hasOwn(participants, input.leaderId)
        ? input.leaderId
        : null,
    playback: {
      status:
        playback.status === "playing" || playback.status === "ended"
          ? playback.status
          : "paused",
      basePosition:
        typeof playback.basePosition === "number" ? playback.basePosition : 0,
      baseTimestamp:
        typeof playback.baseTimestamp === "number"
          ? playback.baseTimestamp
          : now,
      rate: typeof playback.rate === "number" ? playback.rate : 1,
      updatedBy:
        typeof playback.updatedBy === "string" ? playback.updatedBy : "system",
      ...(typeof playback.lastActionNonce === "string"
        ? { lastActionNonce: playback.lastActionNonce }
        : {}),
    },
    flashbacks:
      input.flashbacks &&
      typeof input.flashbacks === "object" &&
      !Array.isArray(input.flashbacks)
        ? input.flashbacks
        : {},
    version: typeof input.version === "number" ? input.version : 1,
    sequence: typeof input.sequence === "number" ? input.sequence : 1,
    lastActivity:
      typeof input.lastActivity === "number" ? input.lastActivity : now,
    processedCommandNonces: normalizeBoundedStringHistory(
      input.processedCommandNonces,
      MAX_PROCESSED_COMMAND_NONCES,
      MAX_COMMAND_NONCE_LENGTH,
    ),
  };
}

function stripPrivateFields(participant: Participant) {
  delete participant.sessionToken;
  delete participant.connectionIds;
  return participant;
}

export function sanitizeParticipants(
  participants: RoomState["participants"],
): RoomState["participants"] {
  return Object.fromEntries(
    Object.entries(participants).map(([id, participant]) => [
      id,
      stripPrivateFields(normalizeParticipant(id, participant)),
    ]),
  );
}

export function sanitizeRoom(room: RoomState): RoomState {
  const snapshot = normalizeRoomState(room);
  delete snapshot.processedCommandNonces;
  delete snapshot.storageEpoch;
  for (const participant of Object.values(snapshot.participants))
    stripPrivateFields(participant);
  return snapshot;
}

export function recordRoomCommand(
  room: RoomState,
  nonce: string | undefined,
  now: number,
) {
  room.version++;
  room.sequence++;
  room.lastActivity = now;
  if (!nonce) return;
  const history = (room.processedCommandNonces ??= []);
  history.push(nonce);
  if (history.length > MAX_PROCESSED_COMMAND_NONCES)
    room.processedCommandNonces = history.slice(-MAX_PROCESSED_COMMAND_NONCES);
}

export interface PlayerMethods {
  getCurrentTime?: () => number;
  getDuration?: () => number;
  seekTo?: (position: number, type?: "seconds" | "fraction") => void;
  play?: () => void;
  pause?: () => void;
  getInternalPlayer?: (provider?: string) => any;
  currentTime?: number;
  duration?: number;
  playbackRate?: number;
  levels?: any[];
  currentLevel?: number;
  dataset?: DOMStringMap;
  addEventListener?: (type: string, listener: (event: any) => void) => void;
  setPlaybackRate?: (rate: number) => void;
  setQuality?: (quality: string) => void;
  setPlaybackQualityRange?: (min: string, max?: string) => void;
}
