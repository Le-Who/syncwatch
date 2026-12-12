import { create } from "zustand";
import { persist } from "zustand/middleware";
import { roomSocketService } from "./socket";
import { toast } from "sonner";
import type {
  CanonicalPlayback,
  PresenceEvent,
  RoomEvent,
} from "./room-events";
import type { PlaybackHealth, RoomState } from "./types";
import type { CommandAcknowledgement } from "./room-command-contract";
import { reduceCanonicalRoomEvent } from "./room-event-reducer";

interface LocalSettingsState {
  volume: number;
  muted: boolean;
  theaterMode: boolean;
  setVolume: (v: number) => void;
  setMuted: (m: boolean) => void;
  toggleTheaterMode: () => void;
}

export const useSettingsStore = create<LocalSettingsState>()(
  persist(
    (set) => ({
      volume: 0.5,
      muted: true,
      theaterMode: false,
      setVolume: (volume) =>
        set({ volume: Math.min(1, Math.max(0, Number(volume) || 0)) }),
      setMuted: (muted) => set({ muted }),
      toggleTheaterMode: () =>
        set((state) => ({ theaterMode: !state.theaterMode })),
    }),
    { name: "syncwatch-settings" },
  ),
);

let refresh:
  | {
      requested: number;
      latest: number;
      recheck: boolean;
      timer: ReturnType<typeof setTimeout>;
    }
  | undefined;
let connectionAttempt = 0;

interface AppState {
  room: RoomState | null;
  joinError: string | null;
  serverClockOffset: number;
  isConnected: boolean;
  isSleeping: boolean;
  connectionEpoch: number;
  connectionDeliveryFloor: number;
  participantId: string | null;
  nickname: string;
  commandSequence: number;
  canonicalDeliveryVersion: number;
  fullRoomSequence?: number;
  presenceVersion?: number;
  pendingPlayback?: CanonicalPlayback;
  clockSyncReady: boolean;
  occRollbackTick: number;
  isResyncing: boolean;
  lastCommandAcknowledgement: CommandAcknowledgement | null;
  commandError: string | null;
  resyncSession: () => Promise<void>;
  setNickname: (name: string) => void;
  setLocalPlaybackHealth: (health: PlaybackHealth) => void;
  connect: (roomId: string, nickname: string) => Promise<boolean | null>;
  disconnect: () => void;
  suspendConnection: () => void;
  sendCommand: (type: string, payload?: any) => void;
  triggerOccRollback: () => void;
  init: () => void;
}

function assertNever(value: never): never {
  throw new Error(`Unhandled room event: ${JSON.stringify(value)}`);
}

function handleConnected(transport?: { joining: boolean }) {
  if (useStore.getState().isConnected) return;
  useStore.setState({ isConnected: true });
  const state = useStore.getState();
  if (!transport?.joining && state.room && state.participantId) {
    roomSocketService.joinRoom(
      state.room.id,
      state.room.participants[state.participantId]?.nickname || "User",
      state.participantId,
    );
  }
}

function handleDisconnected() {
  const state = useStore.getState();
  if (!state.isConnected) return;
  useStore.setState({
    isConnected: false,
    connectionEpoch: state.connectionEpoch + 1,
    connectionDeliveryFloor: state.canonicalDeliveryVersion,
  });
  clearRoomRefresh();
}

function handleClockSync({ offset }: { offset: number }) {
  useStore.setState({ serverClockOffset: offset });
}

function handleSessionUpgraded({ participantId }: { participantId: string }) {
  useStore.setState({ participantId });
  if (typeof window !== "undefined") {
    localStorage.setItem("participantId", participantId);
  }
}

function clearRoomRefresh() {
  if (refresh) clearTimeout(refresh.timer);
  refresh = undefined;
}

function requestRoomRefresh(roomId: string, sequence = 0) {
  if (!useStore.getState().isConnected) return;
  if (refresh) {
    if (!sequence) refresh.recheck = true;
    refresh.latest = Math.max(refresh.latest, sequence);
    return;
  }
  refresh = {
    requested: sequence,
    latest: sequence,
    recheck: false,
    timer: setTimeout(() => {
      const target = refresh?.latest;
      clearRoomRefresh();
      if (useStore.getState().room?.id === roomId)
        requestRoomRefresh(roomId, target);
    }, 15_000),
  };
  roomSocketService.requestRoomState(roomId);
}

function handleCommandAcknowledgement(acknowledgement: CommandAcknowledgement) {
  const message =
    acknowledgement.status === "rejected"
      ? acknowledgement.message || "This action could not be applied."
      : null;
  useStore.setState({
    lastCommandAcknowledgement: acknowledgement,
    commandError: message,
  });
  if (message) toast.error(message);

  const state = useStore.getState();
  if (
    acknowledgement.status === "rejected" &&
    (acknowledgement.code === "NOT_JOINED" ||
      acknowledgement.code === "NOT_PARTICIPANT") &&
    state.isConnected &&
    state.room &&
    state.participantId &&
    roomSocketService.retainCommandForRecovery(
      state.room.id,
      acknowledgement.nonce,
    )
  ) {
    if (
      !state.isResyncing &&
      !roomSocketService.isSessionUpgradePending(state.room.id)
    ) {
      roomSocketService.joinRoom(
        state.room.id,
        state.room.participants[state.participantId]?.nickname ||
          state.nickname ||
          "User",
        state.participantId,
      );
      void state.resyncSession();
    }
    return;
  }
  if (
    acknowledgement.status === "rejected" &&
    (acknowledgement.code === "NOT_JOINED" ||
      acknowledgement.code === "NOT_PARTICIPANT")
  )
    return;
  if (
    acknowledgement.status === "rejected" &&
    acknowledgement.code !== "RATE_LIMITED" &&
    state.room &&
    state.participantId
  ) {
    requestRoomRefresh(state.room.id);
  }
}

function legacyRoster(
  room: RoomState,
  event: PresenceEvent,
  self: string | null,
) {
  const participants = { ...room.participants };
  let leaderId = room.leaderId;
  switch (event.type) {
    case "participant_joined":
    case "participant_reconnected":
      participants[event.participant.id] = event.participant;
      break;
    case "participant_left":
      delete participants[event.participantId];
      if (leaderId === event.participantId) leaderId = null;
      if (event.ownerId) {
        for (const [id, member] of Object.entries(participants)) {
          if (id === event.ownerId)
            participants[id] = { ...member, role: "owner" };
          else if (member.role === "owner")
            participants[id] = { ...member, role: "viewer" };
        }
      }
      break;
    case "participant_disconnected":
    case "participant_health": {
      const member = participants[event.participantId];
      if (
        !member ||
        (event.type === "participant_disconnected" &&
          event.participantId === self)
      )
        return;
      participants[event.participantId] =
        event.type === "participant_health"
          ? { ...member, playbackHealth: event.health }
          : { ...member, connection: "reconnecting", disconnected: true };
      break;
    }
    default:
      return assertNever(event);
  }
  return { participants, leaderId };
}

function applyPresence(state: AppState, event: PresenceEvent) {
  const { room, participantId } = state;
  if (!room) return;
  const { presence } = event;
  if (presence && presence.id !== room.id) return;
  const generation = room.generation ?? "legacy";
  const legacy = generation === "legacy" && state.presenceVersion === undefined;
  if (presence ? presence.generation !== generation : !legacy) {
    requestRoomRefresh(room.id);
    return;
  }
  if (presence && presence.version <= (state.presenceVersion ?? room.version))
    return;
  const roster = presence ?? legacyRoster(room, event, participantId);
  if (!roster) return;
  const { participants, leaderId } = roster;
  if (
    event.type === "participant_joined" &&
    event.participant.id !== participantId
  ) {
    toast(`${event.participant.nickname || "Someone"} joined`, {
      icon: "👋",
      duration: 3000,
    });
  }
  if (
    event.type === "participant_left" &&
    event.participantId !== participantId
  ) {
    const departed = room.participants[event.participantId];
    if (departed && !Object.hasOwn(participants, event.participantId)) {
      toast(`${departed.nickname || "Someone"} left`, {
        icon: "🚪",
        duration: 3000,
      });
    }
  }
  useStore.setState({
    room: { ...room, participants, leaderId },
    presenceVersion: presence?.version,
  });
  if (presence && presence.sequence > room.sequence)
    requestRoomRefresh(room.id, presence.sequence);
}

function handleRoomEvent(event: RoomEvent) {
  const state = useStore.getState();

  switch (event.type) {
    case "room_state": {
      const pending = state.room?.id === event.room.id ? refresh : undefined;
      let newOffset = state.serverClockOffset;
      if (!state.clockSyncReady) {
        newOffset = event.serverTime - Date.now();
      }
      const reduced = reduceCanonicalRoomEvent(
        {
          room: state.room ?? event.room,
          deliveryVersion: state.canonicalDeliveryVersion,
          fullSequence: state.fullRoomSequence,
          pendingPlayback: state.pendingPlayback,
        },
        event,
      );
      const previous = state.room;
      const sameGeneration =
        previous &&
        previous.id === reduced.room.id &&
        (previous.generation ?? "legacy") ===
          (reduced.room.generation ?? "legacy");
      const presenceVersion =
        sameGeneration && state.presenceVersion !== undefined
          ? Math.max(state.presenceVersion, reduced.room.version)
          : undefined;
      const keepPresence =
        previous &&
        presenceVersion !== undefined &&
        presenceVersion > reduced.room.version;
      useStore.setState({
        room: keepPresence
          ? {
              ...reduced.room,
              participants: previous.participants,
              leaderId: previous.leaderId,
            }
          : reduced.room,
        presenceVersion,
        serverClockOffset: newOffset,
        commandSequence:
          previous && !sameGeneration
            ? reduced.room.sequence
            : Math.max(state.commandSequence, reduced.room.sequence),
        clockSyncReady: true,
        canonicalDeliveryVersion: reduced.deliveryVersion,
        fullRoomSequence: reduced.fullSequence,
        pendingPlayback: reduced.pendingPlayback,
      });
      if (pending) {
        const behind =
          pending.latest > (reduced.fullSequence ?? reduced.room.sequence);
        const recheck =
          pending.recheck || (behind && pending.latest > pending.requested);
        if (
          !sameGeneration ||
          (!behind &&
            !pending.recheck &&
            (pending.latest || event.authoritativeRecovery))
        ) {
          clearRoomRefresh();
        } else if (event.authoritativeRecovery && recheck) {
          clearRoomRefresh();
          requestRoomRefresh(reduced.room.id, pending.latest);
        }
      }
      return;
    }
    case "playback_updated": {
      if (!state.room) return;
      const reduced = reduceCanonicalRoomEvent(
        {
          room: state.room,
          deliveryVersion: state.canonicalDeliveryVersion,
          fullSequence: state.fullRoomSequence,
          pendingPlayback: state.pendingPlayback,
        },
        event,
      );
      useStore.setState({
        room: reduced.room,
        canonicalDeliveryVersion: reduced.deliveryVersion,
        fullRoomSequence: reduced.fullSequence,
        pendingPlayback: reduced.pendingPlayback,
      });
      if (reduced.pendingPlayback)
        requestRoomRefresh(state.room.id, reduced.pendingPlayback.sequence);
      else if (reduced.room.sequence > state.room.sequence + 1)
        requestRoomRefresh(state.room.id, reduced.room.sequence);
      return;
    }
    default:
      return applyPresence(state, event);
  }
}

function handleSocketError(error: any) {
  const state = useStore.getState();
  const message = error.message || "An error occurred";
  if (message === "VERSION_CONFLICT") {
    state.triggerOccRollback();
    return;
  }
  if (!state.room) {
    state.disconnect();
    useStore.setState({ joinError: message });
    return;
  }
  if (state.commandError === message) return;

  if (
    !message.includes("Too many") &&
    !message.includes("Rate limit") &&
    !message.includes("Guest commands blocked")
  ) {
    toast.error(message);
  }

  if (message.includes("Unauthorized") || message.includes("Guest")) {
    if (
      roomSocketService.lastCommand &&
      !roomSocketService.commandQueue.includes(roomSocketService.lastCommand)
    ) {
      roomSocketService.commandQueue.push(roomSocketService.lastCommand);
      roomSocketService.lastCommand = null;
    }
    void state.resyncSession();
  }
}

export const useStore = create<AppState>((set, get) => ({
  room: null,
  joinError: null,
  serverClockOffset: 0,
  isConnected: false,
  isSleeping: false,
  connectionEpoch: 0,
  connectionDeliveryFloor: 0,
  participantId: null,
  nickname: "",
  commandSequence: 1,
  canonicalDeliveryVersion: 0,
  clockSyncReady: false,
  occRollbackTick: 0,
  isResyncing: false,
  lastCommandAcknowledgement: null,
  commandError: null,
  triggerOccRollback: () =>
    set((state) => ({ occRollbackTick: state.occRollbackTick + 1 })),
  resyncSession: async () => {
    const state = get();
    if (
      state.isResyncing ||
      !state.room ||
      !state.isConnected ||
      typeof window === "undefined" ||
      roomSocketService.isSessionUpgradePending(state.room.id)
    )
      return;
    set({ isResyncing: true });
    const attempt = connectionAttempt;
    const roomId = state.room.id;
    const generation = state.room.generation;
    const isCurrentSession = () =>
      connectionAttempt === attempt &&
      get().isConnected &&
      get().connectionEpoch === state.connectionEpoch &&
      get().room?.id === roomId &&
      get().room?.generation === generation;
    const controller = new AbortController();
    let rejectCancellation!: (error: Error) => void;
    const cancellation = new Promise<never>((_, reject) => {
      rejectCancellation = reject;
    });
    const cancel = () => {
      clearTimeout(deadline);
      controller.abort();
      rejectCancellation(new Error("Session recovery cancelled"));
    };
    const deadline = setTimeout(cancel, 15_000);
    const unsubscribe = useStore.subscribe(() => {
      if (!isCurrentSession()) cancel();
    });
    try {
      const data = await Promise.race([
        (async () => {
          const query = new URLSearchParams({ upgradeRoom: roomId });
          const res = await fetch(`/api/auth/session?${query}`, {
            method: "POST",
            signal: controller.signal,
          });
          return res.ok ? await res.json() : null;
        })(),
        cancellation,
      ]);
      if (
        !isCurrentSession() ||
        typeof data?.participantId !== "string" ||
        !data.participantId ||
        typeof data.token !== "string" ||
        !data.token
      ) {
        return;
      }
      set({ participantId: data.participantId });
      localStorage.setItem("participantId", data.participantId);
      roomSocketService.upgradeSession(
        roomId,
        get().commandSequence + 1,
        data.token,
        data.participantId,
      );
    } catch (e) {
      if (!controller.signal.aborted)
        console.warn("Failed to resync session", e);
    } finally {
      clearTimeout(deadline);
      unsubscribe();
      set({ isResyncing: false });
    }
  },
  init: () => {
    if (typeof window !== "undefined") {
      const storedName = localStorage.getItem("nickname") || "";
      const storedId =
        localStorage.getItem("participantId") || crypto.randomUUID();
      localStorage.removeItem("sessionToken");
      localStorage.setItem("participantId", storedId);
      set({
        nickname: storedName,
        participantId: storedId,
      });

      if (process.env.NODE_ENV !== "production") {
        (window as any).useRoomStore = { getState: get, setState: set };
        (window as any).__roomSocketService = roomSocketService;
      }

      roomSocketService.on("connected", handleConnected);
      roomSocketService.on("disconnected", handleDisconnected);
      roomSocketService.on("clock_sync", handleClockSync);
      roomSocketService.on("session_upgraded", handleSessionUpgraded);
      roomSocketService.on("command_ack", handleCommandAcknowledgement);
      roomSocketService.on("error", handleSocketError);
      roomSocketService.onRoomEvent(handleRoomEvent);
    }
  },
  setNickname: (name: string) => {
    if (typeof window !== "undefined") {
      localStorage.setItem("nickname", name);
    }
    set({ nickname: name });
    const { isConnected, room } = get();
    if (isConnected && room) {
      get().sendCommand("update_nickname", { nickname: name });
    }
  },
  setLocalPlaybackHealth: (health: PlaybackHealth) => {
    const state = get();
    if (!state.room || !state.participantId) return;
    const participant = state.room.participants[state.participantId];
    if (!participant || participant.playbackHealth === health) return;
    set({
      room: {
        ...state.room,
        participants: {
          ...state.room.participants,
          [state.participantId]: { ...participant, playbackHealth: health },
        },
      },
    });
  },
  connect: async (roomId: string, nickname: string) => {
    const attempt = ++connectionAttempt;
    set({ isSleeping: false, joinError: null });
    let pId = get().participantId;
    if (!pId && typeof window !== "undefined") {
      pId = localStorage.getItem("participantId") || crypto.randomUUID();
      localStorage.setItem("participantId", pId);
      set({ participantId: pId });
    }

    try {
      const res = await fetch("/api/auth/session", {
        method: "POST",
      });
      if (attempt !== connectionAttempt) return null;
      if (!res.ok) {
        toast.error("Handshake failed. Features may be restricted.");
        return false;
      }
      const data = await res.json();
      if (attempt !== connectionAttempt) return null;
      if (typeof data.participantId !== "string" || !data.participantId) {
        toast.error("Handshake failed. Features may be restricted.");
        return false;
      }
      const serverParticipantId = data.participantId;
      const state = get();
      const needsLiveUpgrade =
        state.isConnected &&
        state.room?.id === roomId &&
        (serverParticipantId !== state.participantId ||
          roomSocketService.commandQueue.some(
            (command) => command.roomId === roomId,
          ));
      set({ participantId: serverParticipantId });
      if (typeof window !== "undefined") {
        localStorage.setItem("participantId", serverParticipantId);
      }
      roomSocketService.connect(roomId, nickname, serverParticipantId);
      if (needsLiveUpgrade) void get().resyncSession();
      return true;
    } catch (err) {
      if (attempt !== connectionAttempt) return null;
      console.warn("Could not establish secure session", err);
      roomSocketService.connect(roomId, nickname, pId as string);
      return true;
    }
  },
  disconnect: () => {
    connectionAttempt += 1;
    clearRoomRefresh();
    roomSocketService.disconnect();
    set({
      isConnected: false,
      isSleeping: false,
      room: null,
      joinError: null,
      fullRoomSequence: undefined,
      presenceVersion: undefined,
      pendingPlayback: undefined,
    });
  },
  suspendConnection: () => {
    connectionAttempt += 1;
    clearRoomRefresh();
    set({ isSleeping: true });
    roomSocketService.disconnect();
    set({ isConnected: false });
  },
  sendCommand: (type: string, payload?: any) => {
    const state = get();
    if (!state.room) return;

    set((s) => ({
      commandSequence: s.commandSequence + 1,
    }));

    const newSequence = get().commandSequence;

    roomSocketService.sendCommand(
      state.room.id,
      newSequence,
      type,
      [
        "play",
        "pause",
        "seek",
        "update_rate",
        "sync_correction",
        "next",
        "video_ended",
      ].includes(type)
        ? {
            ...payload,
            mediaRun: state.room.mediaRun ?? 0,
            roomGeneration: state.room.generation ?? "legacy",
          }
        : payload,
      state.participantId,
    );
  },
}));
