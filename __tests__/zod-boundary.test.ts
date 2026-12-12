import { describe, it, expect } from "vitest";
import { commandSchema } from "../lib/zod-schemas";

describe("Websocket Zod Security Boundary", () => {
  it.each([
    { type: "add_item", payload: { url: "test", startPosition: 1e308 } },
    {
      type: "seek",
      payload: { roomGeneration: "legacy", mediaRun: 0, position: 1e308 },
    },
    { type: "rewind", payload: { seconds: -1e308 } },
  ])("rejects $type beyond the safe playback range", (command) => {
    expect(commandSchema.safeParse(command).success).toBe(false);
  });

  it.each([
    { type: "send_chat", payload: { message: "lost\0text" } },
    { type: "update_nickname", payload: { nickname: "a\udfff" } },
    { type: "update_room_name", payload: { name: "\ud800b" } },
    { type: "add_item", payload: { url: "test", duration: 2_147_483_648 } },
    {
      type: "add_items",
      payload: { items: [{ url: "first" }, { url: "second", title: "\0" }] },
    },
    {
      type: "update_duration",
      payload: { mediaId: crypto.randomUUID(), duration: 2_147_483_648 },
    },
  ])("rejects $type values that would break persistence", (command) => {
    expect(commandSchema.safeParse(command).success).toBe(false);
  });

  it("accepts valid Unicode, fractional durations and the integer limit", () => {
    const items = [
      { url: "first", title: "🍿", duration: 2_147_483_647 },
      { url: "second", duration: 42.5 },
    ];
    const command = { type: "add_items", payload: { items } };
    expect(commandSchema.parse(command)).toEqual(command);
  });

  it("TC-01: Should parse valid fast-path play command", () => {
    const validPlay = {
      type: "play",
      payload: {
        roomGeneration: "legacy",
        mediaRun: 0,
        position: 120,
        nonce: "random-uuid-here",
      },
    };

    const result = commandSchema.safeParse(validPlay);

    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.type).toBe("play");
      expect((result.data as any).payload.position).toBe(120);
    }
  });

  it("TC-02: Should reject missing or invalid payload", () => {
    const invalidPlay = {
      type: "play",
      payload: { pos: 120 },
    };

    const result = commandSchema.safeParse(invalidPlay);

    expect(result.success).toBe(false);
  });

  it("TC-03: Should validate update_rate boundary limits", () => {
    const validRate = {
      type: "update_rate",
      payload: { roomGeneration: "legacy", mediaRun: 0, rate: 2.0 },
    };
    expect(commandSchema.safeParse(validRate).success).toBe(true);

    const extremelyFastRate = {
      type: "update_rate",
      payload: { roomGeneration: "legacy", mediaRun: 0, rate: 10.0 },
    };
    expect(commandSchema.safeParse(extremelyFastRate).success).toBe(false);

    const negativeRate = {
      type: "update_rate",
      payload: { roomGeneration: "legacy", mediaRun: 0, rate: -1.0 },
    };
    expect(commandSchema.safeParse(negativeRate).success).toBe(false);
  });

  it("TC-04: Should strip unexpected attributes via strict typing on fast-path", () => {
    const playWithGarbage = {
      type: "play",
      payload: {
        roomGeneration: "legacy",
        mediaRun: 0,
        position: 120,
        malicious: "DROP TABLE rooms",
        nonce: "uuid",
      },
    };

    const result = commandSchema.safeParse(playWithGarbage);

    expect(result.success).toBe(true);
    if (result.success) {
      expect((result.data as any).payload).not.toHaveProperty("malicious");
      expect((result.data as any).payload.position).toBe(120);
    }
  });

  it("TC-05: Should allow passthrough for add_item to cover unknown providers", () => {
    const addItemCommand = {
      type: "add_item",
      payload: {
        url: "http://example.com/video.mp4",
        customField: "customData",
      },
    };

    const result = commandSchema.safeParse(addItemCommand);
    expect(result.success).toBe(true);
    if (result.success) {
      expect((result.data as any).payload).toHaveProperty("customField");
    }
  });

  it("TC-06: Should validate legacy events with proper schemas", () => {
    const updateDuration = {
      type: "update_duration",
      payload: {
        mediaId: "a1b2c3d4-e5f6-7890-abcd-ef1234567890",
        duration: 15.0,
      },
    };
    expect(commandSchema.safeParse(updateDuration).success).toBe(true);

    const badDuration = {
      type: "update_duration",
      payload: { duration: 15.0 },
    };
    expect(commandSchema.safeParse(badDuration).success).toBe(false);

    const updateName = {
      type: "update_room_name",
      payload: { name: "New Room" },
    };
    expect(commandSchema.safeParse(updateName).success).toBe(true);

    const updateNick = {
      type: "update_nickname",
      payload: { nickname: "NewNick" },
    };
    expect(commandSchema.safeParse(updateNick).success).toBe(true);

    const updateRole = {
      type: "update_role",
      payload: { targetParticipantId: "user-123", role: "moderator" },
    };
    expect(commandSchema.safeParse(updateRole).success).toBe(true);

    const badRole = {
      type: "update_role",
      payload: { targetParticipantId: "user-123", role: "admin" },
    };
    expect(commandSchema.safeParse(badRole).success).toBe(false);

    const claimHost = { type: "claim_host", payload: {} };
    expect(commandSchema.safeParse(claimHost).success).toBe(true);

    const kick = {
      type: "kick_participant",
      payload: { targetParticipantId: "user-456" },
    };
    expect(commandSchema.safeParse(kick).success).toBe(true);
  });
});
