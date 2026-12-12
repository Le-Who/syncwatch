import type { RoomState } from "./types";

interface ParticipantPermissions {
  canAddPlaylist: boolean;
  canEditPlaylist: boolean;
  canControlPlayback: boolean;
  canManageRoom: boolean;
  isOwner: boolean;
  isOwnerOrMod: boolean;
  isLeader: boolean;
  hasActiveLeader: boolean;
}

export function getParticipantPermissions(
  room: RoomState,
  participantId: string,
): ParticipantPermissions {
  const participant = Object.hasOwn(room.participants, participantId)
    ? room.participants[participantId]
    : undefined;
  const isOwner = participant?.role === "owner";
  const isOwnerOrMod = isOwner || participant?.role === "moderator";
  const hasActiveLeader = Boolean(
    room.leaderId && Object.hasOwn(room.participants, room.leaderId),
  );
  const isLeader = hasActiveLeader && room.leaderId === participantId;
  const canControlPlayback = Boolean(
    participant && (!hasActiveLeader || isLeader || isOwnerOrMod),
  );

  return {
    canAddPlaylist: Boolean(participant),
    canEditPlaylist: isOwnerOrMod,
    canControlPlayback,
    canManageRoom: isOwnerOrMod,
    isOwner,
    isOwnerOrMod,
    isLeader,
    hasActiveLeader,
  };
}
