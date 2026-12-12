import { describe, expect, it } from "vitest";
import {
  expandMediaInput,
  extractStartPositionFromUrl,
  extractYouTubePlaylistId,
} from "../lib/media-input";

describe("media input parsing", () => {
  it("expands comma-separated media URLs while preserving protocols", () => {
    expect(
      expandMediaInput(
        "https://cdn.example/a.mp4, https://cdn.example/b.webm,https://youtu.be/abc",
      ),
    ).toEqual([
      "https://cdn.example/a.mp4",
      "https://cdn.example/b.webm",
      "https://youtu.be/abc",
    ]);
  });

  it("expands SyncTube-style numeric masks in ascending and descending order", () => {
    expect(expandMediaInput("https://cdn.example/episode-${1-3}.mp4")).toEqual([
      "https://cdn.example/episode-1.mp4",
      "https://cdn.example/episode-2.mp4",
      "https://cdn.example/episode-3.mp4",
    ]);

    expect(expandMediaInput("https://cdn.example/episode-${3-1}.mp4")).toEqual([
      "https://cdn.example/episode-3.mp4",
      "https://cdn.example/episode-2.mp4",
      "https://cdn.example/episode-1.mp4",
    ]);
  });

  it("caps numeric mask expansion at 100 generated URLs", () => {
    const expanded = expandMediaInput("https://cdn.example/${1-250}.mp4");

    expect(expanded).toHaveLength(100);
    expect(expanded[0]).toBe("https://cdn.example/1.mp4");
    expect(expanded[99]).toBe("https://cdn.example/100.mp4");
  });

  it("shares the 100 item cap across plain URLs and descending masks", () => {
    const expanded = expandMediaInput(" , first, ${1-97}, , ${0--5}, last ");
    expect(expanded).toHaveLength(100);
    expect(expanded.slice(-3)).toEqual(["97", "0", "-1"]);
  });

  it("leaves unsafe integer masks intact instead of generating duplicate URLs", () => {
    const input =
      "https://cdn.example/episode-${9007199254740992-9007199254740994}.mp4";

    expect(expandMediaInput(input)).toEqual([input]);
  });

  it("extracts YouTube playlist identifiers", () => {
    expect(
      extractYouTubePlaylistId(
        "https://www.youtube.com/watch?v=abc&list=PL1234567890",
      ),
    ).toBe("PL1234567890");
    expect(extractYouTubePlaylistId("https://youtu.be/abc")).toBeNull();
  });

  it.each([
    "https://youtube.com.example.org/watch?list=PL123",
    "https://notyoutube.com/watch?list=PL123",
    "https://youtu.be.example.org/watch?list=PL123",
    "ftp://www.youtube.com/watch?list=PL123",
  ])("does not import a playlist from %s", (url) => {
    expect(extractYouTubePlaylistId(url)).toBeNull();
  });

  it("accepts YouTube subdomains when importing playlists", () => {
    expect(
      extractYouTubePlaylistId("https://m.youtube.com/watch?list=PL123"),
    ).toBe("PL123");
  });

  it("extracts numeric and h/m/s start positions from URLs", () => {
    expect(extractStartPositionFromUrl("https://youtu.be/abc?t=91")).toBe(91);
    expect(extractStartPositionFromUrl("https://youtu.be/abc?t=1h2m3s")).toBe(
      3723,
    );
    expect(
      extractStartPositionFromUrl("https://youtube.com/watch?v=abc&start=45"),
    ).toBe(45);
  });

  it("ignores numeric start positions that overflow to infinity", () => {
    expect(
      extractStartPositionFromUrl(`https://youtu.be/abc?t=${"9".repeat(400)}`),
    ).toBe(0);
  });

  it.each([
    ["2H03M04s", 7384],
    ["2m", 120],
    ["-1h2m", 0],
    ["1.5s", 0],
    ["9007199254740991", Number.MAX_SAFE_INTEGER],
    ["9007199254740992", 0],
    ["2501999792984h", 0],
    ["10s20s", 0],
    ["junk30m", 0],
  ])("parses a complete start time %s", (value, seconds) => {
    expect(extractStartPositionFromUrl("https://youtu.be/abc?t=" + value)).toBe(
      seconds,
    );
  });
});
