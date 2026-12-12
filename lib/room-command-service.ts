import type { RoomEventBus } from "./room-event-bus";
import {
  roomCommandEnvelopeSchema,
  type CommandAcknowledgement,
  type CommandRejectionCode,
  type RoomCommand,
  type RoomCommandEnvelope,
} from "./room-command-contract";
import {
  applySlowCommand,
  canApplySlowCommand,
  isFastCommand,
} from "./room-logic";
import type { PlaybackCommand, RoomCommit } from "./room-playback";
import type { RoomRepository } from "./room-repository";
import { recordRoomCommand, sanitizeRoom, type RoomState } from "./types";

export interface RoomCommandContext {
  currentRoomId: string | null;
  currentParticipantId: string | null;
}

export const COMMAND_REJECTION_MESSAGES: Record<CommandRejectionCode, string> =
  {
    INVALID_COMMAND: "Invalid command payload format or unavailable action.",
    ROOM_MISMATCH: "This command targets a room you did not join.",
    NOT_JOINED: "Join the room before sending commands.",
    NOT_PARTICIPANT: "Your participant session is not active in this room.",
    NOT_PERMITTED: "You do not have permission to perform this action.",
    STALE_MEDIA: "The room has already moved to another video.",
    DUPLICATE: "This action was already received.",
    NO_CHANGE: "The room is already in that playback state.",
    CONTENTION: "The room is busy. Please retry this action.",
    QUEUE_FULL: "The queue already contains 500 items.",
    RATE_LIMITED: "Too many commands. Please wait before trying again.",
  };

type Dependencies = {
  repository: RoomRepository;
  eventBus: RoomEventBus;
  now?: () => number;
  schedulePersistence?: (room: RoomCommit) => void | Promise<void>;
  onPostCommitError?: (
    error: unknown,
    phase: "persistence" | "publication",
  ) => void;
};

function acknowledgement(
  nonce: string,
  status: CommandAcknowledgement["status"],
  code?: CommandRejectionCode,
  roomSequence?: number,
): CommandAcknowledgement {
  return {
    nonce,
    status,
    ...(code ? { code, message: COMMAND_REJECTION_MESSAGES[code] } : {}),
    ...(typeof roomSequence === "number" ? { roomSequence } : {}),
  };
}

function commandValidationCode(
  room: RoomState,
  command: RoomCommand,
): CommandRejectionCode | null {
  if (command.type === "next" || command.type === "video_ended") {
    if (
      command.payload?.currentMediaId !== room.currentMediaId ||
      command.payload.mediaRun !== (room.mediaRun ?? 0) ||
      command.payload.roomGeneration !== (room.generation ?? "legacy")
    ) {
      return "STALE_MEDIA";
    }
  }

  if (
    command.type === "set_media" &&
    !room.playlist.some((item) => item.id === command.payload.itemId)
  ) {
    return "STALE_MEDIA";
  }

  if (command.type === "add_item" && room.playlist.length >= 500)
    return "QUEUE_FULL";
  if (
    command.type === "add_items" &&
    room.playlist.length + command.payload.items.length > 500
  ) {
    const urls = new Set(room.playlist.map((item) => item.url));
    for (const { url } of command.payload.items) {
      if (urls.has(url)) return "INVALID_COMMAND";
      urls.add(url);
    }
    return "QUEUE_FULL";
  }

  return null;
}

export class RoomCommandService {
  constructor(private readonly dependencies: Dependencies) {}

  private async committed(
    room: RoomCommit,
    event: Parameters<RoomEventBus["publish"]>[1],
    nonce: string,
  ) {
    const {
      schedulePersistence,
      eventBus,
      onPostCommitError = (error, phase) =>
        console.error(`Room command ${phase} failed after commit`, error),
    } = this.dependencies;
    try {
      await schedulePersistence?.(room);
    } catch (error) {
      onPostCommitError(error, "persistence");
    }
    try {
      await eventBus.publish(room.id, event);
    } catch (error) {
      onPostCommitError(error, "publication");
    }
    return acknowledgement(nonce, "applied", undefined, room.sequence);
  }

  async execute(
    context: RoomCommandContext,
    rawEnvelope: unknown,
  ): Promise<CommandAcknowledgement> {
    const parsed = roomCommandEnvelopeSchema.safeParse(rawEnvelope);
    if (!parsed.success) {
      const nonce =
        rawEnvelope &&
        typeof rawEnvelope === "object" &&
        "nonce" in rawEnvelope &&
        typeof rawEnvelope.nonce === "string"
          ? rawEnvelope.nonce
          : "invalid";
      return acknowledgement(nonce, "rejected", "INVALID_COMMAND");
    }

    return this.executeValidated(context, parsed.data);
  }

  async executeValidated(
    context: RoomCommandContext,
    { roomId, nonce, command }: RoomCommandEnvelope,
  ): Promise<CommandAcknowledgement> {
    const { currentRoomId, currentParticipantId: participantId } = context;
    if (!currentRoomId || !participantId)
      return acknowledgement(nonce, "rejected", "NOT_JOINED");
    if (currentRoomId !== roomId)
      return acknowledgement(nonce, "rejected", "ROOM_MISMATCH");

    const { repository, now = Date.now } = this.dependencies;
    if (isFastCommand(command.type)) {
      const playback = {
        ...command,
        payload: { ...command.payload, nonce },
      } as PlaybackCommand;
      const result = await repository.mutatePlayback(roomId, playback, {
        id: participantId,
      });
      if (result.status !== "applied")
        return acknowledgement(nonce, result.status, result.code);
      return this.committed(
        result.room,
        {
          type: "playback_updated",
          playback: result.playback,
          serverTime: result.room.lastActivity,
        },
        nonce,
      );
    }

    const stop = (code: CommandRejectionCode) => ({
      status: "return" as const,
      value: acknowledgement(
        nonce,
        code === "DUPLICATE" || code === "STALE_MEDIA" ? "ignored" : "rejected",
        code,
      ),
    });
    const mutation = await repository.mutateRoom<CommandAcknowledgement | null>(
      roomId,
      (room) => {
        if (!room) return stop("NOT_JOINED");
        if (!Object.hasOwn(room.participants, participantId))
          return stop("NOT_PARTICIPANT");
        if (room.processedCommandNonces?.includes(nonce))
          return stop("DUPLICATE");
        if (!canApplySlowCommand(room, participantId, command.type))
          return stop("NOT_PERMITTED");
        const invalid = commandValidationCode(room, command);
        if (invalid) return stop(invalid);

        const previousMedia = room.currentMediaId;
        const previous = { ...room.playback };
        const serverTime = now();
        const changed = applySlowCommand(
          room,
          command.type,
          command.payload,
          participantId,
          room.participants[participantId].nickname,
          serverTime,
        );
        if (!changed) return stop("INVALID_COMMAND");

        const switched = room.currentMediaId !== previousMedia;
        const playback = room.playback;
        if (
          switched ||
          playback.status !== previous.status ||
          playback.basePosition !== previous.basePosition ||
          playback.baseTimestamp !== previous.baseTimestamp ||
          playback.rate !== previous.rate
        )
          playback.updatedBy = participantId;
        if (
          switched ||
          command.type === "set_media" ||
          command.type === "next" ||
          command.type === "video_ended"
        )
          room.mediaRun = (room.mediaRun ?? 0) + 1;
        recordRoomCommand(room, nonce, serverTime);
        return { status: "commit", next: room, value: null };
      },
    );

    if (mutation.status === "contended")
      return acknowledgement(nonce, "rejected", "CONTENTION");
    if (mutation.status === "returned") return mutation.value!;
    return this.committed(
      mutation.room,
      {
        type: "room_state",
        room: sanitizeRoom(mutation.room),
        serverTime: mutation.room.lastActivity,
      },
      nonce,
    );
  }
}
