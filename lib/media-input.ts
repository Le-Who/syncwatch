const NUMERIC_MASK = /\$\{(-?\d+)-(-?\d+)}/;
const MAX_MASK_EXPANSION = 100;

export function expandMediaInput(input: string): string[] {
  const urls: string[] = [];
  for (const [part] of input.matchAll(/[^,]+/g)) {
    const value = part.trim();
    if (!value) continue;

    const match = NUMERIC_MASK.exec(value);
    const start = Number(match?.[1]);
    const end = Number(match?.[2]);
    if (!match || !Number.isSafeInteger(start) || !Number.isSafeInteger(end)) {
      urls.push(value);
    } else {
      const step = start <= end ? 1 : -1;
      for (let n = start; urls.length < MAX_MASK_EXPANSION; n += step) {
        urls.push(value.replace(match[0], String(n)));
        if (n === end) break;
      }
    }
    if (urls.length === MAX_MASK_EXPANSION) break;
  }
  return urls;
}

export function extractYouTubePlaylistId(url: string): string | null {
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.toLowerCase();
    if (
      (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
      !/(^|\.)(youtube\.com|youtu\.be)$/.test(host)
    ) {
      return null;
    }
    return parsed.searchParams.get("list");
  } catch {
    return null;
  }
}

export function extractStartPositionFromUrl(url: string): number {
  try {
    const parsed = new URL(url);
    const raw =
      parsed.searchParams.get("t") || parsed.searchParams.get("start");
    if (!raw) return 0;
    return parseTimecode(raw);
  } catch {
    return 0;
  }
}

function parseTimecode(raw: string): number {
  const match = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s?)?$/i.exec(raw);
  if (!match) return 0;
  const [, hours = "0", minutes = "0", seconds = "0"] = match;
  const total = Number(hours) * 3600 + Number(minutes) * 60 + Number(seconds);
  return Number.isSafeInteger(total) ? total : 0;
}
