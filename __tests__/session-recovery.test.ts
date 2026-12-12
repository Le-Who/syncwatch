import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  it,
  vi,
} from "vitest";
import { useStore } from "../lib/store";
import { roomSocketService } from "../lib/socket";
import { participant, roomWithParticipants } from "./helpers/room-fixtures";
import type {
  CommandAcknowledgement,
  RoomCommandEnvelope,
} from "../lib/room-command-contract";
import { InMemoryRoomRepository } from "../lib/room-repository";
import { RoomCommandService } from "../lib/room-command-service";
import { RoomEventBus } from "../lib/room-event-bus";
import {
  joinParticipant,
  markParticipantDisconnected,
  removeParticipantAfterGrace,
} from "../lib/participant-lifecycle";
import {
  emitRoomEventToSocketIo,
  roomPresence,
  type RoomEvent,
  type RoomPresence,
} from "../lib/room-events";
import { sanitizeRoom } from "../lib/types";
import { COMMAND_REJECTION_MESSAGES } from "../lib/room-command-service";

const transport = vi.hoisted(() => {
  type Handler = (data?: any, presence?: RoomPresence) => void;
  const handlers = new Map<string, Set<Handler>>();
  const sent: Array<{ event: string; data: any }> = [];
  return {
    connected: true,
    active: true,
    sent,
    on(event: string, handler: Handler) {
      const listeners = handlers.get(event) ?? new Set();
      listeners.add(handler);
      handlers.set(event, listeners);
    },
    off(event: string, handler: Handler) {
      handlers.get(event)?.delete(handler);
    },
    emit(event: string, data: any) {
      sent.push({ event, data: structuredClone(data) });
    },
    connect() {
      this.connected = true;
    },
    disconnect() {
      this.connected = false;
    },
    receive(event: string, data?: any, presence?: RoomPresence) {
      if (event === "disconnect") this.connected = false;
      if (event === "connect") this.connected = true;
      for (const handler of handlers.get(event) ?? []) handler(data, presence);
    },
  };
});
vi.mock("socket.io-client", () => ({ io: () => transport }));

function commands(type?: string): RoomCommandEnvelope[] {
  return transport.sent
    .filter(
      ({ event, data }) =>
        event === "command" && (!type || data.command.type === type),
    )
    .map(({ data }) => data);
}

function acknowledge(ack: CommandAcknowledgement) {
  transport.receive("command_ack", ack);
  if (ack.status === "rejected")
    transport.receive("error", { message: ack.message });
}

function finishJoin(room = useStore.getState().room!) {
  const join = transport.sent
    .filter(({ event }) => event === "join_room")
    .at(-1)!.data;
  transport.receive("room_state", {
    room,
    serverTime: Date.now(),
    snapshotRequestId: join.snapshotRequestId,
  });
}

function queueSeek() {
  useStore.getState().sendCommand("seek", { position: 42 });
  const original = commands("seek").at(-1)!;
  roomSocketService.commandQueue.push(roomSocketService.lastCommand);
  roomSocketService.lastCommand = null;
  transport.sent.length = 0;
  return original;
}

function authResponse(participantId = "p0") {
  return new Response(
    JSON.stringify({ participantId, token: "renewed-session" }),
    {
      status: 200,
      headers: { "Content-Type": "application/json" },
    },
  );
}

beforeAll(() => useStore.getState().init());
beforeEach(() => {
  vi.useFakeTimers();
  transport.active = true;
  roomSocketService.disconnect();
  roomSocketService.commandQueue = [];
  roomSocketService.lastCommand = null;
  localStorage.clear();
  const room = {
    ...roomWithParticipants(2),
    generation: "room-lifetime",
    mediaRun: 7,
  };
  useStore.setState({
    room,
    isConnected: true,
    participantId: "p0",
    isResyncing: false,
    commandSequence: 10,
    canonicalDeliveryVersion: 0,
    fullRoomSequence: undefined,
    presenceVersion: undefined,
    pendingPlayback: undefined,
    commandError: null,
    lastCommandAcknowledgement: null,
  });
  roomSocketService.connect(room.id, "p0", "p0");
  finishJoin();
  transport.sent.length = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => authResponse()),
  );
});
afterEach(() => {
  roomSocketService.disconnect();
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
afterAll(() => roomSocketService.disconnect());

it("retires an emitted upgrade when another join for the same room begins", async () => {
  const original = queueSeek();
  await useStore.getState().resyncSession();
  const retiredUpgrade = commands("upgrade_session")[0];
  roomSocketService.joinRoom(original.roomId, "p0", "p0");
  acknowledge({ nonce: retiredUpgrade.nonce, status: "applied" });
  expect(commands("seek")).toEqual([]);
  expect(roomSocketService.commandQueue).toHaveLength(1);
  expect(commands("upgrade_session")).toHaveLength(1);
  finishJoin();
  const upgrade = commands("upgrade_session").at(-1)!;
  expect(upgrade.nonce).not.toBe(retiredUpgrade.nonce);
  acknowledge({ nonce: retiredUpgrade.nonce, status: "applied" });
  expect(commands("seek")).toEqual([]);
  acknowledge({ nonce: upgrade.nonce, status: "applied" });
  expect(commands("seek")).toEqual([original]);
});

it.each(["NOT_JOINED", "NOT_PARTICIPANT"] as const)(
  "recovers a real %s ACK/error pair with one rejoin, auth and upgrade before applying the intended seek once",
  async (code) => {
    const clientRoom = useStore.getState().room!;
    const serverRoom = {
      ...clientRoom,
      participants: code === "NOT_PARTICIPANT" ? {} : clientRoom.participants,
    };
    const repository = new InMemoryRoomRepository([serverRoom]);
    const service = new RoomCommandService({
      repository,
      eventBus: new RoomEventBus(() => {}),
    });
    const context = {
      currentRoomId: code === "NOT_JOINED" ? null : clientRoom.id,
      currentParticipantId: "p0",
    };
    let resolveAuth!: (response: Response) => void;
    let authRequests = 0;
    vi.stubGlobal("fetch", () => {
      authRequests++;
      return new Promise<Response>((resolve) => {
        resolveAuth = resolve;
      });
    });
    useStore.getState().sendCommand("seek", { position: 31 });
    const original = commands("seek")[0];
    const rejection = await service.execute(context, original);
    expect(rejection).toMatchObject({
      nonce: original.nonce,
      status: "rejected",
      code,
    });
    acknowledge(rejection);
    acknowledge(rejection);
    expect(
      transport.sent.filter(({ event }) => event === "request_room_state"),
    ).toEqual([]);
    expect(
      transport.sent.filter(({ event }) => event === "join_room"),
    ).toHaveLength(1);
    expect(authRequests).toBe(1);
    expect(roomSocketService.commandQueue).toHaveLength(1);
    expect(commands("seek")).toEqual([original]);
    resolveAuth(authResponse());
    await vi.advanceTimersByTimeAsync(0);
    expect(commands("upgrade_session")).toEqual([]);
    const beforeJoin = (await repository.get(clientRoom.id))!;
    const joined = joinParticipant(
      beforeJoin,
      clientRoom.participants.p0,
      Date.now(),
      "recovered-socket",
    );
    expect(
      await repository.compareAndSet(clientRoom.id, beforeJoin.version, joined),
    ).toBe(true);
    context.currentRoomId = clientRoom.id;
    finishJoin(joined);
    const upgrade = commands("upgrade_session")[0];
    expect(upgrade).toBeDefined();
    transport.receive("session_upgraded", { participantId: "p0" });
    acknowledge({ nonce: upgrade.nonce, status: "applied" });
    expect(commands("seek")).toEqual([original, original]);
    const applied = await service.execute(context, commands("seek")[1]);
    expect(applied).toMatchObject({ nonce: original.nonce, status: "applied" });
    acknowledge(applied);
    const result = (await repository.get(clientRoom.id))!;
    expect(result.playback.basePosition).toBe(31);
    expect(result.sequence).toBe(joined.sequence + 1);
    expect(result.processedCommandNonces).toEqual([original.nonce]);
    expect(authRequests).toBe(1);
    expect(commands("upgrade_session")).toHaveLength(1);
    expect(
      transport.sent.filter(({ event }) => event === "join_room"),
    ).toHaveLength(1);
    expect(roomSocketService.commandQueue).toEqual([]);
  },
);

it("keeps membership rejoin correlation when duplicate rejection pairs precede a replaced room generation", async () => {
  const originalRoom = {
    ...useStore.getState().room!,
    sequence: 100,
    version: 100,
  };
  useStore.setState({ room: originalRoom, commandSequence: 100 });
  const repository = new InMemoryRoomRepository([originalRoom]);
  const service = new RoomCommandService({
    repository,
    eventBus: new RoomEventBus(() => {}),
  });
  useStore.getState().sendCommand("seek", { position: 31 });
  const original = commands("seek")[0];
  const rejection = await service.execute(
    { currentRoomId: null, currentParticipantId: "p0" },
    original,
  );
  acknowledge(rejection);
  acknowledge(rejection);
  await vi.advanceTimersByTimeAsync(0);
  const replacement = {
    ...originalRoom,
    generation: "replacement-lifetime",
    sequence: 12,
    version: 12,
  };
  await repository.expire(originalRoom.id, 0);
  expect(await repository.compareAndSet(originalRoom.id, 0, replacement)).toBe(
    true,
  );
  finishJoin(replacement);
  expect(useStore.getState().room?.generation).toBe("replacement-lifetime");
  expect(useStore.getState().room?.sequence).toBe(12);
  expect(useStore.getState().commandSequence).toBe(12);
  const upgrade = commands("upgrade_session")[0];
  acknowledge({ nonce: upgrade.nonce, status: "applied" });
  expect(commands("seek")).toEqual([original, original]);
  const stale = await service.execute(
    { currentRoomId: replacement.id, currentParticipantId: "p0" },
    commands("seek")[1],
  );
  expect(stale).toMatchObject({
    nonce: original.nonce,
    status: "rejected",
    code: "STALE_MEDIA",
  });
  acknowledge(stale);
  expect(await repository.get(replacement.id)).toEqual(replacement);
  expect(commands("upgrade_session")).toHaveLength(1);
});

it.each(["NOT_PERMITTED", "RATE_LIMITED", "STALE_MEDIA"] as const)(
  "does not authorize or replay a %s command rejection",
  async (code) => {
    let authRequests = 0;
    vi.stubGlobal("fetch", async () => {
      authRequests++;
      return authResponse();
    });
    useStore.getState().sendCommand("seek", { position: 31 });
    const original = commands("seek")[0];
    acknowledge({
      nonce: original.nonce,
      status: "rejected",
      code,
      message: COMMAND_REJECTION_MESSAGES[code],
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(authRequests).toBe(0);
    expect(commands()).toEqual([original]);
    expect(roomSocketService.commandQueue).toEqual([]);
    expect(transport.sent.filter(({ event }) => event === "join_room")).toEqual(
      [],
    );
  },
);

it("does not loop authorization or rejoin when the current upgrade is rejected for missing membership", async () => {
  queueSeek();
  let authRequests = 0;
  vi.stubGlobal("fetch", async () => {
    authRequests++;
    return authResponse();
  });
  await useStore.getState().resyncSession();
  const upgrade = commands("upgrade_session")[0];
  acknowledge({
    nonce: upgrade.nonce,
    status: "rejected",
    code: "NOT_JOINED",
    message: COMMAND_REJECTION_MESSAGES.NOT_JOINED,
  });
  await vi.advanceTimersByTimeAsync(0);
  expect(authRequests).toBe(1);
  expect(commands("upgrade_session")).toHaveLength(1);
  expect(commands("seek")).toEqual([]);
  expect(roomSocketService.commandQueue).toHaveLength(1);
  expect(transport.sent.filter(({ event }) => event === "join_room")).toEqual(
    [],
  );
});

it.each(["unrelated-nonce", "inactive-room"])(
  "ignores a membership rejection for %s",
  async (kind) => {
    useStore.getState().sendCommand("seek", { position: 31 });
    const original = commands("seek")[0];
    if (kind === "inactive-room") {
      roomSocketService.connect("other-room", "Other", "p0");
      useStore.getState().sendCommand("seek", { position: 32 });
    }
    let authRequests = 0;
    vi.stubGlobal("fetch", async () => {
      authRequests++;
      return authResponse();
    });
    const nonce =
      kind === "unrelated-nonce"
        ? "unrelated-command"
        : commands("seek").at(-1)!.nonce;
    const joinsBefore = transport.sent.filter(
      ({ event }) => event === "join_room",
    ).length;
    acknowledge({
      nonce,
      status: "rejected",
      code: "NOT_PARTICIPANT",
      message: COMMAND_REJECTION_MESSAGES.NOT_PARTICIPANT,
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(authRequests).toBe(0);
    expect(
      transport.sent.filter(({ event }) => event === "join_room"),
    ).toHaveLength(joinsBefore);
    expect(roomSocketService.commandQueue).toEqual([]);
    expect(commands("seek")[0]).toEqual(original);
  },
);

it("ignores a late membership rejection after the command already received its terminal acknowledgement", async () => {
  useStore.getState().sendCommand("seek", { position: 31 });
  const original = commands("seek")[0];
  acknowledge({ nonce: original.nonce, status: "applied" });
  let authRequests = 0;
  vi.stubGlobal("fetch", async () => {
    authRequests++;
    return authResponse();
  });
  acknowledge({
    nonce: original.nonce,
    status: "rejected",
    code: "NOT_PARTICIPANT",
    message: COMMAND_REJECTION_MESSAGES.NOT_PARTICIPANT,
  });
  await vi.advanceTimersByTimeAsync(0);
  expect(authRequests).toBe(0);
  expect(transport.sent.filter(({ event }) => event === "join_room")).toEqual(
    [],
  );
  expect(roomSocketService.commandQueue).toEqual([]);
});

it("recovers an unauthorized command through real store error handlers and the renewed identity", async () => {
  useStore.getState().sendCommand("seek", { position: 23 });
  const original = commands("seek")[0];
  let resolveAuth!: (response: Response) => void;
  vi.stubGlobal(
    "fetch",
    () =>
      new Promise<Response>((resolve) => {
        resolveAuth = resolve;
      }),
  );
  transport.receive("error", { message: "Guest commands blocked" });
  transport.receive("error", { message: "Guest commands blocked" });
  expect(roomSocketService.commandQueue).toHaveLength(1);
  expect(useStore.getState().isResyncing).toBe(true);
  expect(commands("seek")).toEqual([original]);
  resolveAuth(authResponse("renewed-participant"));
  await vi.advanceTimersByTimeAsync(0);
  const upgrade = commands("upgrade_session")[0];
  transport.receive("session_upgraded", {
    participantId: "renewed-participant",
  });
  transport.receive("command_ack", { nonce: upgrade.nonce, status: "applied" });
  expect(commands("seek")).toEqual([original, original]);
  expect(roomSocketService.commandQueue).toEqual([]);
  expect(useStore.getState().participantId).toBe("renewed-participant");
  expect(localStorage.getItem("participantId")).toBe("renewed-participant");
});

it("waits for the current upgrade acknowledgement even when authorization takes more than 600ms", async () => {
  queueSeek();
  await useStore.getState().resyncSession();
  const upgrade = commands("upgrade_session")[0];
  expect(upgrade).toBeDefined();
  await vi.advanceTimersByTimeAsync(5000);
  expect(commands("seek")).toEqual([]);
  transport.receive("session_upgraded", { participantId: "p0" });
  expect(commands("seek")).toEqual([]);
  transport.receive("command_ack", { nonce: upgrade.nonce, status: "applied" });
  expect(commands("seek")).toHaveLength(1);
  transport.receive("command_ack", { nonce: upgrade.nonce, status: "applied" });
  expect(commands("seek")).toHaveLength(1);
  expect(vi.getTimerCount()).toBe(0);
});

it("replays the original nonce, sequence and media epoch without moving its nonce into the payload", async () => {
  const original = queueSeek();
  const room = useStore.getState().room!;
  const repository = new InMemoryRoomRepository([room]);
  const service = new RoomCommandService({
    repository,
    eventBus: new RoomEventBus(() => {}),
  });
  const context = { currentRoomId: room.id, currentParticipantId: "p0" };
  expect(await service.execute(context, original)).toMatchObject({
    status: "applied",
  });
  const committed = await repository.get(room.id);
  expect(original.command.payload).not.toHaveProperty("nonce");
  await useStore.getState().resyncSession();
  const upgrade = commands("upgrade_session")[0];
  transport.receive("command_ack", { nonce: upgrade.nonce, status: "applied" });
  await vi.advanceTimersByTimeAsync(600);
  expect(commands("seek")).toEqual([original]);
  expect(original.command.payload).toEqual({
    position: 42,
    mediaRun: 7,
    roomGeneration: "room-lifetime",
  });
  expect(roomSocketService.commandQueue).toEqual([]);
  expect(await service.execute(context, commands("seek")[0])).toMatchObject({
    nonce: original.nonce,
    status: "ignored",
    code: "DUPLICATE",
  });
  expect(await repository.get(room.id)).toEqual(committed);
});

it.each([
  { generation: "room-lifetime", mediaRun: 8 },
  { generation: "replacement-lifetime", mediaRun: 7 },
])(
  "keeps a queued command fenced from a changed room/media epoch: %j",
  async (changedEpoch) => {
    const original = queueSeek();
    await useStore.getState().resyncSession();
    const upgradedRoom = { ...useStore.getState().room!, ...changedEpoch };
    transport.receive("room_state", {
      room: upgradedRoom,
      serverTime: Date.now(),
    });
    const upgrade = commands("upgrade_session")[0];
    transport.receive("command_ack", {
      nonce: upgrade.nonce,
      status: "applied",
    });
    expect(commands("seek")).toEqual([original]);
    const repository = new InMemoryRoomRepository([upgradedRoom]);
    const service = new RoomCommandService({
      repository,
      eventBus: new RoomEventBus(() => {}),
    });
    expect(
      await service.execute(
        { currentRoomId: upgradedRoom.id, currentParticipantId: "p0" },
        commands("seek")[0],
      ),
    ).toMatchObject({
      nonce: original.nonce,
      status: "rejected",
      code: "STALE_MEDIA",
    });
    expect(await repository.get(upgradedRoom.id)).toEqual(upgradedRoom);
  },
);

it("recovers a dropped rename after a compact seek and a lost refresh reply", () => {
  const room = useStore.getState().room!;
  const latest = {
    ...room,
    sequence: room.sequence + 2,
    version: room.version + 2,
    name: "Renamed",
    playback: { ...room.playback, basePosition: 32 },
  };
  const requests = () =>
    transport.sent.filter(({ event }) => event === "request_room_state");
  transport.receive("playback_updated", {
    serverTime: Date.now(),
    playback: {
      ...latest.playback,
      mediaItemId: room.currentMediaId,
      mediaRun: room.mediaRun,
      generation: room.generation,
      sequence: latest.sequence,
    },
  });
  expect(requests()).toHaveLength(1);
  transport.receive("room_state", { room, serverTime: Date.now() });
  vi.advanceTimersByTime(15000);
  expect(requests()).toHaveLength(2);
  const answer = (index: number) =>
    transport.receive("room_state", {
      room: latest,
      serverTime: Date.now(),
      snapshotRequestId: requests()[index].data.snapshotRequestId,
    });
  answer(0);
  expect(useStore.getState().room?.name).toBe(room.name);
  answer(1);
  expect(useStore.getState().room).toMatchObject({
    name: latest.name,
    playback: { basePosition: 32 },
  });
  vi.advanceTimersByTime(30000);
  expect(requests()).toHaveLength(2);
});

it("retries a silent presence refresh while connected and stops on sleep", () => {
  const requests = () =>
    transport.sent.filter(({ event }) => event === "request_room_state");
  transport.receive("participant_disconnected", { participantId: "p1" });
  expect(requests()).toHaveLength(1);
  vi.advanceTimersByTime(15000);
  expect(requests()).toHaveLength(2);
  useStore.getState().suspendConnection();
  vi.advanceTimersByTime(30000);
  expect(requests()).toHaveLength(2);
});

it("refreshes for unversioned peer events without letting a lost reply block future recovery", () => {
  const room = useStore.getState().room!;
  const requests = () =>
    transport.sent.filter(({ event }) => event === "request_room_state");
  const stale = { participantId: "p1", ownerId: "p0" };
  transport.receive("participant_left", stale);
  transport.receive("participant_left", stale);
  expect(requests()).toHaveLength(1);
  expect(useStore.getState().room).toBe(room);
  vi.advanceTimersByTime(16_000);
  transport.receive("participant_left", stale);
  expect(requests()).toHaveLength(2);
  transport.receive("room_state", {
    room: {
      ...room,
      version: room.version + 1,
      participants: { p0: room.participants.p0 },
    },
    serverTime: Date.now(),
    snapshotRequestId: requests().at(-1)!.data.snapshotRequestId,
  });
  expect(useStore.getState().room?.participants.p1).toBeUndefined();
});

it.each([false, true])(
  "keeps a pending rejoin correlated when a peer refresh answers first=%s",
  (refreshFirst) => {
    const initial = useStore.getState().room!;
    const joined = { ...initial, generation: "joined" };
    const newer = { ...initial, generation: "newer" };
    roomSocketService.joinRoom(initial.id, "p0", "p0");
    transport.receive(
      "participant_health",
      { participantId: "p1", health: "idle" },
      roomPresence(joined),
    );
    const request = transport.sent.find(
      ({ event }) => event === "request_room_state",
    )!.data;
    const answer = () =>
      transport.receive("room_state", {
        room: newer,
        serverTime: Date.now(),
        snapshotRequestId: request.snapshotRequestId,
      });
    if (refreshFirst) answer();
    finishJoin(joined);
    expect(useStore.getState().room?.generation).toBe(
      refreshFirst ? "newer" : "joined",
    );
    if (!refreshFirst) answer();
    expect(useStore.getState().room?.generation).toBe("newer");
  },
);

it("rechecks unversioned membership changes that overlap an earlier snapshot", () => {
  const room = useStore.getState().room!;
  const requests = () =>
    transport.sent.filter(({ event }) => event === "request_room_state");
  const answer = (snapshot: typeof room) =>
    transport.receive("room_state", {
      room: snapshot,
      serverTime: Date.now(),
      snapshotRequestId: requests().at(-1)!.data.snapshotRequestId,
    });
  const away = markParticipantDisconnected(room, "p1", 1000, "socket-p1");
  const gone = removeParticipantAfterGrace(away, "p1", 19_000);
  transport.receive("participant_disconnected", { participantId: "p1" });
  transport.receive("participant_left", { participantId: "p1", ownerId: "p0" });
  expect(requests()).toHaveLength(1);
  answer(sanitizeRoom(away));
  expect(requests()).toHaveLength(2);
  answer(sanitizeRoom(gone));
  expect(useStore.getState().room?.participants.p1).toBeUndefined();
  expect(requests()).toHaveLength(2);
});

it.each([false, true])(
  "rechecks a growing command gap with intervening playback=%s",
  (compact) => {
    const room = useStore.getState().room!;
    const requests = () =>
      transport.sent.filter(({ event }) => event === "request_room_state");
    const earlier = { ...room, sequence: 2, version: 3, name: "Earlier" };
    const latest = { ...room, sequence: 3, version: 5, name: "Latest" };
    const health = { participantId: "p1", health: "idle" };
    transport.receive("participant_health", health, roomPresence(earlier));
    transport.receive("participant_health", health, roomPresence(latest));
    if (compact) {
      transport.receive("playback_updated", {
        playback: {
          ...room.playback,
          mediaItemId: room.currentMediaId,
          mediaRun: room.mediaRun,
          generation: room.generation,
          sequence: latest.sequence + 1,
        },
        serverTime: Date.now(),
      });
    }
    expect(requests()).toHaveLength(1);
    const answer = (snapshot: typeof room) =>
      transport.receive("room_state", {
        room: snapshot,
        serverTime: Date.now(),
        snapshotRequestId: requests().at(-1)!.data.snapshotRequestId,
      });
    answer(earlier);
    expect(requests()).toHaveLength(2);
    answer(latest);
    expect(useStore.getState().room?.name).toBe("Latest");
    expect(useStore.getState().room?.sequence).toBe(compact ? 4 : 3);
    expect(requests()).toHaveLength(2);
  },
);

it("converges across every order of five cross-node presence updates and a full snapshot", async () => {
  const original = {
    ...roomWithParticipants(2, { ownerId: "p1", leaderId: "p1" }),
    generation: "active",
  };
  const away = markParticipantDisconnected(original, "p1", 1000, "socket-p1");
  const back = joinParticipant(away, participant("p1"), 2000, "return");
  const stall = structuredClone(back);
  stall.version++;
  stall.participants.p1.playbackHealth = "error";
  const renamed = {
    ...stall,
    version: stall.version + 1,
    sequence: stall.sequence + 1,
    name: "Renamed",
  };
  const gone = removeParticipantAfterGrace(
    markParticipantDisconnected(renamed, "p1", 3000, "return"),
    "p1",
    19_000,
  );
  const latest = joinParticipant(
    gone,
    { ...participant("p1"), nickname: "Fresh" },
    20_000,
    "fresh",
  );
  const events: RoomEvent[] = [
    {
      type: "participant_disconnected",
      participantId: "p1",
      presence: roomPresence(away),
    },
    {
      type: "participant_reconnected",
      participant: roomPresence(back).participants.p1,
      presence: roomPresence(back),
    },
    {
      type: "participant_health",
      participantId: "p1",
      health: "error",
      presence: roomPresence(stall),
    },
    { type: "room_state", room: sanitizeRoom(renamed), serverTime: 3000 },
    {
      type: "participant_left",
      participantId: "p1",
      ownerId: "p0",
      presence: roomPresence(gone),
    },
    {
      type: "participant_joined",
      participant: roomPresence(latest).participants.p1,
      presence: roomPresence(latest),
    },
  ];
  const messages: string[] = [];
  const origin = new RoomEventBus(
    () => {},
    { publish: (_channel, message) => messages.push(message) },
    "origin",
  );
  const io = {
    to: () => ({ emit: transport.receive.bind(transport) }),
  } as unknown as import("socket.io").Server;
  const peer = new RoomEventBus(
    (id, event) => emitRoomEventToSocketIo(io, id, event),
    null,
    "peer",
  );
  for (const event of events) await origin.publish(original.id, event);
  expect(messages.join("")).not.toContain("connectionIds");
  function* orders(remaining: string[]): Generator<string[]> {
    if (!remaining.length) yield [];
    for (const current of remaining) {
      for (const rest of orders(remaining.filter((item) => item !== current)))
        yield [current, ...rest];
    }
  }
  let checked = 0;
  const expected = roomPresence(latest);
  for (const order of orders(messages)) {
    useStore.setState({
      room: sanitizeRoom(original),
      presenceVersion: undefined,
      fullRoomSequence: original.sequence,
    });
    for (const message of order) peer.handleRemote(JSON.parse(message));
    const room = useStore.getState().room!;
    expect(room.participants).toEqual(expected.participants);
    expect(room.leaderId).toBeNull();
    expect(room.name).toBe("Renamed");
    checked++;
  }
  expect(checked).toBe(720);
});

it("recovers a lost first join reply with a fresh request on each transport", async () => {
  const room = useStore.getState().room!;
  useStore.getState().disconnect();
  await useStore.getState().connect(room.id, "Alice");
  const ids = new Set<string>();
  for (let attempt = 1; attempt <= 3; attempt++) {
    transport.receive("connect");
    const joins = transport.sent.filter(({ event }) => event === "join_room");
    expect(joins).toHaveLength(attempt);
    const join = joins.at(-1)!.data;
    expect(join).toMatchObject({
      roomId: room.id,
      nickname: "Alice",
      participantId: "p0",
    });
    ids.add(join.snapshotRequestId);
    if (attempt < 3) transport.receive("disconnect");
  }
  expect(ids.size).toBe(3);
  transport.receive("room_state", {
    room: { ...room, name: "Earlier attempt" },
    serverTime: Date.now(),
    snapshotRequestId: [...ids][0],
  });
  expect(useStore.getState().room).toBeNull();
  finishJoin(room);
  expect(useStore.getState().room).toEqual(room);
  expect(fetch).toHaveBeenCalledOnce();
});

it("sends one join with the requested nickname on wake", async () => {
  const room = useStore.getState().room!;
  useStore.getState().suspendConnection();
  await useStore.getState().connect(room.id, "Alice");
  transport.receive("connect");
  const joins = transport.sent.filter(({ event }) => event === "join_room");
  expect(joins).toHaveLength(1);
  expect(joins[0].data.nickname).toBe("Alice");
  finishJoin();
});

it("does not buffer an offline join that can leak into a later room", async () => {
  useStore.getState().disconnect();
  vi.spyOn(transport, "connect").mockImplementation(() => {});
  await useStore.getState().connect("old", "Old name");
  transport.receive("connect_error", new Error("Polling interrupted"));
  useStore.getState().disconnect();
  await useStore.getState().connect("new", "New name");
  transport.receive("connect");
  const joins = transport.sent.filter(({ event }) => event === "join_room");
  expect(joins.map(({ data }) => data.roomId)).toEqual(["new"]);
});

it("survives a transient connect error and permits retry after terminal socket rejection", async () => {
  const room = useStore.getState().room!;
  useStore.getState().disconnect();
  vi.spyOn(transport, "connect").mockImplementation(() => {});
  await useStore.getState().connect(room.id, "Alice");
  transport.receive("connect_error", new Error("Polling interrupted"));
  expect(useStore.getState().joinError).toBeFalsy();
  transport.active = false;
  transport.receive(
    "connect_error",
    new Error("Authentication requires a valid session."),
  );
  expect(useStore.getState().joinError).toBe(
    "Authentication requires a valid session.",
  );
  transport.active = true;
  await useStore.getState().connect(room.id, "Alice");
  transport.receive("connect");
  finishJoin(room);
  expect(useStore.getState().joinError).toBeFalsy();
  expect(useStore.getState().room).toEqual(room);
});

it("rejoins with its cookie without upgrading an ordinary reconnected session", () => {
  const room = useStore.getState().room!;
  transport.receive("disconnect");
  transport.receive("connect");
  expect(
    transport.sent.filter(({ event }) => event === "join_room"),
  ).toHaveLength(1);
  expect(commands("upgrade_session")).toEqual([]);
  transport.receive("room_state", {
    room,
    serverTime: Date.now(),
    snapshotRequestId: "old-join",
  });
  expect(commands("upgrade_session")).toEqual([]);
  finishJoin();
  expect(commands("upgrade_session")).toEqual([]);
});

it("retains queued commands across a dropped upgrade and ignores its late acknowledgement", async () => {
  const original = queueSeek();
  await useStore.getState().resyncSession();
  const droppedUpgrade = commands("upgrade_session")[0];
  transport.receive("disconnect");
  await vi.advanceTimersByTimeAsync(1000);
  expect(roomSocketService.commandQueue).toHaveLength(1);
  transport.receive("connect");
  finishJoin();
  const currentUpgrade = commands("upgrade_session").at(-1)!;
  expect(currentUpgrade.nonce).not.toBe(droppedUpgrade.nonce);
  transport.receive("command_ack", {
    nonce: droppedUpgrade.nonce,
    status: "applied",
  });
  expect(commands("seek")).toEqual([]);
  transport.receive("command_ack", {
    nonce: currentUpgrade.nonce,
    status: "applied",
  });
  expect(commands("seek")).toEqual([original]);
});

it("retries an upgrade that reaches the gateway before a delayed join finishes", async () => {
  const original = queueSeek();
  await useStore.getState().resyncSession();
  const first = commands("upgrade_session")[0];
  acknowledge({ nonce: first.nonce, status: "rejected", code: "CONTENTION" });
  expect(roomSocketService.isSessionUpgradePending(original.roomId)).toBe(true);
  expect(commands("seek")).toEqual([]);
  await vi.advanceTimersByTimeAsync(500);

  const retry = commands("upgrade_session").at(-1)!;
  expect(retry.nonce).not.toBe(first.nonce);
  expect(retry.command.payload).toEqual(first.command.payload);
  acknowledge({ nonce: first.nonce, status: "applied" });
  expect(commands("seek")).toEqual([]);
  acknowledge({ nonce: retry.nonce, status: "applied" });
  expect(commands("seek")).toEqual([original]);
});

it("retains failed-auth commands and releases recovery immediately so a later attempt can succeed", async () => {
  const original = queueSeek();
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => {
      throw new Error("offline");
    }),
  );
  await useStore.getState().resyncSession();
  expect(roomSocketService.commandQueue).toHaveLength(1);
  expect(useStore.getState().isResyncing).toBe(false);
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => authResponse()),
  );
  await useStore.getState().resyncSession();
  const upgrade = commands("upgrade_session")[0];
  transport.receive("command_ack", { nonce: upgrade.nonce, status: "applied" });
  expect(commands("seek")).toEqual([original]);
});

it("does not replay after a rejected or unrelated upgrade acknowledgement", async () => {
  queueSeek();
  await useStore.getState().resyncSession();
  const upgrade = commands("upgrade_session")[0];
  transport.receive("command_ack", {
    nonce: "unrelated-command",
    status: "applied",
  });
  transport.receive("command_ack", {
    nonce: upgrade.nonce,
    status: "rejected",
    code: "INVALID_COMMAND",
  });
  await vi.advanceTimersByTimeAsync(1000);
  expect(commands("seek")).toEqual([]);
  expect(roomSocketService.commandQueue).toHaveLength(1);
});

it.each([503, 200])(
  "keeps the recovery queue when auth returns no usable token (HTTP %i)",
  async (status) => {
    queueSeek();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("{}", { status })),
    );
    await useStore.getState().resyncSession();
    expect(commands()).toEqual([]);
    expect(roomSocketService.commandQueue).toHaveLength(1);
    expect(useStore.getState().isResyncing).toBe(false);
  },
);

it("coalesces authorization while a session request is still pending", async () => {
  queueSeek();
  let resolveAuth!: (response: Response) => void;
  vi.stubGlobal(
    "fetch",
    vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          resolveAuth = resolve;
        }),
    ),
  );
  const pending = useStore.getState().resyncSession();
  await useStore.getState().resyncSession();
  expect(commands()).toEqual([]);
  resolveAuth(authResponse());
  await pending;
  expect(commands("upgrade_session")).toHaveLength(1);
  expect(useStore.getState().isResyncing).toBe(false);
});

it("coalesces repeated legacy authorization errors until the pending upgrade settles", async () => {
  queueSeek();
  let authRequests = 0;
  vi.stubGlobal("fetch", async () => {
    authRequests++;
    return authResponse();
  });
  await useStore.getState().resyncSession();
  const upgrade = commands("upgrade_session")[0];
  transport.receive("error", { message: "Guest commands blocked" });
  transport.receive("error", { message: "Guest commands blocked" });
  await useStore.getState().resyncSession();
  await vi.advanceTimersByTimeAsync(0);
  expect(authRequests).toBe(1);
  expect(commands("upgrade_session")).toEqual([upgrade]);
  transport.receive("command_ack", {
    nonce: upgrade.nonce,
    status: "rejected",
    code: "INVALID_COMMAND",
  });
  await useStore.getState().resyncSession();
  expect(authRequests).toBe(2);
  expect(commands("upgrade_session")).toHaveLength(2);
});

it("expires a stalled authorization request without losing its queue or accepting a late identity", async () => {
  const original = queueSeek();
  let resolveAuth!: (response: Response) => void;
  vi.stubGlobal(
    "fetch",
    () =>
      new Promise<Response>((resolve) => {
        resolveAuth = resolve;
      }),
  );
  const stalled = useStore.getState().resyncSession();
  await vi.advanceTimersByTimeAsync(15_000);
  expect(useStore.getState().isResyncing).toBe(false);
  expect(roomSocketService.commandQueue).toHaveLength(1);
  expect(commands()).toEqual([]);
  vi.stubGlobal("fetch", async () => authResponse());
  await useStore.getState().resyncSession();
  const upgrade = commands("upgrade_session")[0];
  resolveAuth(authResponse("expired-auth-participant"));
  await stalled;
  expect(useStore.getState().participantId).toBe("p0");
  transport.receive("command_ack", { nonce: upgrade.nonce, status: "applied" });
  expect(commands("seek")).toEqual([original]);
});

it("also bounds a stalled authorization response body", async () => {
  queueSeek();
  const response = authResponse();
  let resolveBody!: (body: unknown) => void;
  vi.spyOn(response, "json").mockImplementation(
    () =>
      new Promise((resolve) => {
        resolveBody = resolve;
      }),
  );
  vi.stubGlobal("fetch", async () => response);
  const stalled = useStore.getState().resyncSession();
  await vi.advanceTimersByTimeAsync(15_000);
  await stalled;
  expect(useStore.getState().isResyncing).toBe(false);
  expect(roomSocketService.commandQueue).toHaveLength(1);
  expect(vi.getTimerCount()).toBe(0);
  resolveBody({
    participantId: "late-body-participant",
    token: "late-body-session",
  });
  await vi.advanceTimersByTimeAsync(0);
  expect(useStore.getState().participantId).toBe("p0");
  expect(commands()).toEqual([]);
});

it("expires a lost upgrade acknowledgement so manual retry can recover the retained envelope", async () => {
  const original = queueSeek();
  await useStore.getState().resyncSession();
  const expiredUpgrade = commands("upgrade_session")[0];
  await vi.advanceTimersByTimeAsync(15_000);
  expect(roomSocketService.isSessionUpgradePending(original.roomId)).toBe(
    false,
  );
  expect(roomSocketService.commandQueue).toHaveLength(1);
  expect(commands("seek")).toEqual([]);
  await useStore.getState().resyncSession();
  const upgrade = commands("upgrade_session").at(-1)!;
  expect(upgrade.nonce).not.toBe(expiredUpgrade.nonce);
  transport.receive("command_ack", {
    nonce: expiredUpgrade.nonce,
    status: "applied",
  });
  expect(commands("seek")).toEqual([]);
  transport.receive("command_ack", { nonce: upgrade.nonce, status: "applied" });
  expect(commands("seek")).toEqual([original]);
});

it.each(["switch-room", "disconnect", "new-upgrade"])(
  "ignores stale uncorrelated identity events after %s",
  async (action) => {
    await useStore.getState().resyncSession();
    if (action === "disconnect") {
      transport.receive("disconnect");
    } else {
      const room = { ...roomWithParticipants(2), id: "second-room" };
      useStore.setState({
        room,
        participantId: "new-room-participant",
      });
      roomSocketService.connect(room.id, "New", "new-room-participant");
      finishJoin(room);
      if (action === "new-upgrade")
        roomSocketService.upgradeSession(room.id, 20, "new-room-session");
    }
    transport.receive("session_upgraded", {
      participantId: "retired-session-participant",
    });
    expect(useStore.getState().participantId).toBe(
      action === "disconnect" ? "p0" : "new-room-participant",
    );
    expect(localStorage.getItem("participantId")).toBe("p0");
  },
);

it.each(["switch-room", "disconnect"])(
  "ignores auth completion after %s",
  async (action) => {
    queueSeek();
    let resolveAuth!: (response: Response) => void;
    vi.stubGlobal(
      "fetch",
      vi.fn(
        () =>
          new Promise<Response>((resolve) => {
            resolveAuth = resolve;
          }),
      ),
    );
    const resync = useStore.getState().resyncSession();
    if (action === "switch-room") {
      const room = { ...roomWithParticipants(2), id: "second-room" };
      useStore.setState({
        room,
        participantId: "new-room-participant",
      });
      roomSocketService.connect(room.id, "New", "new-room-participant");
      finishJoin(room);
    } else {
      transport.receive("disconnect");
    }
    transport.sent.length = 0;
    await vi.advanceTimersByTimeAsync(0);
    expect(useStore.getState().isResyncing).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
    resolveAuth(authResponse("stale-participant"));
    await resync;
    await vi.advanceTimersByTimeAsync(1000);
    expect(commands()).toEqual([]);
    expect(useStore.getState().participantId).toBe(
      action === "switch-room" ? "new-room-participant" : "p0",
    );
    expect(localStorage.getItem("participantId")).toBeNull();
  },
);
