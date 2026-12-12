/** @vitest-environment node */
import { readFile, readdir } from "node:fs/promises";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { v5 } from "uuid";
import { uuid_ossp } from "@electric-sql/pglite/contrib/uuid_ossp";
import type { SupabaseClient } from "@supabase/supabase-js";
import {
  forcePersistRoom,
  persistRoomState,
  flushDbSyncQueue,
  loadRoomFromDB,
} from "../lib/db-sync";
import { getRedisRoom, setRedisRoom } from "../lib/redis-actor";
import { roomWithParticipants } from "./helpers/room-fixtures";
import {
  joinParticipant,
  removeParticipantAfterGrace,
  PARTICIPANT_GRACE_MS,
} from "../lib/participant-lifecycle";

const legacyId = "10000000-0000-4000-8000-000000000001";
const roomId = "10000000-0000-4000-8000-000000000002";
const a = "20000000-0000-4000-8000-000000000001";
const b = "20000000-0000-4000-8000-000000000002";
const owner = "30000000-0000-4000-8000-000000000001";
const namespace = "1b671a64-40d5-491e-99b0-da01ff1f3341";
const legacySlug = "watch-история";
const legacySlugId = v5(legacySlug, namespace);
let db: PGlite;
let originalData: unknown;
let migratedData: unknown;
const legacyTables = async () =>
  (
    await db.query(`
  select (select jsonb_agg(r order by id) from public.rooms r) as rooms,
    (select jsonb_agg(i order by id) from public.playlist_items i) as items,
    (select jsonb_agg(m order by id) from public.room_members m) as members,
    (select jsonb_agg(p order by room_id) from public.playback_snapshots p) as playback
`)
  ).rows;

const client = {
  rpc: (name: string, args: any) => ({
    abortSignal: async () => {
      try {
        if (name === "read_room_snapshot") {
          const { rows } = await db.query(
            "select * from public.read_room_snapshot($1,$2)",
            [args.p_key, args.p_legacy_id],
          );
          return { data: rows, status: 200, count: rows.length };
        }
        if (name === "claim_room") {
          const { rows } = await db.query<{ epoch: string }>(
            "select public.claim_room($1,$2,$3,$4) as epoch",
            [args.p_key, args.p_legacy_id, args.p_epoch, args.p_version],
          );
          return { data: rows[0].epoch, status: 200 };
        }
        if (name !== "commit_room_snapshot") throw new Error(name);
        const { rows } = await db.query<{ result: string }>(
          "select public.commit_room_snapshot($1::uuid,$2::uuid,$3::jsonb) as result",
          [args.p_room_id, args.p_owner_id, JSON.stringify(args.p_state)],
        );
        return { data: rows[0].result, status: 200, error: null };
      } catch (error) {
        return { error };
      }
    },
  }),
} as unknown as SupabaseClient;

beforeAll(async () => {
  db = new PGlite({ extensions: { uuid_ossp } });
  await db.exec(
    "create role anon; create role authenticated; create role service_role bypassrls;",
  );
  const files = (await readdir("supabase/migrations"))
    .filter((f) => f.endsWith(".sql"))
    .sort();
  const roleMigration = "00011_rename_guest_to_viewer.sql";
  for (const file of files.filter((f) => f < roleMigration))
    await db.exec(await readFile(`supabase/migrations/${file}`, "utf8"));
  await db.query(
    "insert into public.rooms(id,name,settings,owner_id) values($1,'Legacy preserved','{\"autoplayNext\":false,\"looping\":true}', $2)",
    [legacyId, owner],
  );
  await db.query(
    "insert into public.rooms(id,name,owner_id) values($1,$2,$3)",
    [legacySlugId, "Room " + legacySlug, owner],
  );
  await db.query(
    "insert into public.playlist_items(id,room_id,url,provider,title,duration,added_by,position,last_position,thumbnail_url) values($1,$2,'https://example.com/old.mp4','file','Legacy clip',90,'Friend',0,12,'old.jpg')",
    [a, legacyId],
  );
  await db.query(
    "insert into public.playback_snapshots(room_id,media_item_id,status,base_position,base_timestamp,rate,version,updated_by) values($1,$2,'buffering',12,1000,1,7,'Friend')",
    [legacyId, a],
  );
  await db.query(
    "insert into public.room_members(room_id,user_id,nickname,role) values($1,$2,'Friend','guest')",
    [legacyId, b],
  );
  for (const file of files.filter((f) => f >= roleMigration)) {
    const authority = file === "20261212000000_room_authority.sql";
    if (authority) originalData = await legacyTables();
    await db.exec(await readFile(`supabase/migrations/${file}`, "utf8"));
    if (authority) migratedData = await legacyTables();
  }
}, 30000);
afterAll(async () => {
  await db?.close();
});

describe("migration-backed persistence and server-only RPC", () => {
  it("adds authorities without changing room, playlist, playback or membership rows", () => {
    expect(originalData).toBeDefined();
    expect(migratedData).toStrictEqual(originalData);
  });

  it("rolls back every projection and a fresh binding on a cross-room item collision", async () => {
    const key = "another-room";
    const original = await db.query(
      "select * from public.playlist_items where id=$1",
      [a],
    );
    const legacy = await loadRoomFromDB(legacyId, client);
    const room = {
      ...legacy!,
      id: key,
      name: "Conflict",
      playlist: [{ ...legacy!.playlist[0], title: "Conflict" }],
    };
    await expect(forcePersistRoom(room, client)).rejects.toMatchObject({
      code: "23505",
    });
    expect(
      (await db.query("select * from public.playlist_items where id=$1", [a]))
        .rows,
    ).toEqual(original.rows);
    expect(
      (
        await db.query(
          "select * from public.room_authorities where room_key=$1",
          [key],
        )
      ).rows,
    ).toEqual([]);
    expect(await loadRoomFromDB(key, client)).toBeNull();
  });

  it("reserves a recoverable legacy slug even if its literal UUID is opened first", async () => {
    const fresh = await loadRoomFromDB(legacySlugId, client, async () => true);
    expect(fresh?.name).toBe("Room " + legacySlugId);
    const old = await loadRoomFromDB(legacySlug, client, async () => true);
    expect(old?.name).toBe("Room " + legacySlug);
    const { rows } = await db.query(
      "select room_id from public.room_authorities where room_key=$1",
      [legacySlug],
    );
    expect(rows).toEqual([{ room_id: legacySlugId }]);
  });

  it("rejects a stale claim and a retired or untagged writer before and after the first new save", async () => {
    const key = "race";
    const id = v5(key, namespace);
    const prior = await loadRoomFromDB(key, client, async () => true);
    const restored = await loadRoomFromDB(key, client, async () => true);
    expect(prior!.storageEpoch).toBe("1");
    expect(restored!.storageEpoch).toBe("2");
    await expect(
      db.query("select public.claim_room($1,$2,1,null)", [key, id]),
    ).rejects.toMatchObject({ code: "40001" });
    const retired = {
      ...roomWithParticipants(1),
      id: key,
      name: "retired",
      version: 90,
      storageEpoch: "1",
    };
    expect(await forcePersistRoom(retired, client)).toBe("retired");
    await db.query("select public.sync_room_state($1,$2,$3)", [
      id,
      owner,
      JSON.stringify({ name: "legacy", version: 99 }),
    ]);
    expect(await loadRoomFromDB(key, client)).toBeNull();
    expect(await forcePersistRoom({ ...restored!, version: 5 }, client)).toBe(
      "applied",
    );
    expect(await forcePersistRoom(retired, client)).toBe("retired");
    expect((await loadRoomFromDB(key, client))?.version).toBe(5);
  });

  it("makes the projection and binding internal to the RPCs", async () => {
    for (const fn of [
      "bind_room_key(text,uuid)",
      "write_room_projection(uuid,uuid,jsonb)",
      "claim_room(text,uuid,bigint,bigint)",
      "read_room_snapshot(text,uuid)",
      "commit_room_snapshot(uuid,uuid,jsonb)",
    ]) {
      for (const role of ["anon", "authenticated", "service_role"]) {
        const { rows } = await db.query(
          "select has_function_privilege($1, $2, 'EXECUTE') as allowed",
          [role, "public." + fn],
        );
        expect(rows).toEqual([
          { allowed: role === "service_role" && !/^(bind_|write_)/.test(fn) },
        ]);
      }
    }
  });
  it("keeps a slug and its legacy UUID independent in both write orders", async () => {
    for (const reverse of [false, true]) {
      const key = reverse ? "secondName" : "friendlyName";
      const literal = v5(key, namespace);
      for (const id of reverse ? [literal, key] : [key, literal]) {
        const room = { ...roomWithParticipants(1), id, name: id };
        await setRedisRoom(id, room);
        persistRoomState(room, client);
        await flushDbSyncQueue(client);
      }
      for (const id of [key, literal])
        expect((await loadRoomFromDB(id, client))?.name).toBe(id);
    }
  });

  it("fences a delayed version 90 after restoring version 4 and rejects an equal-version rewrite", async () => {
    const id = "restored-fence";
    async function write(name: string, version: number, storageEpoch: string) {
      const room = {
        ...roomWithParticipants(1),
        id,
        name,
        version,
        storageEpoch,
      };
      await setRedisRoom(id, room);
      persistRoomState(room, client);
      await flushDbSyncQueue(client);
    }
    await write("original", 4, "0");
    const restored = await loadRoomFromDB(id, client, async () => true);
    expect(restored?.name).toBe("original");
    await write("retired", 90, "0");
    expect(await getRedisRoom(id)).toBeNull();
    await write("current", 5, restored!.storageEpoch!);
    await write("duplicate", 5, restored!.storageEpoch!);
    expect((await loadRoomFromDB(id, client))?.name).toBe("current");
  });

  it("renames existing guests and enforces the new role constraint", async () => {
    const { rows } = await db.query(
      "select role from public.room_members where room_id=$1",
      [legacyId],
    );
    expect(rows).toEqual([{ role: "viewer" }]);
    await expect(
      db.query("update public.room_members set role='guest' where room_id=$1", [
        legacyId,
      ]),
    ).rejects.toMatchObject({ code: "23514" });
  });

  it("backfills existing relational data and normalizes legacy playback", async () => {
    expect(await loadRoomFromDB(legacyId, client)).toMatchObject({
      name: "Legacy preserved",
      currentMediaId: a,
      playlist: [
        { id: a, title: "Legacy clip", lastPosition: 12, thumbnail: "old.jpg" },
      ],
      playback: { status: "paused", basePosition: 12 },
      version: 7,
    });
    expect(
      (await loadRoomFromDB(legacyId, client))!.participants,
    ).toMatchObject({ [owner]: { role: "owner", connection: "reconnecting" } });
  });
  it("round-trips the production persist/reload boundary with queue metadata and canonical epochs", async () => {
    const room = roomWithParticipants(3, { moderatorIds: ["p1"] });
    room.id = roomId;
    room.name = "Durable friends";
    room.mediaRun = 17;
    room.sequence = 43;
    room.version = 45;
    room.currentMediaId = b;
    room.nextMediaId = null;
    room.shufflePlayedIds = [b];
    room.settings = { autoplayNext: false, looping: true, shuffle: true };
    room.leaderId = "p1";
    room.playlist = [
      {
        id: b,
        url: "https://example.com/new.mp4",
        provider: "file",
        title: "New clip",
        duration: 120,
        addedBy: "Friend",
        requesterId: "p2",
        author: "Author",
        startPosition: 5,
        lastPosition: 18,
        thumbnail: "new.jpg",
        aspectRatio: 1.5,
        isTemporary: true,
      },
    ];
    room.chat = [
      {
        id: "chat",
        participantId: "p2",
        nickname: "Friend",
        message: "hello",
        sentAt: 123,
      },
    ];
    room.flashbacks = { [b]: { position: 8, savedAt: 456 } };
    room.playback = {
      status: "playing",
      basePosition: 18,
      baseTimestamp: 1234,
      rate: 1.5,
      updatedBy: "p0",
      lastActionNonce: "accepted",
    };
    await setRedisRoom(room.id, room);
    persistRoomState(room, client);
    await flushDbSyncQueue(client);
    const loaded = await loadRoomFromDB(room.id, client);
    expect(loaded).toMatchObject({
      name: "Durable friends",
      mediaRun: 17,
      sequence: 43,
      version: 45,
      currentMediaId: b,
      settings: room.settings,
      playlist: room.playlist,
      playback: room.playback,
      chat: room.chat,
      flashbacks: room.flashbacks,
    });
    expect(
      Object.values(loaded!.participants).flatMap((p) => p.connectionIds ?? []),
    ).toEqual([]);
    expect(loaded!.generation).not.toBe(room.generation);
    expect(loaded!.participants.p0).toMatchObject({
      role: "owner",
      connection: "reconnecting",
      playbackHealth: "idle",
      readyMediaId: null,
    });
    const rejoined = joinParticipant(
      loaded!,
      { ...room.participants.p1, lastSeen: Date.now() },
      Date.now(),
      "fresh-socket",
    );
    expect(rejoined.participants.p0.role).toBe("owner");
    expect(rejoined.participants.p1.role).toBe("moderator");
    expect(loaded!.leaderId).toBeNull();
    const viewerFirst = joinParticipant(
      loaded!,
      room.participants.p2,
      Date.now(),
      "viewer-socket",
    );
    expect(viewerFirst.participants.p2.role).toBe("viewer");
    expect(
      Object.values(viewerFirst.participants)
        .filter((p) => p.role === "owner")
        .map((p) => p.id),
    ).toEqual(["p0"]);
    const expired = removeParticipantAfterGrace(
      viewerFirst,
      "p0",
      Date.now() + PARTICIPANT_GRACE_MS + 1,
    );
    expect(
      Object.values(expired.participants)
        .filter((p) => p.role === "owner")
        .map((p) => p.id),
    ).toEqual(["p2"]);
    expect(
      JSON.stringify(
        (await db.query("select state from public.rooms where id=$1", [roomId]))
          .rows,
      ),
    ).not.toContain("socket-p");
    expect(
      (
        await db.query(
          "select title,position,thumbnail_url from public.playlist_items where room_id=$1",
          [roomId],
        )
      ).rows,
    ).toEqual([{ title: "New clip", position: 0, thumbnail_url: "new.jpg" }]);
    room.playlist = [];
    room.currentMediaId = null;
    room.playback = { ...room.playback, status: "paused", basePosition: 0 };
    room.version++;
    await setRedisRoom(room.id, room);
    persistRoomState(room, client);
    await flushDbSyncQueue(client);
    expect(await loadRoomFromDB(room.id, client)).toMatchObject({
      playlist: [],
      currentMediaId: null,
      playback: { status: "paused", basePosition: 0 },
    });
    expect(
      (
        await db.query(
          "select media_item_id,status,base_position from public.playback_snapshots where room_id=$1",
          [roomId],
        )
      ).rows,
    ).toEqual([{ media_item_id: null, status: "paused", base_position: 0 }]);
  });
  it("denies API roles and grants service_role on the only RPC signature", async () => {
    for (const role of ["anon", "authenticated", "service_role"]) {
      const result = await db.query<{ allowed: boolean }>(
        "select has_function_privilege($1,'public.sync_room_state(uuid,uuid,jsonb)','EXECUTE') as allowed",
        [role],
      );
      expect(result.rows[0].allowed).toBe(role === "service_role");
    }
    expect(
      (
        await db.query(
          "select oid::regprocedure::text as signature from pg_proc where proname='sync_room_state'",
        )
      ).rows,
    ).toEqual([{ signature: "sync_room_state(uuid,uuid,jsonb)" }]);
    const args = [
      roomId,
      owner,
      JSON.stringify({
        name: "Service update",
        settings: { autoplayNext: true, looping: false },
        playlist: [],
        playback: {
          mediaItemId: null,
          status: "paused",
          basePosition: 0,
          baseTimestamp: 1000,
          rate: 1,
          updatedBy: "system",
        },
        version: 99,
        sequence: 100,
      }),
    ];
    for (const role of ["anon", "authenticated"]) {
      await db.exec(`set role ${role}`);
      try {
        await expect(
          db.query(
            "select public.sync_room_state($1::uuid,$2::uuid,$3::jsonb)",
            args,
          ),
        ).rejects.toMatchObject({ code: "42501" });
      } finally {
        await db.exec("reset role");
      }
    }
    expect(
      (await db.query("select name from public.rooms where id=$1", [roomId]))
        .rows,
    ).toEqual([{ name: "Durable friends" }]);
    await db.exec("set role service_role");
    try {
      await db.query(
        "select public.sync_room_state($1::uuid,$2::uuid,$3::jsonb)",
        args,
      );
      expect(await loadRoomFromDB(roomId, client)).toMatchObject({
        name: "Service update",
      });
    } finally {
      await db.exec("reset role");
    }
  });
});
