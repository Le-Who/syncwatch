import type {
  CommandRejectionCode,
  RoomCommand,
} from "./room-command-contract";
import type { CanonicalPlayback } from "./room-events";
import { applyFastCommand, type FastCommandType } from "./room-logic";
import { getParticipantPermissions } from "./permissions";
import { recordRoomCommand, type RoomState } from "./types";

export type PlaybackCommand = Extract<RoomCommand, { type: FastCommandType }>;
export type RoomCommit = Pick<RoomState, "id" | "sequence" | "lastActivity">;
export type PlaybackMutationResult =
  | { status: "applied"; room: RoomCommit; playback: CanonicalPlayback }
  | { status: "ignored"; code: "DUPLICATE" | "NO_CHANGE" }
  | { status: "rejected"; code: CommandRejectionCode };

export type PlaybackSnapshot = RoomCommit &
  Pick<RoomState, "playback" | "currentMediaId" | "mediaRun" | "generation">;

export function playbackReceipt(
  room: PlaybackSnapshot,
): PlaybackMutationResult {
  const { id, sequence, lastActivity } = room;
  return {
    status: "applied",
    room: { id, sequence, lastActivity },
    playback: {
      ...room.playback,
      mediaItemId: room.currentMediaId,
      mediaRun: room.mediaRun ?? 0,
      generation: room.generation ?? "legacy",
      sequence,
    },
  };
}

export function applyPlayback(
  room: RoomState | null,
  command: PlaybackCommand,
  actor: string,
  now: number,
): PlaybackMutationResult {
  if (!room) return { status: "rejected", code: "NOT_JOINED" };
  if (!Object.hasOwn(room.participants, actor))
    return { status: "rejected", code: "NOT_PARTICIPANT" };
  const { nonce } = command.payload;
  if (nonce && room.processedCommandNonces?.includes(nonce))
    return { status: "ignored", code: "DUPLICATE" };
  if (
    command.type !== "buffering" &&
    (command.payload.mediaRun !== (room.mediaRun ?? 0) ||
      command.payload.roomGeneration !== (room.generation ?? "legacy"))
  ) {
    return {
      status: "rejected",
      code: getParticipantPermissions(room, actor).canControlPlayback
        ? "STALE_MEDIA"
        : "NOT_PERMITTED",
    };
  }
  switch (
    applyFastCommand(room, command.type, command.payload, actor, actor, now)
  ) {
    case "unauthorized":
      return { status: "rejected", code: "NOT_PERMITTED" };
    case "unchanged":
      return { status: "ignored", code: "NO_CHANGE" };
    case "invalid":
      return { status: "rejected", code: "INVALID_COMMAND" };
    case "changed":
      recordRoomCommand(room, nonce, now);
      return playbackReceipt(room);
  }
}
