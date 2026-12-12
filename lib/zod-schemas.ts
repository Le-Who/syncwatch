import { z } from "zod";

const persistedText = z
  .string()
  .refine((value) => value.isWellFormed() && !value.includes("\0"));
export const roomIdSchema = persistedText.min(1).max(128);
export const nicknameSchema = persistedText.max(50);

const mediaRun = {
  roomGeneration: z.string().min(1).max(64),
  mediaRun: z.number().int().nonnegative(),
};
const seconds = z
  .number()
  .min(-Number.MAX_SAFE_INTEGER)
  .max(Number.MAX_SAFE_INTEGER);
const position = seconds.nonnegative();
const duration = position.max(2_147_483_647);
const nonce = z.string().optional();
const timeline = z.object({ ...mediaRun, position, nonce });
const insertMode = z.enum(["next", "end"]).optional();
const item = z
  .object({
    url: persistedText.refine((url) => url.trim().length > 0),
    provider: persistedText.nullish(),
    title: persistedText.nullish(),
    duration: duration.nullish(),
    startPosition: position.nullish(),
    thumbnail: persistedText.nullish(),
    author: persistedText.nullish(),
    aspectRatio: position.nullish(),
    isTemporary: z.boolean().nullish(),
  })
  .passthrough();

export const commandSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("play"),
    payload: timeline.extend({ forceSeek: z.boolean().optional() }),
  }),
  z.object({ type: z.literal("pause"), payload: timeline }),
  z.object({ type: z.literal("seek"), payload: timeline }),
  z.object({ type: z.literal("sync_correction"), payload: timeline }),
  z.object({
    type: z.literal("buffering"),
    payload: z.object({ position, nonce }),
  }),
  z.object({
    type: z.literal("update_rate"),
    payload: z.object({
      ...mediaRun,
      rate: z.number().min(0.25).max(4),
      nonce,
    }),
  }),
  z.object({
    type: z.literal("add_item"),
    payload: item.extend({ insertMode }),
  }),
  z.object({
    type: z.literal("add_items"),
    payload: z.object({ items: z.array(item).min(1), insertMode }),
  }),
  z.object({
    type: z.literal("remove_item"),
    payload: z.object({ itemId: z.string().uuid() }),
  }),
  z.object({
    type: z.literal("reorder_playlist"),
    payload: z.object({
      playlist: z.array(z.object({ id: z.string().uuid() })),
    }),
  }),
  z.object({
    type: z.literal("set_media"),
    payload: z.object({ itemId: z.string().uuid() }),
  }),
  z.object({
    type: z.literal("next"),
    payload: z.object({
      ...mediaRun,
      currentMediaId: z.string().uuid().nullable().optional(),
    }),
  }),
  z.object({
    type: z.literal("clear_playlist"),
    payload: z.any().optional(),
  }),
  z.object({
    type: z.literal("update_settings"),
    payload: z.object({
      settings: z.object({
        controlMode: z.enum(["open", "controlled", "hybrid"]).optional(),
        autoplayNext: z.boolean().optional(),
        looping: z.boolean().optional(),
        shuffle: z.boolean().optional(),
        playlistMode: z.enum(["editable", "append_only"]).optional(),
        requestLeaderOnPause: z.boolean().optional(),
        unpauseWithoutLeader: z.boolean().optional(),
      }),
    }),
  }),
  z.object({
    type: z.literal("upgrade_session"),
    payload: z.object({ token: z.string() }),
  }),

  z.object({
    type: z.literal("update_duration"),
    payload: z.object({
      mediaId: z.string().uuid(),
      duration,
    }),
  }),
  z.object({
    type: z.literal("set_next_item"),
    payload: z.object({ itemId: z.string().uuid() }),
  }),
  z.object({
    type: z.literal("toggle_item_temporary"),
    payload: z.object({ itemId: z.string().uuid() }),
  }),
  z.object({
    type: z.literal("shuffle_playlist"),
    payload: z.any().optional(),
  }),
  z.object({
    type: z.literal("request_leader"),
    payload: z.any().optional(),
  }),
  z.object({
    type: z.literal("release_leader"),
    payload: z.any().optional(),
  }),
  z.object({
    type: z.literal("transfer_owner"),
    payload: z.object({
      targetParticipantId: z.string(),
    }),
  }),
  z.object({
    type: z.literal("media_ready"),
    payload: z.object({
      mediaId: z.string().uuid(),
      ready: z.boolean(),
    }),
  }),
  z.object({
    type: z.literal("rewind"),
    payload: z.object({
      seconds,
    }),
  }),
  z.object({
    type: z.literal("flashback"),
    payload: z.any().optional(),
  }),
  z.object({
    type: z.literal("send_chat"),
    payload: z.object({
      message: persistedText.min(1).max(500),
    }),
  }),
  z.object({
    type: z.literal("update_room_name"),
    payload: z.object({
      name: persistedText.min(1).max(100),
    }),
  }),
  z.object({
    type: z.literal("update_nickname"),
    payload: z.object({
      nickname: nicknameSchema.min(1),
    }),
  }),
  z.object({
    type: z.literal("update_role"),
    payload: z.object({
      targetParticipantId: z.string(),
      role: z.enum(["moderator", "viewer"]),
    }),
  }),
  z.object({
    type: z.literal("claim_host"),
    payload: z.any().optional(),
  }),
  z.object({
    type: z.literal("kick_participant"),
    payload: z.object({
      targetParticipantId: z.string(),
    }),
  }),
  z.object({
    type: z.literal("video_ended"),
    payload: z.object({
      currentMediaId: z.string().uuid().nullable(),
      ...mediaRun,
    }),
  }),
]);
