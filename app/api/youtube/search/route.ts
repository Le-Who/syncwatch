import { NextResponse } from "next/server";
import { z } from "zod";
import { checkRedisRateLimit } from "@/lib/redis-rate-limit";
import { readYoutubeText, runYoutubeWorker } from "@/lib/youtube-worker";
import { LRUCache } from "@/lib/lru-cache";
import { getAppRouteClientIp } from "@/lib/rate-limit";

const ytSearchVideoSchema = z
  .object({
    title: z.string(),
    url: z.string().url(),
    seconds: z.number().int().nonnegative().catch(0),
    thumbnail: z.string().url().catch(""),
    author: z.object({ name: z.string() }).catch({ name: "Unknown" }),
  })
  .transform(({ title, url, seconds, thumbnail, author }) => ({
    title,
    url,
    duration: seconds,
    thumbnail,
    author: author.name,
  }));

const ytSearchResponseSchema = z.object({
  videos: z.array(ytSearchVideoSchema.optional().catch(undefined)),
});

const searchCache = new LRUCache<string, z.infer<typeof ytSearchVideoSchema>[]>(
  200,
  3_600_000,
);
let googleFailures = 0;
let lastGoogleFailure = 0;

function canTryGoogle() {
  if (googleFailures < 5) return true;
  if (Date.now() - lastGoogleFailure <= 60_000) return false;
  googleFailures = 0;
  return true;
}

async function searchWithGoogleApi(query: string, apiKey: string) {
  const url = new URL("https://www.googleapis.com/youtube/v3/search");
  url.searchParams.set("part", "snippet");
  url.searchParams.set("maxResults", "5");
  url.searchParams.set("q", query);
  url.searchParams.set("type", "video");
  url.searchParams.set("key", apiKey);

  const res = await fetch(url.toString(), {
    signal: AbortSignal.timeout(4000),
    cache: "no-store",
  });
  const data = JSON.parse(await readYoutubeText(res, 256 * 1024));

  if (!data.items) return { videos: [] };

  const videos = data.items
    .filter(
      (item: any) =>
        typeof item?.id?.videoId === "string" &&
        item.id.videoId &&
        item.snippet,
    )
    .map((item: any) => ({
      title: item.snippet.title,
      url: `https://youtube.com/watch?v=${item.id.videoId}`,
      seconds: 0,
      thumbnail: item.snippet.thumbnails?.default?.url || "",
      author: { name: item.snippet.channelTitle || "Unknown" },
    }));
  return { videos };
}

export async function GET(request: Request) {
  const ip = getAppRouteClientIp(request.headers);
  const allowed = await checkRedisRateLimit(
    `api:youtube-search:${ip}`,
    20,
    60_000,
  );
  if (!allowed) {
    return NextResponse.json({ error: "Too many requests" }, { status: 429 });
  }

  const q = new URL(request.url).searchParams.get("q");
  if (!q) {
    return NextResponse.json(
      { error: "Query missing or invalid" },
      { status: 400 },
    );
  }

  const cached = searchCache.get(q);
  if (cached) {
    return NextResponse.json({ videos: cached });
  }

  try {
    let rawResult;
    const googleApiKey = process.env.YOUTUBE_API_KEY;

    if (googleApiKey && canTryGoogle()) {
      try {
        rawResult = await searchWithGoogleApi(q, googleApiKey);
        googleFailures = 0;
      } catch (e) {
        console.error("Google API failed, falling back to scraped worker:", e);
        googleFailures++;
        lastGoogleFailure = Date.now();
      }
    }
    if (!rawResult) {
      try {
        rawResult = await runYoutubeWorker(q);
      } catch (e) {
        console.error("Scraped worker failed:", e);
        return NextResponse.json(
          { error: "Search service temporarily unavailable" },
          { status: 503 },
        );
      }
    }

    const parsedData = ytSearchResponseSchema.parse(rawResult);

    const videos = parsedData.videos.filter((v) => v !== undefined).slice(0, 5);

    searchCache.set(q, videos);

    return NextResponse.json({ videos });
  } catch (err) {
    console.error("YouTube search error:", err);
    return NextResponse.json({ error: "Search failed" }, { status: 500 });
  }
}
