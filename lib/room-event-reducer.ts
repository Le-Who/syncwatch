import type { CanonicalPlayback, RoomEvent } from "./room-events";
import type { RoomState } from "./types";

export type CanonicalRoomConsumer = {
  room: RoomState;
  deliveryVersion: number;
  fullSequence?: number;
  pendingPlayback?: CanonicalPlayback;
};

function newerPlayback(
  pending: CanonicalPlayback | undefined,
  sequence: number,
) {
  return pending && pending.sequence > sequence ? pending : undefined;
}

export function reduceCanonicalRoomEvent(
  state: CanonicalRoomConsumer,
  event: RoomEvent,
): CanonicalRoomConsumer {
  if (event.type === "room_state") {
    const sameRoom = state.room.id === event.room.id;
    if (
      sameRoom &&
      (state.room.generation ?? "legacy") !==
        (event.room.generation ?? "legacy")
    ) {
      return event.authoritativeRecovery
        ? {
            room: event.room,
            fullSequence: event.room.sequence,
            deliveryVersion: state.deliveryVersion + 1,
          }
        : state;
    }
    const fullSequence = state.fullSequence ?? state.room.sequence;
    if (
      sameRoom &&
      (event.room.sequence < fullSequence ||
        (event.room.sequence === fullSequence &&
          event.room.version < state.room.version))
    )
      return state;
    const room =
      sameRoom && event.room.sequence < state.room.sequence
        ? {
            ...event.room,
            currentMediaId: state.room.currentMediaId,
            mediaRun: state.room.mediaRun,
            playback: state.room.playback,
            sequence: state.room.sequence,
          }
        : event.room;
    const next: CanonicalRoomConsumer = {
      room,
      deliveryVersion:
        state.deliveryVersion +
        (!sameRoom || event.room.sequence >= state.room.sequence ? 1 : 0),
      fullSequence: event.room.sequence,
      pendingPlayback: sameRoom
        ? newerPlayback(state.pendingPlayback, room.sequence)
        : undefined,
    };
    return next.pendingPlayback
      ? reduceCanonicalRoomEvent(next, {
          type: "playback_updated",
          playback: next.pendingPlayback,
          serverTime: event.serverTime,
        })
      : next;
  }

  if (event.type === "playback_updated") {
    const playback = event.playback;
    if (
      (playback.generation ?? "legacy") !== (state.room.generation ?? "legacy")
    )
      return state;
    if (playback.sequence <= state.room.sequence) {
      return state;
    }
    if (
      playback.mediaItemId !== state.room.currentMediaId ||
      (playback.mediaRun ?? 0) !== (state.room.mediaRun ?? 0)
    ) {
      return {
        ...state,
        fullSequence: state.fullSequence ?? state.room.sequence,
        pendingPlayback:
          newerPlayback(state.pendingPlayback, playback.sequence) ?? playback,
      };
    }
    return {
      fullSequence: state.fullSequence ?? state.room.sequence,
      pendingPlayback: newerPlayback(state.pendingPlayback, playback.sequence),
      room: {
        ...state.room,
        sequence: playback.sequence,
        playback: {
          status: playback.status,
          basePosition: playback.basePosition,
          baseTimestamp: playback.baseTimestamp,
          rate: playback.rate,
          updatedBy: playback.updatedBy,
          ...(playback.lastActionNonce
            ? { lastActionNonce: playback.lastActionNonce }
            : {}),
        },
      },
      deliveryVersion: state.deliveryVersion + 1,
    };
  }

  return state;
}
