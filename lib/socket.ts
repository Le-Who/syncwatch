import { io, Socket } from "socket.io-client";
import type { RoomEvent, RoomPresence } from "./room-events";
import type { CommandAcknowledgement } from "./room-command-contract";
import { commandNonceSchema } from "./command-nonce";
import type { PlaybackHealth } from "./types";

type RoomSocketEvent =
  | "connected"
  | "disconnected"
  | "session_upgraded"
  | "command_ack"
  | "clock_sync"
  | "error";

type Listener = (data?: any) => void;
type RoomEventListener = (event: RoomEvent) => void;

export class RoomSocketService {
  private socket: Socket | null = null;
  private listeners: Partial<Record<RoomSocketEvent, Set<Listener>>> = {};
  private readonly roomEventListeners = new Set<RoomEventListener>();
  private eventsBound = false;
  private activeRoomId: string | null = null;
  private snapshotRequest: { roomId: string; id: string } | null = null;
  private joinRequest: {
    roomId: string;
    nickname: string;
    participantId: string;
    id?: string;
    refreshed?: boolean;
  } | null = null;
  private sessionUpgrade: {
    roomId: string;
    sequence: number;
    token: string;
    nonce: string | null;
    retryTimer?: ReturnType<typeof setTimeout>;
  } | null = null;
  private sessionUpgradeTimeout: ReturnType<typeof setTimeout> | null = null;

  private pingInterval: NodeJS.Timeout | null = null;
  public commandQueue: any[] = [];
  public lastCommand: any = null;

  private latestParticipantId: string | null = null;

  private readonly handleConnect = () => {
    this.sendPendingJoin();
    this.emit("connected", { joining: Boolean(this.joinRequest) });
    this.syncClock();
  };

  private readonly handleConnectError = (error: Error) => {
    if (!this.socket?.active) this.emit("error", error);
  };

  private readonly handleDisconnect = () => {
    this.snapshotRequest = null;
    if (this.joinRequest) this.joinRequest.id = undefined;
    this.retireSessionUpgradeAttempt();
    this.emit("disconnected");
    if (this.pingInterval) clearInterval(this.pingInterval);
  };

  private readonly handleRoomState = (payload: any) => {
    if (payload.room?.id !== this.activeRoomId) return;
    const joined = Boolean(
      this.joinRequest?.id &&
      this.joinRequest.roomId === payload.room.id &&
      this.joinRequest.id === payload.snapshotRequestId,
    );
    const snapshot = Boolean(
      this.snapshotRequest &&
      this.snapshotRequest.roomId === payload.room.id &&
      this.snapshotRequest.id === payload.snapshotRequestId,
    );
    if (payload.snapshotRequestId && !joined && !snapshot) return;
    const authoritativeRecovery =
      snapshot || (joined && !this.joinRequest?.refreshed);
    if (joined) this.joinRequest = null;
    if (snapshot) {
      if (this.joinRequest) this.joinRequest.refreshed = true;
      this.snapshotRequest = null;
    }
    this.emitRoomEvent({
      type: "room_state",
      room: payload.room,
      serverTime: payload.serverTime,
      authoritativeRecovery,
    });
    if (joined) this.sendSessionUpgrade();
  };

  private readonly handlePlaybackUpdated = (payload: any) => {
    this.emitRoomEvent({
      type: "playback_updated",
      playback: payload.playback,
      serverTime: payload.serverTime,
    });
  };

  private readonly handleParticipantJoined = (
    participant: any,
    presence?: RoomPresence,
  ) => {
    this.emitRoomEvent({ type: "participant_joined", participant, presence });
  };

  private readonly handleParticipantReconnected = (
    participant: any,
    presence?: RoomPresence,
  ) => {
    this.emitRoomEvent({
      type: "participant_reconnected",
      participant,
      presence,
    });
  };

  private readonly handleParticipantDisconnected = (
    { participantId }: any,
    presence?: RoomPresence,
  ) => {
    this.emitRoomEvent({
      type: "participant_disconnected",
      participantId,
      presence,
    });
  };

  private readonly handleParticipantLeft = (
    { participantId, ownerId }: any,
    presence?: RoomPresence,
  ) => {
    this.emitRoomEvent({
      type: "participant_left",
      participantId,
      presence,
      ownerId: ownerId ?? null,
    });
  };

  private readonly handleParticipantHealth = (
    { participantId, health }: any,
    presence?: RoomPresence,
  ) => {
    this.emitRoomEvent({
      type: "participant_health",
      participantId,
      health,
      presence,
    });
  };

  private readonly handleSessionUpgraded = ({ participantId }: any) => {
    if (
      !this.socket?.connected ||
      !this.sessionUpgrade?.nonce ||
      this.sessionUpgrade.roomId !== this.activeRoomId ||
      participantId !== this.latestParticipantId
    )
      return;
    this.emit("session_upgraded", { participantId });
  };

  private readonly handleCommandAcknowledgement = (
    acknowledgement: CommandAcknowledgement,
  ) => {
    const upgrade = this.sessionUpgrade;
    const completesUpgrade = upgrade?.nonce === acknowledgement.nonce;
    if (
      completesUpgrade &&
      upgrade &&
      acknowledgement.status === "rejected" &&
      acknowledgement.code === "CONTENTION"
    ) {
      upgrade.retryTimer ??= setTimeout(() => {
        this.retireSessionUpgradeAttempt();
        this.sendSessionUpgrade();
      }, 500);
      return;
    }
    if (completesUpgrade) this.clearSessionUpgrade();
    this.emit("command_ack", acknowledgement);
    if (this.lastCommand?.nonce === acknowledgement.nonce)
      this.lastCommand = null;
    if (
      completesUpgrade &&
      acknowledgement.status === "applied" &&
      this.socket?.connected &&
      !this.joinRequest &&
      upgrade?.roomId === this.activeRoomId
    ) {
      while (this.commandQueue.length && this.socket.connected) {
        const command = this.commandQueue[0];
        if (command.roomId !== this.activeRoomId) {
          this.commandQueue.shift();
          continue;
        }
        const nonce = this.sendCommand(
          command.roomId,
          command.sequence,
          command.type,
          command.payload,
          undefined,
          command.nonce,
        );
        if (!nonce) break;
        this.commandQueue.shift();
      }
    }
  };

  private readonly handleError = (error: any) => {
    this.emit("error", error);
  };

  public on(event: RoomSocketEvent, callback: Listener) {
    const listeners = this.listeners[event] ?? new Set<Listener>();
    listeners.add(callback);
    this.listeners[event] = listeners;
  }

  public off(event: RoomSocketEvent, callback: Listener) {
    this.listeners[event]?.delete(callback);
  }

  public onRoomEvent(callback: RoomEventListener) {
    this.roomEventListeners.add(callback);
  }

  public offRoomEvent(callback: RoomEventListener) {
    this.roomEventListeners.delete(callback);
  }

  public emit(event: RoomSocketEvent, data?: any) {
    this.listeners[event]?.forEach((callback) => callback(data));
  }

  private emitRoomEvent(event: RoomEvent) {
    this.roomEventListeners.forEach((callback) => callback(event));
  }

  getSocket() {
    if (!this.socket) {
      this.socket = io({
        path: "/socket.io",
        autoConnect: false,
        withCredentials: true,
        reconnectionAttempts: Infinity,
        reconnectionDelay: 1000,
        reconnectionDelayMax: 5000,
        transports: ["polling", "websocket"],
        tryAllTransports: true,
      });
    }
    return this.socket;
  }

  private setEventsBound(bound: boolean) {
    const socket = this.socket;
    if (!socket || this.eventsBound === bound) return;
    const method = bound ? "on" : "off";
    socket[method]("connect", this.handleConnect);
    socket[method]("connect_error", this.handleConnectError);
    socket[method]("disconnect", this.handleDisconnect);
    socket[method]("room_state", this.handleRoomState);
    socket[method]("playback_updated", this.handlePlaybackUpdated);
    socket[method]("participant_joined", this.handleParticipantJoined);
    socket[method](
      "participant_reconnected",
      this.handleParticipantReconnected,
    );
    socket[method](
      "participant_disconnected",
      this.handleParticipantDisconnected,
    );
    socket[method]("participant_left", this.handleParticipantLeft);
    socket[method]("participant_health", this.handleParticipantHealth);
    socket[method]("session_upgraded", this.handleSessionUpgraded);
    socket[method]("command_ack", this.handleCommandAcknowledgement);
    socket[method]("error", this.handleError);
    this.eventsBound = bound;
  }

  public connect(roomId: string, nickname: string, pId: string) {
    this.latestParticipantId = pId;
    const socket = this.getSocket();
    this.setEventsBound(true);
    this.joinRoom(roomId, nickname, pId);
    if (!socket.connected) {
      socket.connect();
      this.sendPendingJoin();
    }
  }

  public joinRoom(roomId: string, nickname: string, participantId: string) {
    if (!this.socket) return;
    if (this.activeRoomId !== roomId) {
      this.commandQueue = [];
      this.lastCommand = null;
      this.clearSessionUpgrade();
    } else {
      this.retireSessionUpgradeAttempt();
    }
    this.activeRoomId = roomId;
    this.joinRequest = { roomId, nickname, participantId };
    this.sendPendingJoin();
  }

  private sendPendingJoin() {
    const request = this.joinRequest;
    if (!request || request.id || !this.socket?.connected) return;
    const { roomId, nickname, participantId } = request;
    request.id = crypto.randomUUID();
    request.refreshed = false;
    this.snapshotRequest = null;
    this.socket.emit("join_room", {
      roomId,
      nickname,
      participantId,
      snapshotRequestId: request.id,
    });
  }

  public requestRoomState(roomId: string) {
    if (!this.socket?.connected || roomId !== this.activeRoomId) return;
    this.snapshotRequest = { roomId, id: crypto.randomUUID() };
    this.socket.emit("request_room_state", {
      roomId,
      snapshotRequestId: this.snapshotRequest.id,
    });
  }

  public disconnect() {
    this.snapshotRequest = null;
    this.joinRequest = null;
    this.clearSessionUpgrade();
    this.activeRoomId = null;
    this.commandQueue = [];
    this.lastCommand = null;
    if (this.socket) {
      this.setEventsBound(false);
      this.socket.disconnect();
    }
    if (this.pingInterval) clearTimeout(this.pingInterval);
    this.emit("disconnected");
  }

  public sendCommand(
    roomId: string,
    sequence: number,
    type: string,
    payload?: any,
    participantId?: string | null,
    originalNonce?: string,
  ) {
    if (!this.socket || !this.socket.connected) return null;

    const suppliedNonce = originalNonce ?? payload?.nonce;
    const nonce = commandNonceSchema.safeParse(suppliedNonce).success
      ? suppliedNonce
      : crypto.randomUUID();
    const commandPayload =
      payload && typeof payload === "object" && "nonce" in payload
        ? { ...payload, nonce }
        : payload;

    this.lastCommand = {
      type,
      payload: commandPayload,
      roomId,
      sequence,
      nonce,
    };

    this.socket.emit("command", {
      roomId,
      nonce,
      clientSequence: sequence,
      command: { type, payload: commandPayload },
    });
    return nonce;
  }

  public sendParticipantHealth(health: PlaybackHealth) {
    if (!this.socket?.connected) return false;
    this.socket.emit("participant_health", { health });
    return true;
  }

  public isSessionUpgradePending(roomId: string) {
    return this.sessionUpgrade?.roomId === roomId;
  }

  public retainCommandForRecovery(roomId: string, nonce: string) {
    const command = this.lastCommand;
    if (
      !this.socket?.connected ||
      this.activeRoomId !== roomId ||
      !command ||
      command.roomId !== roomId ||
      command.nonce !== nonce
    )
      return false;
    if (
      !this.commandQueue.some(
        (queued) => queued.roomId === roomId && queued.nonce === nonce,
      )
    ) {
      this.commandQueue.push(command);
    }
    this.lastCommand = null;
    return true;
  }

  public upgradeSession(
    roomId: string,
    sequence: number,
    token: string,
    participantId = this.latestParticipantId,
  ) {
    if (roomId !== this.activeRoomId) return null;
    this.latestParticipantId = participantId;
    this.clearSessionUpgrade();
    this.sessionUpgrade = { roomId, sequence, token, nonce: null };
    this.sessionUpgradeTimeout = setTimeout(
      () => this.clearSessionUpgrade(),
      15_000,
    );
    return this.sendSessionUpgrade();
  }

  private clearSessionUpgrade() {
    if (this.sessionUpgradeTimeout) clearTimeout(this.sessionUpgradeTimeout);
    this.sessionUpgradeTimeout = null;
    this.retireSessionUpgradeAttempt();
    this.sessionUpgrade = null;
  }

  private retireSessionUpgradeAttempt() {
    const upgrade = this.sessionUpgrade;
    if (!upgrade) return;
    clearTimeout(upgrade.retryTimer);
    upgrade.retryTimer = undefined;
    upgrade.nonce = null;
  }

  private sendSessionUpgrade() {
    const upgrade = this.sessionUpgrade;
    if (
      !this.socket?.connected ||
      !upgrade ||
      upgrade.nonce ||
      this.joinRequest ||
      upgrade.roomId !== this.activeRoomId
    )
      return null;
    const nonce = crypto.randomUUID();
    upgrade.nonce = nonce;
    this.socket.emit("command", {
      roomId: upgrade.roomId,
      nonce,
      clientSequence: upgrade.sequence,
      command: { type: "upgrade_session", payload: { token: upgrade.token } },
    });
    return nonce;
  }

  private syncClock() {
    if (!this.socket) return;
    const socket = this.socket;
    let offsets: number[] = [];

    const doPing = () => {
      socket.emit(
        "ping_time",
        Date.now(),
        (serverTime: number, clientTime: number) => {
          const end = Date.now();
          const rtt = end - clientTime;
          const offset = serverTime - (end - rtt / 2);

          offsets.push(offset);
          if (offsets.length > 10) offsets.shift();

          const sorted = [...offsets].sort((a, b) => a - b);
          let sum = 0;
          let count = 0;
          const startIdx = sorted.length > 3 ? 1 : 0;
          const endIdx = sorted.length > 3 ? sorted.length - 1 : sorted.length;

          for (let i = startIdx; i < endIdx; i++) {
            sum += sorted[i];
            count++;
          }

          this.emit("clock_sync", { offset: sum / count });
        },
      );
    };

    let currentInterval = 1000;
    const scheduleNextPing = () => {
      if (!this.socket?.connected) return;
      doPing();
      currentInterval = Math.min(currentInterval * 1.5, 30000);
      this.pingInterval = setTimeout(scheduleNextPing, currentInterval) as any;
    };

    if (this.pingInterval) clearTimeout(this.pingInterval as any);
    scheduleNextPing();
  }
}

export const roomSocketService = new RoomSocketService();
