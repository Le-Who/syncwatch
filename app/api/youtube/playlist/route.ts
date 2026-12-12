import { NextResponse } from "next/server";
import {
  readYoutubeText,
  runYoutubeWorker,
  YoutubeBusyError,
} from "@/lib/youtube-worker";
import { z } from "zod";
import { checkRedisRateLimit } from "@/lib/redis-rate-limit";
import { getAppRouteClientIp } from "@/lib/rate-limit";

const ytPlaylistVideoSchema = z.object({
  title: z.string(),
  videoId: z.string().trim().min(1),
  duration: z
    .object({ seconds: z.number().int().nonnegative().catch(0) })
    .catch({ seconds: 0 }),
  thumbnail: z.string().url().catch(""),
});

type PlaylistVideo = z.infer<typeof ytPlaylistVideoSchema> & {
  author?: string;
};

const ytPlaylistResponseSchema = z.object({
  title: z.string().catch("Unknown Playlist"),
  videos: z.array(z.unknown()).transform((rows) => {
    const videos = new Map<string, PlaylistVideo>();
    for (const row of rows) {
      const { data } = ytPlaylistVideoSchema.safeParse(row);
      if (data && !videos.has(data.videoId)) videos.set(data.videoId, data);
    }
    return Array.from(videos.values());
  }),
});

type PlaylistResult = z.infer<typeof ytPlaylistResponseSchema>;

function textContent(value: any): string {
  if (!value) return "";
  if (typeof value === "string") return value;
  if (typeof value.content === "string") return value.content;
  if (typeof value.simpleText === "string") return value.simpleText;
  if (Array.isArray(value.runs)) {
    return value.runs.map((run: any) => run?.text || "").join("");
  }
  return "";
}

function parseDurationSeconds(value: unknown): number {
  if (typeof value !== "string") return 0;
  const match = value.match(/\b\d{1,2}(?::\d{2}){1,2}\b/);
  if (!match) return 0;
  return match[0]
    .split(":")
    .map((part) => Number(part))
    .reduce((total, part) => total * 60 + part, 0);
}

function bestThumbnail(sources: any): string {
  const thumbnails = Array.isArray(sources) ? sources : [];
  const best = thumbnails
    .filter((source) => typeof source?.url === "string")
    .sort((a, b) => (Number(b?.width) || 0) - (Number(a?.width) || 0))[0];
  return best?.url || "";
}

function findFirstDuration(node: any): number {
  const pending = [node];
  while (pending.length) {
    const value = pending.pop();
    if (!value || typeof value !== "object") continue;
    const seconds = parseDurationSeconds(value.text);
    if (seconds) return seconds;
    const children = Array.isArray(value) ? value : Object.values(value);
    for (let i = children.length - 1; i >= 0; i--) pending.push(children[i]);
  }
  return 0;
}

function extractJsonAfterMarker(source: string, marker: string): string | null {
  const markerIndex = source.indexOf(marker);
  if (markerIndex === -1) return null;
  const start = source.indexOf("{", markerIndex);
  if (start === -1) return null;

  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < source.length; i++) {
    const ch = source[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
    } else if (ch === "{") {
      depth++;
    } else if (ch === "}") {
      depth--;
      if (depth === 0) return source.slice(start, i + 1);
    }
  }
  return null;
}

function playlistTitleFromHtml(html: string, data: any): string {
  const fromInitialData = textContent(
    data?.metadata?.playlistMetadataRenderer?.title,
  );
  if (fromInitialData) return fromInitialData;

  const ogTitle = html.match(
    /<meta\s+property=["']og:title["']\s+content=["']([^"']+)["']/i,
  );
  if (ogTitle?.[1]) return ogTitle[1];

  return "Unknown Playlist";
}

function mapLockupVideo(
  lockup: any,
  listId: string,
  inPlaylist: boolean,
): PlaylistVideo | null {
  if (
    lockup?.contentType &&
    lockup.contentType !== "LOCKUP_CONTENT_TYPE_VIDEO"
  ) {
    return null;
  }

  const watchEndpoint =
    lockup?.rendererContext?.commandContext?.onTap?.innertubeCommand
      ?.watchEndpoint;
  if (
    watchEndpoint?.playlistId
      ? watchEndpoint.playlistId !== listId
      : !inPlaylist
  )
    return null;
  const videoId =
    (typeof lockup?.contentId === "string" && lockup.contentId) ||
    (typeof watchEndpoint?.videoId === "string" && watchEndpoint.videoId);
  if (!videoId) return null;

  const metadata = lockup?.metadata?.lockupMetadataViewModel;
  const title = textContent(metadata?.title) || "YouTube Video";
  const author = textContent(
    metadata?.metadata?.contentMetadataViewModel?.metadataRows?.[0]
      ?.metadataParts?.[0]?.text,
  );
  const thumbnail = bestThumbnail(
    lockup?.contentImage?.thumbnailViewModel?.image?.sources,
  );
  return {
    title,
    videoId,
    duration: { seconds: findFirstDuration(lockup) },
    thumbnail,
    author: author || undefined,
  };
}

function mapPlaylistVideoRenderer(
  renderer: any,
  listId: string,
): PlaylistVideo | null {
  const videoId = renderer?.videoId;
  if (typeof videoId !== "string" || !videoId) return null;
  const playlistId = renderer.navigationEndpoint?.watchEndpoint?.playlistId;
  if (playlistId && playlistId !== listId) return null;
  return {
    title: textContent(renderer.title) || "YouTube Video",
    videoId,
    duration: {
      seconds: parseDurationSeconds(textContent(renderer.lengthText)),
    },
    thumbnail: bestThumbnail(renderer.thumbnail?.thumbnails),
    author: textContent(renderer.shortBylineText) || undefined,
  };
}

function parseYouTubePlaylistHtml(
  html: string,
  listId: string,
): PlaylistResult {
  const jsonSource = extractJsonAfterMarker(html, "ytInitialData");
  if (!jsonSource) {
    throw new Error("ytInitialData missing");
  }

  const data = JSON.parse(jsonSource);
  const videos = new Map<string, PlaylistVideo>();
  const standalone = new Map<string, PlaylistVideo>();
  const fields = [
    "contents",
    "twoColumnBrowseResultsRenderer",
    "singleColumnBrowseResultsRenderer",
    "tabs",
    "tabRenderer",
    "content",
    "sectionListRenderer",
    "itemSectionRenderer",
    "richGridRenderer",
    "richItemRenderer",
  ];
  let hasList = false;
  const pending = [{ node: data, inPlaylist: false }];
  while (pending.length) {
    const { node, inPlaylist } = pending.pop()!;
    if (!node || typeof node !== "object") continue;
    if (Array.isArray(node)) {
      for (let i = node.length - 1; i >= 0; i--) {
        if (node[i] && typeof node[i] === "object")
          pending.push({ node: node[i], inPlaylist });
      }
      continue;
    }
    if (node.playlistVideoListRenderer) {
      const list = node.playlistVideoListRenderer;
      if (!list.playlistId || list.playlistId === listId) {
        hasList = true;
        pending.push({ node: list.contents, inPlaylist: true });
      }
      continue;
    }
    const video = node.lockupViewModel
      ? mapLockupVideo(node.lockupViewModel, listId, inPlaylist)
      : mapPlaylistVideoRenderer(node.playlistVideoRenderer, listId);
    const target = inPlaylist ? videos : standalone;
    if (video && !target.has(video.videoId)) target.set(video.videoId, video);
    for (let i = fields.length - 1; i >= 0; i--) {
      const child = node[fields[i]];
      if (child) pending.push({ node: child, inPlaylist });
    }
  }

  return {
    title: playlistTitleFromHtml(html, data),
    videos: Array.from((hasList ? videos : standalone).values()),
  };
}

async function fetchPlaylistWithHtmlFallback(
  listId: string,
): Promise<PlaylistResult> {
  const url = `https://www.youtube.com/playlist?list=${encodeURIComponent(listId)}&hl=en`;
  const response = await fetch(url, {
    signal: AbortSignal.timeout(6000),
    cache: "no-store",
    headers: {
      "user-agent":
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126 Safari/537.36",
      accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
      "accept-language": "en-US,en;q=0.9",
    },
  });

  return parseYouTubePlaylistHtml(await readYoutubeText(response), listId);
}

function mapApiVideos(result: PlaylistResult) {
  return result.videos.map((v) => ({
    title: v.title,
    url: `https://www.youtube.com/watch?v=${v.videoId}`,
    duration: v.duration.seconds,
    thumbnail: v.thumbnail,
    author: v.author,
  }));
}

export async function GET(request: Request) {
  const ip = getAppRouteClientIp(request.headers);
  const allowed = await checkRedisRateLimit(
    `api:youtube-playlist:${ip}`,
    10,
    60_000,
  );
  if (!allowed) {
    return NextResponse.json({ error: "Too many requests" }, { status: 429 });
  }
  const listId = new URL(request.url).searchParams.get("listId");
  if (!listId) {
    return NextResponse.json(
      { error: "listId missing or invalid" },
      { status: 400 },
    );
  }

  try {
    let result: PlaylistResult;
    try {
      result = ytPlaylistResponseSchema.parse(
        await runYoutubeWorker({ listId }),
      );
    } catch (primaryError) {
      if (primaryError instanceof YoutubeBusyError) {
        return NextResponse.json(
          { error: "Playlist service temporarily unavailable" },
          { status: 503 },
        );
      }
      console.warn(
        "yt-search playlist failed, using HTML fallback:",
        primaryError,
      );
      result = await fetchPlaylistWithHtmlFallback(listId);
    }

    return NextResponse.json({
      videos: mapApiVideos(result),
      title: result.title,
    });
  } catch (err) {
    console.error("YouTube playlist error:", err);
    return NextResponse.json(
      { error: "Playlist fetch failed" },
      { status: 500 },
    );
  }
}
