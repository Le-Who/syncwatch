import type { Server } from "socket.io";
import { sanitizeParticipants } from "./types";
import type {
  CanonicalPlaybackStatus,
  Participant,
  PlaybackHealth,
  RoomState,
} from "./types";

export interface CanonicalPlayback {
  mediaItemId: string | null;
  mediaRun?: number;
  generation?: string;
  status: CanonicalPlaybackStatus;
  basePosition: number;
  baseTimestamp: number;
  rate: number;
  sequence: number;
  updatedBy: string;
  lastActionNonce?: string;
}

export function roomPresence(room: RoomState) {
  const { id, version, sequence, leaderId } = room;
  return {
    id,
    generation: room.generation ?? "legacy",
    version,
    sequence,
    leaderId,
    participants: sanitizeParticipants(room.participants),
  };
}

export type RoomPresence = ReturnType<typeof roomPresence>;

export type RoomEvent =
  | {
      type: "room_state";
      room: RoomState;
      serverTime: number;
      excludeSocketId?: string;
      authoritativeRecovery?: boolean;
    }
  | {
      type: "playback_updated";
      playback: CanonicalPlayback;
      serverTime: number;
    }
  | PresenceEvent;

export type PresenceEvent = { presence?: RoomPresence } & (
  | { type: "participant_joined"; participant: Participant }
  | { type: "participant_reconnected"; participant: Participant }
  | { type: "participant_disconnected"; participantId: string }
  | {
      type: "participant_left";
      participantId: string;
      ownerId: string | null;
    }
  | {
      type: "participant_health";
      participantId: string;
      health: PlaybackHealth;
    }
);

export type LocalRoomEventEmitter = (roomId: string, event: RoomEvent) => void;

function assertNever(value: never): never {
  throw new Error(`Unhandled room event: ${JSON.stringify(value)}`);
}

export function emitRoomEventToSocketIo(
  io: Pick<Server, "to">,
  roomId: string,
  event: RoomEvent,
): void {
  const room = io.to(roomId);

  switch (event.type) {
    case "room_state": {
      const recipients = event.excludeSocketId
        ? room.except(event.excludeSocketId)
        : room;
      recipients.emit("room_state", {
        room: event.room,
        serverTime: event.serverTime,
      });
      return;
    }
    case "playback_updated":
      room.emit("playback_updated", {
        playback: event.playback,
        serverTime: event.serverTime,
      });
      return;
    case "participant_joined":
    case "participant_reconnected":
    case "participant_disconnected":
    case "participant_left":
    case "participant_health": {
      const { type, presence, ...fields } = event;
      const payload = "participant" in fields ? fields.participant : fields;
      if (presence) room.emit(type, payload, presence);
      else room.emit(type, payload);
      return;
    }
    default:
      return assertNever(event);
  }
}
