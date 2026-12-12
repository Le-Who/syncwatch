import { reduceCanonicalRoomEvent as reduce } from "../lib/room-event-reducer.ts";
import { normalizeRoomState } from "../lib/types.ts";

const includePresence = process.argv.includes("--presence");
const actions = ["seek", "rename", "switch", "replay"];
if (includePresence) actions.push("presence");

const initial = normalizeRoomState({
  id: "room",
  generation: "g",
  participants: { p: { lastSeen: 0 } },
  currentMediaId: "A",
});
let traces = 0;
let failures = 0;
let prefixFailures = 0;
let firstFailure;

function deliver(
  state,
  remaining,
  expected,
  commands,
  order,
  highest = initial.sequence,
  latestFull = initial,
) {
  if (!remaining.length) {
    traces++;
    const room = state.room;
    if (
      room.sequence !== expected.sequence ||
      room.currentMediaId !== expected.currentMediaId ||
      room.mediaRun !== expected.mediaRun ||
      room.playback.basePosition !== expected.playback.basePosition ||
      room.playback.baseTimestamp !== expected.playback.baseTimestamp ||
      room.name !== expected.name ||
      room.participants.p.lastSeen !== expected.participants.p.lastSeen ||
      state.pendingPlayback
    ) {
      failures++;
      firstFailure ??= { commands, order };
    }
    return;
  }
  for (const event of remaining) {
    const next = reduce(state, event);
    const maximum = Math.max(
      highest,
      event.room?.sequence ?? event.playback.sequence,
    );
    const full =
      event.room?.version > latestFull.version ? event.room : latestFull;
    if (
      next.room.version !== full.version ||
      next.room.name !== full.name ||
      next.room.participants.p.lastSeen !== full.participants.p.lastSeen ||
      next.room.sequence < state.room.sequence ||
      next.deliveryVersion < state.deliveryVersion ||
      (next.pendingPlayback?.sequence ?? next.room.sequence) !== maximum ||
      (next.pendingPlayback &&
        next.pendingPlayback.sequence <= next.room.sequence)
    ) {
      prefixFailures++;
      firstFailure ??= { commands, order: [...order, event.serverTime] };
    }
    deliver(
      next,
      remaining.filter((item) => item !== event),
      expected,
      commands,
      [...order, event.serverTime],
      maximum,
      full,
    );
  }
}

function enumerate(room, events, commands) {
  if (events.length)
    deliver({ room: initial, deliveryVersion: 0 }, events, room, commands, []);
  if (events.length === 5) return;
  for (const action of actions) {
    const sequence = action === "presence" ? room.sequence : room.sequence + 1;
    const version = room.version + 1;
    const next = { ...room, sequence, version };
    if (action === "presence") {
      next.participants = { p: { ...room.participants.p, lastSeen: version } };
    } else if (action === "rename") {
      next.name = String(sequence);
    } else {
      next.playback = {
        ...room.playback,
        basePosition: sequence,
        baseTimestamp: sequence,
      };
      if (action !== "seek") next.mediaRun++;
      if (action === "switch")
        next.currentMediaId = room.currentMediaId === "A" ? "B" : "A";
    }
    const event =
      action === "seek"
        ? {
            type: "playback_updated",
            playback: {
              ...next.playback,
              mediaItemId: next.currentMediaId,
              mediaRun: next.mediaRun,
              generation: next.generation,
              sequence,
            },
            serverTime: version,
          }
        : { type: "room_state", room: next, serverTime: version };
    enumerate(next, [...events, event], [...commands, action]);
  }
}

enumerate(initial, [], []);
console.log(JSON.stringify({ traces, failures, prefixFailures, firstFailure }));
const expectedTraces = includePresence ? 390_805 : 129_444;
if (traces !== expectedTraces || failures || prefixFailures)
  process.exitCode = 1;
