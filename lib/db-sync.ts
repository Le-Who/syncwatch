import { SupabaseClient } from "@supabase/supabase-js";
import { getRedisClient } from "./redis-rate-limit";
import { expireRedisRoom, getRedisRoom } from "./redis-actor";
import { normalizeRoomState, RoomState } from "./types";
import { v5 as uuidv5 } from "uuid";
import {
  localDirtyRooms,
  markLocalDirty,
  MARK_DIRTY_FUNCTION,
} from "./dirty-rooms";

const SYNCWATCH_NAMESPACE = "1b671a64-40d5-491e-99b0-da01ff1f3341";

function getDeterministicUUID(roomId: string): string {
  if (
    roomId.length === 36 &&
    roomId.match(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
    )
  ) {
    return roomId;
  }
  return uuidv5(roomId, SYNCWATCH_NAMESPACE);
}

const WORKER_INTERVAL_MS = 10_000;
const SNAPSHOT_TIMEOUT_MS = 8_000;

const MARK_DIRTY =
  MARK_DIRTY_FUNCTION +
  "return mark_dirty(KEYS[1], ARGV[1], tonumber(ARGV[2]))";

const COMPLETE_DIRTY = `
  if KEYS[3] and redis.call("GET", KEYS[3]) ~= ARGV[4] then return 0 end
  if redis.call("ZSCORE", KEYS[1], ARGV[1]) ~= ARGV[2] then return 0 end
  if ARGV[3] == "" then
    if ARGV[5] == "discard" then
      redis.call("DEL", KEYS[2])
    elseif redis.call("TTL", KEYS[2]) == -1 then
      redis.call("EXPIRE", KEYS[2], 86400)
    end
    return redis.call("ZREM", KEYS[1], ARGV[1])
  end
  return redis.call("ZADD", KEYS[1], ARGV[3], ARGV[1])
`;

function scoredQueue(rows: string[]) {
  const queue: Array<{ roomId: string; score?: string }> = [];
  for (let i = 0; i < rows.length; i += 2) {
    queue.push({ roomId: rows[i], score: rows[i + 1] });
  }
  return queue;
}

export async function isSystemDegraded(): Promise<boolean> {
  const redisClient = getRedisClient();
  if (redisClient) {
    try {
      const size = await redisClient.zcard("pending_db_syncs");
      return size > 2000;
    } catch {
      return false;
    }
  }
  return localDirtyRooms.size > 2000;
}

export const markRoomForSync = (roomId: string) => {
  const redisClient = getRedisClient();
  if (redisClient) {
    redisClient
      .eval(MARK_DIRTY, 1, "pending_db_syncs", roomId, Date.now())
      .catch((e) => console.error("Redis queue error:", e));
  } else {
    markLocalDirty(roomId);
  }
};

export const persistRoomState = (
  room: Pick<RoomState, "id">,
  supabase: SupabaseClient | null,
) => {
  if (!supabase) return;
  markRoomForSync(room.id);
};

export const forcePersistRoom = async (
  room: RoomState,
  supabase: SupabaseClient | null,
) => {
  if (!supabase) return;
  const {
    controlMode: _legacyControlMode,
    playlistMode: _legacyPlaylistMode,
    requestLeaderOnPause: _legacyRequestLeaderOnPause,
    unpauseWithoutLeader: _legacyUnpauseWithoutLeader,
    ...settings
  } = room.settings as any;
  const controller = new AbortController();
  const deadline = setTimeout(() => controller.abort(), SNAPSHOT_TIMEOUT_MS);
  try {
    const { error, data, status } = await supabase
      .rpc("commit_room_snapshot", {
        p_room_id: getDeterministicUUID(room.id),
        p_owner_id: getDeterministicUUID(
          Object.values(room.participants).find((p) => p.role === "owner")
            ?.id || room.id,
        ),
        p_state: {
          roomKey: room.id,
          storageEpoch: room.storageEpoch ?? "0",
          name: room.name,
          mediaRun: room.mediaRun ?? 0,
          sequence: room.sequence,
          nextMediaId: room.nextMediaId ?? null,
          shufflePlayedIds: room.shufflePlayedIds ?? [],
          settings,
          participantRoles: Object.values(room.participants).map(
            ({ id, nickname, role, joinedAt }) => ({
              id,
              nickname,
              role,
              joinedAt,
            }),
          ),
          chat: room.chat ?? [],
          leaderId: room.leaderId,
          flashbacks: room.flashbacks ?? {},
          playlist: room.playlist.map((item, index) => ({
            id: item.id,
            url: item.url,
            provider: item.provider,
            title: item.title,
            duration: item.duration,
            addedBy: item.addedBy,
            requesterId: item.requesterId,
            author: item.author,
            startPosition: item.startPosition || 0,
            aspectRatio: item.aspectRatio,
            isTemporary: item.isTemporary,
            position: index,
            lastPosition: item.lastPosition || 0,
            thumbnail: item.thumbnail,
          })),
          playback: {
            mediaItemId: room.currentMediaId,
            status: room.playback.status,
            basePosition: room.playback.basePosition,
            baseTimestamp: room.playback.baseTimestamp,
            rate: room.playback.rate,
            updatedBy: room.playback.updatedBy,
            lastActionNonce: room.playback.lastActionNonce,
          },
          version: room.version,
        },
      })
      .abortSignal(controller.signal);

    if (error) throw error;
    if (status !== 200 || !["applied", "covered", "retired"].includes(data))
      throw new Error("Invalid database write receipt");
    return data as "applied" | "covered" | "retired";
  } catch (err) {
    console.error(`Fatal error persisting room ${room.id}`, err);
    throw err;
  } finally {
    clearTimeout(deadline);
  }
};

export async function loadRoomFromDB(
  roomId: string,
  supabase: SupabaseClient | null,
  holdsLease?: () => Promise<boolean>,
): Promise<RoomState | null> {
  if (!supabase) return null;
  const controller = new AbortController();
  const deadline = setTimeout(() => controller.abort(), SNAPSHOT_TIMEOUT_MS);
  try {
    const identity = {
      p_key: roomId,
      p_legacy_id: getDeterministicUUID(roomId),
    };
    const {
      data: rows,
      error,
      status,
      count,
    } = await supabase
      .rpc("read_room_snapshot", identity, { count: "exact" })
      .abortSignal(controller.signal);

    if (error) throw error;
    if (
      status !== 200 ||
      !Array.isArray(rows) ||
      rows.length > 1 ||
      count !== rows.length
    ) {
      throw new Error("Invalid room lookup response");
    }
    const row = rows[0];
    if (
      rows.length &&
      (typeof row?.vacant !== "boolean" ||
        row.vacant !== (row.state === null) ||
        (row.vacant && row.epoch === "0"))
    )
      throw new Error("Invalid room reservation");
    const absent = !rows.length || row.vacant;
    const dbState = absent ? null : row?.state;
    if (
      !absent &&
      (!dbState ||
        typeof dbState !== "object" ||
        Array.isArray(dbState) ||
        typeof dbState.name !== "string" ||
        !Array.isArray(dbState.playlist))
    )
      throw new Error("Stored room snapshot is invalid");

    const priorEpoch = rows.length ? row.epoch : "0";
    if (typeof priorEpoch !== "string" || !/^(0|[1-9]\d*)$/.test(priorEpoch))
      throw new Error("Invalid room epoch");
    let storageEpoch = priorEpoch;
    if (holdsLease) {
      if (!(await holdsLease()))
        throw new Error("Room hydration lease expired");
      const claim = await supabase
        .rpc("claim_room", {
          ...identity,
          p_epoch: priorEpoch,
          p_version: absent ? null : (dbState.version ?? 1),
        })
        .abortSignal(controller.signal);
      if (claim.error) throw claim.error;
      if (
        claim.status !== 200 ||
        claim.data !== String(BigInt(priorEpoch) + BigInt(1))
      )
        throw new Error("Invalid room authority response");
      storageEpoch = claim.data;
    }
    if (absent) {
      return holdsLease
        ? normalizeRoomState({
            id: roomId,
            name: "Room " + roomId,
            generation: crypto.randomUUID(),
            storageEpoch,
            settings: { shuffle: false },
          })
        : null;
    }

    const {
      controlMode: _legacyControlMode,
      playlistMode: _legacyPlaylistMode,
      requestLeaderOnPause: _legacyRequestLeaderOnPause,
      unpauseWithoutLeader: _legacyUnpauseWithoutLeader,
      ...dbSettings
    } = dbState.settings || {};

    return normalizeRoomState({
      id: roomId,
      generation: crypto.randomUUID(),
      storageEpoch,
      name: dbState.name || `Room ${roomId}`,
      settings: {
        autoplayNext: true,
        looping: false,
        shuffle: false,
        ...dbSettings,
      },
      participants: Object.fromEntries(
        (Array.isArray(dbState.participantRoles)
          ? dbState.participantRoles
          : []
        )
          .filter(
            (p: any) =>
              typeof p.id === "string" &&
              ["owner", "moderator", "viewer"].includes(p.role),
          )
          .map((p: any) => [
            p.id,
            {
              id: p.id,
              nickname:
                typeof p.nickname === "string"
                  ? p.nickname
                  : "Returning friend",
              role: p.role,
              joinedAt: typeof p.joinedAt === "number" ? p.joinedAt : 0,
              lastSeen: Date.now(),
              connection: "reconnecting",
              connectionIds: [],
              playbackHealth: "idle",
              readyMediaId: null,
              ready: false,
            },
          ]),
      ),
      playlist: Array.isArray(dbState.playlist)
        ? dbState.playlist.map(
            ({ readyParticipants: _readiness, ...item }: any) => item,
          )
        : [],
      chat: Array.isArray(dbState.chat) ? dbState.chat : [],
      currentMediaId: dbState.playback?.mediaItemId || null,
      mediaRun: dbState.mediaRun ?? 0,
      nextMediaId: dbState.nextMediaId ?? null,
      shufflePlayedIds: dbState.shufflePlayedIds ?? [],
      leaderId: null,
      playback: {
        status: dbState.playback?.status || "paused",
        basePosition: dbState.playback?.basePosition || 0,
        baseTimestamp: dbState.playback?.baseTimestamp || Date.now(),
        rate: dbState.playback?.rate || 1,
        updatedBy: dbState.playback?.updatedBy || "system",
        lastActionNonce: dbState.playback?.lastActionNonce,
      },
      flashbacks:
        dbState.flashbacks && typeof dbState.flashbacks === "object"
          ? dbState.flashbacks
          : {},
      version: dbState.version || 1,
      sequence: dbState.sequence ?? dbState.version ?? 1,
      lastActivity: Date.now(),
    });
  } catch (err) {
    console.error(`Failed to load room ${roomId} from DB:`, err);
    throw err;
  } finally {
    clearTimeout(deadline);
  }
}

const RELEASE_LOCK = `
  if redis.call("GET", KEYS[1]) ~= ARGV[1] then return 0 end
  return redis.call("DEL", KEYS[1])
`;

let activeBatch: Promise<void> | null = null;

async function syncQueue(supabase: SupabaseClient, mode: "worker" | "flush") {
  const redis = getRedisClient();
  const worker = mode === "worker";
  const key = "pending_db_syncs";
  let queue: Array<{ roomId: string; score?: string }>;

  if (redis) {
    const rows = worker
      ? redis.zrangebyscore(
          key,
          "-inf",
          Date.now() - 5000,
          "WITHSCORES",
          "LIMIT",
          0,
          50,
        )
      : redis.zrangebyscore(key, "-inf", "+inf", "WITHSCORES");
    queue = scoredQueue(await rows.catch(() => []));
  } else {
    queue = Array.from(localDirtyRooms.keys())
      .slice(0, worker ? 50 : undefined)
      .map((roomId) => ({ roomId }));
  }

  async function syncRoom({ roomId, score }: (typeof queue)[number]) {
    const localMark = localDirtyRooms.get(roomId);
    const lock = `db_sync_lock:${roomId}`;
    const token = crypto.randomUUID();
    let acquired = false;
    let writing = false;
    try {
      if (redis) {
        acquired = (await redis.set(lock, token, "PX", 10_000, "NX")) === "OK";
        if (!acquired) {
          if (worker)
            await redis.eval(
              COMPLETE_DIRTY,
              1,
              key,
              roomId,
              score!,
              Date.now(),
            );
          return;
        }
      }
      const room = await getRedisRoom(roomId);
      let discard = false;
      if (room) {
        writing = true;
        discard = (await forcePersistRoom(room, supabase)) !== "applied";
      }
      if (redis) {
        await redis
          .eval(
            COMPLETE_DIRTY,
            3,
            key,
            "room_state:" + roomId,
            lock,
            roomId,
            score!,
            "",
            token,
            discard ? "discard" : "keep",
          )
          .catch(() => {});
      } else if (localMark === localDirtyRooms.get(roomId)) {
        localDirtyRooms.delete(roomId);
        if (discard) await expireRedisRoom(roomId, 0);
      }
    } catch {
      if (!redis) {
        if (localMark && localMark === localDirtyRooms.get(roomId)) {
          localDirtyRooms.delete(roomId);
          localDirtyRooms.set(roomId, localMark);
        }
      } else if (worker) {
        const retryAt = Date.now() + (writing ? 60_000 : 0);
        await (
          acquired
            ? redis.eval(
                COMPLETE_DIRTY,
                3,
                key,
                "room_state:" + roomId,
                lock,
                roomId,
                score!,
                retryAt,
                token,
              )
            : redis.eval(COMPLETE_DIRTY, 1, key, roomId, score!, retryAt)
        ).catch(() => {});
      }
    } finally {
      if (acquired && redis) {
        await redis.eval(RELEASE_LOCK, 1, lock, token).catch(() => {});
      }
    }
  }

  const batchSize = worker ? 10 : 1;
  for (let i = 0; i < queue.length; i += batchSize) {
    await Promise.allSettled(queue.slice(i, i + batchSize).map(syncRoom));
  }
}

export function startDbSyncWorker(supabase: SupabaseClient | null) {
  if (!supabase) return null;
  return setInterval(() => {
    activeBatch ??= syncQueue(supabase, "worker").finally(() => {
      activeBatch = null;
    });
    return activeBatch;
  }, WORKER_INTERVAL_MS);
}

export async function flushDbSyncQueue(supabase: SupabaseClient | null) {
  if (!supabase) return;
  if (activeBatch) await activeBatch;
  await syncQueue(supabase, "flush");
}
