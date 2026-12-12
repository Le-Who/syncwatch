/** @vitest-environment node */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { loadRoomFromDB } from "../lib/db-sync";

vi.mock("../lib/redis-rate-limit", () => ({ getRedisClient: () => null }));

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
});

function database(read: () => Promise<unknown>) {
  return {
    rpc: () => ({ abortSignal: read }),
  } as unknown as SupabaseClient;
}

function databaseResponse(status: number, body: string | null, range?: string) {
  return createClient("http://127.0.0.1", "fixture", {
    auth: { persistSession: false },
    global: {
      fetch: async () =>
        new Response(body, {
          status,
          headers: range ? { "content-range": range } : {},
        }),
    },
  });
}

describe("durable room absence versus read failures", () => {
  it.each([
    { state: { name: "saved", playlist: [] } },
    { vacant: true, state: null },
    { epoch: "0", vacant: true, state: { name: "saved", playlist: [] } },
    { epoch: "0", vacant: true, state: null },
    { epoch: "-1", vacant: false, state: { name: "saved", playlist: [] } },
  ])("rejects inconsistent snapshot metadata %j", async (row) => {
    const db = databaseResponse(200, JSON.stringify([row]), "0-0/1");
    await expect(loadRoomFromDB("saved", db)).rejects.toThrow();
  });

  it("requires a live lease and the exact next epoch before installing a room", async () => {
    const read = {
      data: [{ epoch: "5", vacant: true, state: null }],
      count: 1,
      status: 200,
    };
    const rpc = vi.fn().mockResolvedValueOnce(read);
    await expect(
      loadRoomFromDB("saved", database(rpc), async () => false),
    ).rejects.toThrow(/lease expired/);
    expect(rpc).toHaveBeenCalledOnce();
    for (const claim of [
      { data: "7", status: 200 },
      { data: "6", status: 204 },
      { data: 6, status: 200 },
    ]) {
      rpc.mockResolvedValueOnce(read).mockResolvedValueOnce(claim);
      await expect(
        loadRoomFromDB("saved", database(rpc), async () => true),
      ).rejects.toThrow(/authority/);
    }
  });

  it("returns null for a confirmed absent row", async () => {
    const db = databaseResponse(200, "[]", "*/0");
    await expect(loadRoomFromDB("absent", db)).resolves.toBeNull();
  });

  it.each([
    { status: 204, body: null },
    { status: 404, body: "" },
    { status: 404, body: "[]", range: "*/0" },
    { status: 503, body: '{"details":"0 rows"}' },
    { status: 200, body: "" },
    { status: 200, body: "[]" },
    { status: 200, body: "[]", range: "*/1" },
    { status: 200, body: "[null]", range: "0-0/1" },
    { status: 200, body: "[{},{}]", range: "0-1/2" },
    {
      status: 200,
      body: '{"state":{"name":"Saved","playlist":[]}}',
      range: "0-0/1",
    },
  ])("rejects ambiguous room response %j", async ({ status, body, range }) => {
    const db = databaseResponse(status, body, range);
    await expect(loadRoomFromDB("saved", db)).rejects.toBeDefined();
  });

  it("rejects database errors instead of reporting that the room is absent", async () => {
    const error = { code: "503", message: "database unavailable" };
    const db = database(async () => ({ data: null, error }));
    await expect(loadRoomFromDB("saved", db)).rejects.toBe(error);
  });

  it("rejects thrown transport failures instead of reporting absence", async () => {
    const error = new Error("network failed");
    const db = database(async () => {
      throw error;
    });
    await expect(loadRoomFromDB("saved", db)).rejects.toBe(error);
  });

  it.each([null, [], "invalid", 17, {}].map((state) => ({ state })))(
    "rejects an existing row with unusable state $state",
    async ({ state }) => {
      const db = databaseResponse(
        200,
        JSON.stringify([{ epoch: "0", vacant: false, state }]),
        "0-0/1",
      );
      await expect(loadRoomFromDB("saved", db)).rejects.toThrow();
    },
  );
});
