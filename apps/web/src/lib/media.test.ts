import { describe, expect, it } from "vitest";
import {
  FOUND_BASE,
  type CropOrientation,
  albumCoverAtSize,
  bestAlbumCoverUrl,
  bestArtistAvatarUrl,
  coverPreloadLink,
  coverSrcSet,
  freshStandoutSrcSet,
  hubCoverSrcSet,
  labelLogoUrl,
  ownedCoverUrl,
  trackMedia,
  versionedObservationAudioUrl,
  videoAudioStripped,
  videoClipCrop,
  videoCrop,
  videoCropPoster,
  videoPoster,
  videoPosterImage,
  videoPurgeUrls,
  videoRendition,
  videoVersion,
} from "./media";

describe.each([
  { crop: videoCrop, name: "videoCrop" },
  { crop: videoCropPoster, name: "videoCropPoster" },
  {
    crop: (logId: string, orientation: CropOrientation, width?: number) =>
      videoClipCrop(logId, orientation, 10, width),
    name: "videoClipCrop",
  },
])("$name crop dimensions", ({ crop }) => {
  it.each([
    { height: 202, orientation: "landscape" as const, width: 360 },
    { height: 270, orientation: "landscape" as const, width: 480 },
    { height: 406, orientation: "landscape" as const, width: 720 },
    { height: 608, orientation: "landscape" as const, width: 1080 },
    { height: 854, orientation: "portrait" as const, width: 480 },
    { height: 1280, orientation: "portrait" as const, width: 720 },
  ])("requests $width × $height for $orientation", ({ orientation, width, height }) => {
    expect(crop("ABC123", orientation, width)).toContain(`width=${width},height=${height}`);
  });

  it.each(["landscape", "portrait"] as const)(
    "normalises odd widths before deriving the %s height",
    (orientation) => {
      const height = orientation === "landscape" ? 270 : 854;

      expect(crop("ABC123", orientation, 479)).toContain(`width=480,height=${height}`);
    },
  );

  it("requests even dimensions at every ladder rung and the native defaults", () => {
    for (const orientation of ["landscape", "portrait"] as const) {
      for (const width of [360, 480, 720, 1080, undefined]) {
        const dimensions = crop("ABC123", orientation, width).match(/width=(\d+),height=(\d+)/);

        expect(Number(dimensions?.[1]) % 2).toBe(0);
        expect(Number(dimensions?.[2]) % 2).toBe(0);
      }

      const native =
        orientation === "landscape" ? "width=1920,height=1080" : "width=1080,height=1920";

      expect(crop("ABC123", orientation)).toContain(native);
    }
  });
});

describe("coverSrcSet", () => {
  it("offers the bounded owned-master ladder with the source vintage", () => {
    const source = `${FOUND_BASE}/albums/cover.jpg?v=42`;
    const transform = `${FOUND_BASE}/cdn-cgi/image/width=`;

    expect(coverSrcSet(`${transform}640,format=auto/${source}`)).toBe(
      `${transform}64%2Cformat=auto/${source} 64w, ${transform}128%2Cformat=auto/${source} 128w, ${transform}300%2Cformat=auto/${source} 300w, ${transform}640%2Cformat=auto/${source} 640w`,
    );
  });

  it("uses Spotify's album widths directly at the source", () => {
    expect(coverSrcSet("https://i.scdn.co/image/ab67616d0000b273cafef00d")).toBe(
      "https://i.scdn.co/image/ab67616d00004851cafef00d 64w, https://i.scdn.co/image/ab67616d00001e02cafef00d 300w, https://i.scdn.co/image/ab67616d0000b273cafef00d 640w",
    );
  });

  it("uses Spotify's artist widths directly at the source", () => {
    expect(coverSrcSet("https://i.scdn.co/image/ab6761610000e5ebcafef00d")).toBe(
      "https://i.scdn.co/image/ab6761610000f178cafef00d 160w, https://i.scdn.co/image/ab67616100005174cafef00d 320w, https://i.scdn.co/image/ab6761610000e5ebcafef00d 640w",
    );
  });

  it("uses bounded Cover Art Archive thumbnails and preserves queries", () => {
    const front = "https://coverartarchive.org/release/99b09d02-9cc9-3fed-8431-f162165a9371/front";

    expect(coverSrcSet(`${front}-1200?v=42`)).toBe(
      `${front}-250?v=42 250w, ${front}-500?v=42 500w`,
    );
  });

  it("omits candidates when the source dimensions are unknown or absent", () => {
    expect(coverSrcSet("https://example.com/cover.jpg")).toBeUndefined();
    expect(coverSrcSet(undefined)).toBeUndefined();
  });

  it("can offer smaller Spotify covers without exceeding the supplied resolution", () => {
    const medium = "https://i.scdn.co/image/ab67616d00001e02cafef00d";
    const small = "https://i.scdn.co/image/ab67616d00004851cafef00d";

    expect(coverSrcSet(medium, "source")).toBe(`${small} 64w, ${medium} 300w`);
    expect(coverSrcSet(small, "source")).toBeUndefined();
  });

  it("caps owned and archive thumbnails while preserving the original version", () => {
    const owned = ownedCoverUrl("albums/cover.jpg", undefined, "hub");
    const front = "https://coverartarchive.org/release/99b09d02-9cc9-3fed-8431-f162165a9371/front";

    expect(coverSrcSet(owned, "source")).toBe(
      `${FOUND_BASE}/cdn-cgi/image/width=64%2Cformat=auto/${FOUND_BASE}/albums/cover.jpg?v=1 64w, ${FOUND_BASE}/cdn-cgi/image/width=128%2Cformat=auto/${FOUND_BASE}/albums/cover.jpg?v=1 128w`,
    );
    expect(coverSrcSet(`${front}-500?v=42`, "source")).toBe(
      `${front}-250?v=42 250w, ${front}-500?v=42 500w`,
    );
  });

  it.each([
    undefined,
    "",
    "https://is1-ssl.mzstatic.com/image/thumb/Music/v4/a/300x300bb.jpg",
    "https://example.com/cdn-cgi/image/width=300,format=auto/cover.jpg",
    "https://i.scdn.co/image/ab67616d0000ffffcafef00d",
  ])("keeps the fixed image when the source width is unknown for %s", (url) => {
    expect(coverSrcSet(url, "source")).toBeUndefined();
  });
});

describe("coverPreloadLink", () => {
  it("carries the rendered img's srcset and sizes alongside the fixed rung", () => {
    const url = "https://i.scdn.co/image/ab67616d0000b273cafef00d";

    expect(coverPreloadLink(url, "medium", "45vw")).toEqual({
      as: "image",
      fetchPriority: "high",
      href: albumCoverAtSize(url, "medium"),
      imageSizes: "45vw",
      imageSrcSet: coverSrcSet(url),
      rel: "preload",
    });
  });

  it("falls back to an href-only preload when the source has no ladder", () => {
    expect(coverPreloadLink("https://example.com/cover.jpg", "medium", "45vw")).toEqual({
      as: "image",
      fetchPriority: "high",
      href: albumCoverAtSize("https://example.com/cover.jpg", "medium"),
      rel: "preload",
    });
  });

  it("is undefined without a cover", () => {
    expect(coverPreloadLink(undefined, "medium", "45vw")).toBeUndefined();
  });
});

describe("videoPosterImage", () => {
  it.each([
    ["portrait", 480, 854],
    ["portrait", 720, 1280],
    ["landscape", 1080, 608],
  ] as const)("uses an even %s crop height at width %i", (orientation, width, height) => {
    expect(videoPosterImage("ABC123", { orientation, width })).toBe(
      `${FOUND_BASE}/cdn-cgi/image/fit=cover,width=${width},height=${height},format=auto/${FOUND_BASE}/ABC123/poster.jpg?v=1`,
    );
  });

  it("preserves the stored aspect without an orientation", () => {
    expect(videoPosterImage("ABC123", { width: 480 })).toBe(
      `${FOUND_BASE}/cdn-cgi/image/width=480,format=auto/${FOUND_BASE}/ABC123/poster.jpg?v=1`,
    );
  });

  it("encodes the Log ID and re-keys the rendition with an explicit vintage", () => {
    expect(videoPosterImage("a/b c", { version: 42, width: 720 })).toBe(
      `${FOUND_BASE}/cdn-cgi/image/width=720,format=auto/${FOUND_BASE}/a%2Fb%20c/poster.jpg?v=42`,
    );
  });
});

describe("videoRendition", () => {
  it("builds a same-zone mode=video transform pointing at the master footage", () => {
    expect(videoRendition("ABC123", { width: 720 })).toBe(
      `${FOUND_BASE}/cdn-cgi/media/mode=video,width=720/${FOUND_BASE}/ABC123/footage.mp4?v=1`,
    );
  });

  it("rides the cache-bust token on the source so a re-rendered master re-keys the edge rendition", () => {
    expect(videoRendition("ABC123", { width: 720 })).toContain("/footage.mp4?v=");
  });

  it("carries the requested rung into the width option", () => {
    expect(videoRendition("ABC123", { width: 360 })).toContain("mode=video,width=360/");
    expect(videoRendition("ABC123", { width: 1080 })).toContain("mode=video,width=1080/");
  });

  it("encodes the Log ID in the source URL", () => {
    expect(videoRendition("a/b c", { width: 480 })).toBe(
      `${FOUND_BASE}/cdn-cgi/media/mode=video,width=480/${FOUND_BASE}/a%2Fb%20c/footage.mp4?v=1`,
    );
  });

  it("targets the same master that trackMedia() returns", () => {
    const logId = "ABC123";
    expect(videoRendition(logId, { width: 720 })).toContain(trackMedia(logId).videoUrl);
  });

  it("points the rendition at the social cut when that master is named (Stories two-master)", () => {
    expect(videoRendition("ABC123", { master: "footage.social.mp4", width: 720 })).toBe(
      `${FOUND_BASE}/cdn-cgi/media/mode=video,width=720/${FOUND_BASE}/ABC123/footage.social.mp4?v=1`,
    );
  });
});

describe("videoCrop", () => {
  it("builds a centre-crop to portrait off the square master", () => {
    expect(videoCrop("ABC123", "portrait")).toBe(
      `${FOUND_BASE}/cdn-cgi/media/fit=cover,width=1080,height=1920/${FOUND_BASE}/ABC123/footage.mp4?v=1`,
    );
  });

  it("builds a centre-crop to landscape off the square master", () => {
    expect(videoCrop("ABC123", "landscape")).toBe(
      `${FOUND_BASE}/cdn-cgi/media/fit=cover,width=1920,height=1080/${FOUND_BASE}/ABC123/footage.mp4?v=1`,
    );
  });

  it("encodes the Log ID in the source URL", () => {
    expect(videoCrop("a/b c", "portrait")).toContain(`${FOUND_BASE}/a%2Fb%20c/footage.mp4`);
  });

  it("snaps the crop to a ladder width, deriving height from the portrait aspect (16/9)", () => {
    expect(videoCrop("ABC123", "portrait", 720)).toBe(
      `${FOUND_BASE}/cdn-cgi/media/fit=cover,width=720,height=1280/${FOUND_BASE}/ABC123/footage.mp4?v=1`,
    );
  });

  it("derives the landscape height from the 9/16 ratio at a requested width", () => {
    expect(videoCrop("ABC123", "landscape", 1280)).toBe(
      `${FOUND_BASE}/cdn-cgi/media/fit=cover,width=1280,height=720/${FOUND_BASE}/ABC123/footage.mp4?v=1`,
    );
  });

  it("falls back to the native width when none is given (the /log caller is unchanged)", () => {
    expect(videoCrop("ABC123", "portrait")).toBe(videoCrop("ABC123", "portrait", 1080));
    expect(videoCrop("ABC123", "landscape")).toBe(videoCrop("ABC123", "landscape", 1920));
  });

  it("folds audio=false into the SAME transform when silent (radio — never nested, one ?v)", () => {
    const url = videoCrop("ABC123", "landscape", undefined, true);
    expect(url).toBe(
      `${FOUND_BASE}/cdn-cgi/media/fit=cover,width=1920,height=1080,audio=false/${FOUND_BASE}/ABC123/footage.mp4?v=1`,
    );
    expect(url.match(/cdn-cgi\/media/g)).toHaveLength(1);
    expect(url.match(/\?v=/g)).toHaveLength(1);
  });
});

describe("videoCropPoster", () => {
  it("builds a fit=cover + mode=frame portrait poster off the square master", () => {
    expect(videoCropPoster("ABC123", "portrait")).toBe(
      `${FOUND_BASE}/cdn-cgi/media/fit=cover,width=1080,height=1920,mode=frame,time=0s,format=jpg/${FOUND_BASE}/ABC123/footage.mp4?v=1`,
    );
  });

  it("snaps to a ladder width with height from the portrait aspect", () => {
    expect(videoCropPoster("ABC123", "portrait", 720)).toBe(
      `${FOUND_BASE}/cdn-cgi/media/fit=cover,width=720,height=1280,mode=frame,time=0s,format=jpg/${FOUND_BASE}/ABC123/footage.mp4?v=1`,
    );
  });

  it("rides the cache-bust token so a re-rendered master re-keys the poster", () => {
    expect(videoCropPoster("ABC123", "portrait")).toContain("/footage.mp4?v=");
  });

  it("encodes the Log ID in the source URL", () => {
    expect(videoCropPoster("a/b c", "portrait")).toContain(`${FOUND_BASE}/a%2Fb%20c/footage.mp4`);
  });

  it("defaults to the opening frame (time=0s) — the /log + radio-head behavior unchanged", () => {
    expect(videoCropPoster("ABC123", "portrait")).toContain("time=0s");
  });

  it("threads the offset frame for a mid-segment joiner (the shared-broadcast poster)", () => {
    expect(videoCropPoster("ABC123", "landscape", undefined, 40)).toBe(
      `${FOUND_BASE}/cdn-cgi/media/fit=cover,width=1920,height=1080,mode=frame,time=40s,format=jpg/${FOUND_BASE}/ABC123/footage.mp4?v=1`,
    );
    expect(videoCropPoster("ABC123", "portrait", 720, 12.9)).toContain("time=12s");
  });

  it("never emits a negative time", () => {
    expect(videoCropPoster("ABC123", "portrait", undefined, -5)).toContain("time=0s");
  });
});

describe("videoClipCrop", () => {
  it("builds one combined crop+strip+clip beginning at the offset (landscape)", () => {
    expect(videoClipCrop("ABC123", "landscape", 40, undefined, 20)).toBe(
      `${FOUND_BASE}/cdn-cgi/media/fit=cover,width=1920,height=1080,audio=false,time=40s,duration=20s/${FOUND_BASE}/ABC123/footage.mp4?v=1`,
    );
  });

  it("derives the portrait height from the 16/9 ratio at a ladder width", () => {
    expect(videoClipCrop("ABC123", "portrait", 10, 720, 30)).toBe(
      `${FOUND_BASE}/cdn-cgi/media/fit=cover,width=720,height=1280,audio=false,time=10s,duration=30s/${FOUND_BASE}/ABC123/footage.mp4?v=1`,
    );
  });

  it("is ONE transform, never nested, with a single ?v (the no-nesting rule)", () => {
    const url = videoClipCrop("ABC123", "landscape", 40);
    expect(url.match(/cdn-cgi\/media/g)).toHaveLength(1);
    expect(url.match(/\?v=/g)).toHaveLength(1);
    expect(url).toContain("audio=false");
  });

  it("defaults the duration to the 60s MT max", () => {
    expect(videoClipCrop("ABC123", "landscape", 40)).toContain("duration=60s");
  });

  it("clamps the duration into the CF MT [1, 60] window", () => {
    expect(videoClipCrop("ABC123", "landscape", 40, undefined, 120)).toContain("duration=60s");
    expect(videoClipCrop("ABC123", "landscape", 40, undefined, 0)).toContain("duration=1s");
  });

  it("floors the start to whole seconds and never goes negative", () => {
    expect(videoClipCrop("ABC123", "landscape", 12.9)).toContain("time=12s");
    expect(videoClipCrop("ABC123", "landscape", -5)).toContain("time=0s");
  });

  it("rides the cache-bust token so a re-rendered master re-keys the clip", () => {
    expect(videoClipCrop("ABC123", "landscape", 40)).toContain("/footage.mp4?v=");
  });

  it("encodes the Log ID in the source URL", () => {
    expect(videoClipCrop("a/b c", "portrait", 10)).toContain(`${FOUND_BASE}/a%2Fb%20c/footage.mp4`);
  });
});

describe("videoAudioStripped", () => {
  it("strips audio at the native 1080 portrait width (≥720p for TikTok)", () => {
    const source = `${FOUND_BASE}/ABC123/footage.social.mp4`;
    expect(videoAudioStripped(source)).toBe(
      `${FOUND_BASE}/cdn-cgi/media/mode=video,audio=false,width=1080/${source}?v=1`,
    );
  });

  it("requests an explicit width so the rendition is never the degenerate MT default", () => {
    const source = `${FOUND_BASE}/ABC123/footage.social.mp4`;
    expect(videoAudioStripped(source)).toContain("width=1080");
  });
});

describe("videoPoster", () => {
  it("builds a same-zone mode=frame transform for a cheap opening still", () => {
    expect(videoPoster("ABC123")).toBe(
      `${FOUND_BASE}/cdn-cgi/media/mode=frame,time=0s,format=jpg/${FOUND_BASE}/ABC123/footage.mp4?v=1`,
    );
  });

  it("encodes the Log ID in the source URL", () => {
    expect(videoPoster("a/b c")).toBe(
      `${FOUND_BASE}/cdn-cgi/media/mode=frame,time=0s,format=jpg/${FOUND_BASE}/a%2Fb%20c/footage.mp4?v=1`,
    );
  });
});

describe("albumCoverAtSize", () => {
  const HASH = "18c0fd64aad5d4fb51a499b0";
  const stored = `https://i.scdn.co/image/ab67616d00001e02${HASH}`;

  it("rewrites the size-code prefix to the small (64²) rendition", () => {
    expect(albumCoverAtSize(stored, "small")).toBe(
      `https://i.scdn.co/image/ab67616d00004851${HASH}`,
    );
  });

  it("rewrites to the large (640²) rendition", () => {
    expect(albumCoverAtSize(stored, "large")).toBe(
      `https://i.scdn.co/image/ab67616d0000b273${HASH}`,
    );
  });

  it("rewrites to the medium (300²) rendition", () => {
    expect(albumCoverAtSize(stored, "medium")).toBe(
      `https://i.scdn.co/image/ab67616d00001e02${HASH}`,
    );
    expect(albumCoverAtSize(stored, "tile")).toBe(
      `https://i.scdn.co/image/ab67616d00001e02${HASH}`,
    );
  });

  it("re-sizes whatever source code is stored, not just the 300² variant", () => {
    const big = `https://i.scdn.co/image/ab67616d0000b273${HASH}`;
    expect(albumCoverAtSize(big, "small")).toBe(`https://i.scdn.co/image/ab67616d00004851${HASH}`);
  });

  it("passes a non-Spotify URL through untouched", () => {
    const deezer = "https://e-cdns-images.dzcdn.net/images/cover/abc/250x250-000000-80-0-0.jpg";
    expect(albumCoverAtSize(deezer, "small")).toBe(deezer);
  });

  it("chooses Cover Art Archive thumbnails for display tiles and larger covers", () => {
    const front = "https://coverartarchive.org/release/99b09d02-9cc9-3fed-8431-f162165a9371/front";

    expect(albumCoverAtSize(`${front}-500`, "small")).toBe(`${front}-250`);
    expect(albumCoverAtSize(`${front}-500`, "tile")).toBe(`${front}-250`);
    expect(albumCoverAtSize(`${front}-500`, "medium")).toBe(`${front}-500`);
    expect(albumCoverAtSize(`${front}-500`, "large")).toBe(`${front}-500`);
    expect(albumCoverAtSize(front, "large")).toBe(front);
    expect(albumCoverAtSize(`${front}-500`, "xl")).toBe(`${front}-1200`);
    expect(albumCoverAtSize(`${front}?v=1`, "small")).toBe(`${front}-250?v=1`);
  });

  it("leaves unrelated Cover Art Archive URLs unchanged", () => {
    const back =
      "https://coverartarchive.org/release/99b09d02-9cc9-3fed-8431-f162165a9371/back-500";

    expect(albumCoverAtSize(back, "small")).toBe(back);
  });

  it("passes an unparseable Spotify URL through untouched", () => {
    const odd = "https://i.scdn.co/image/not-a-cover-id";
    expect(albumCoverAtSize(odd, "small")).toBe(odd);
  });

  it("returns undefined for an undefined input", () => {
    expect(albumCoverAtSize(undefined, "small")).toBeUndefined();
  });
});

describe("trackMedia (unchanged contract)", () => {
  it("returns raw master URLs, never /cdn-cgi/media transforms", () => {
    const media = trackMedia("ABC123");

    expect(media.videoUrl).toBe(`${FOUND_BASE}/ABC123/footage.mp4`);
    expect(media.socialVideoUrl).toBe(`${FOUND_BASE}/ABC123/footage.social.mp4`);
    expect(media.posterUrl).toBe(`${FOUND_BASE}/ABC123/poster.jpg`);
    expect(media.videoUrl).not.toContain("/cdn-cgi/media");
    expect(media.socialVideoUrl).not.toContain("/cdn-cgi/media");
    expect(media.posterUrl).not.toContain("/cdn-cgi/media");
  });

  it("returns the BARE observation audio URL (the admin-overwrite source of truth)", () => {
    expect(trackMedia("ABC123").observationAudioUrl).toBe(`${FOUND_BASE}/ABC123/observation.mp3`);
    expect(trackMedia("ABC123").observationAudioUrl).not.toContain("?v=");
  });
});

describe("versionedObservationAudioUrl", () => {
  const bare = `${FOUND_BASE}/ABC123/observation.mp3`;

  it("appends ?v=<epoch-ms of generatedAt> to the bare URL", () => {
    const generatedAt = "2026-06-21T10:00:00.000Z";
    expect(versionedObservationAudioUrl(bare, generatedAt)).toBe(
      `${bare}?v=${Date.parse(generatedAt)}`,
    );
  });

  it("CHANGES the URL when observation_generated_at changes (a re-observe re-keys the cache)", () => {
    const before = versionedObservationAudioUrl(bare, "2026-06-21T10:00:00.000Z");
    const after = versionedObservationAudioUrl(bare, "2026-06-21T12:30:00.000Z");

    expect(before).not.toBe(after);
    expect(before).toContain("?v=");
    expect(after).toContain("?v=");
  });

  it("returns undefined for a finding with no observation (no broken URL)", () => {
    expect(versionedObservationAudioUrl(undefined, "2026-06-21T10:00:00.000Z")).toBeUndefined();
  });

  it("returns the bare URL unchanged when no timestamp is present (no dangling ?v=)", () => {
    expect(versionedObservationAudioUrl(bare, undefined)).toBe(bare);
    expect(versionedObservationAudioUrl(bare, undefined)).not.toContain("?v=");
  });

  it("returns the bare URL unchanged when the timestamp is unparseable", () => {
    expect(versionedObservationAudioUrl(bare, "not-a-date")).toBe(bare);
  });
});

describe("videoPurgeUrls", () => {
  const LOG_ID = "004.7.2I";

  it("always includes both R2 masters and the audio-stripped social cut", () => {
    const media = trackMedia(LOG_ID);

    for (const squared of [true, false]) {
      const urls = videoPurgeUrls(LOG_ID, { squared });

      expect(urls).toContain(media.videoUrl);
      expect(urls).toContain(media.socialVideoUrl);
      expect(urls).toContain(videoAudioStripped(media.socialVideoUrl));
    }
  });

  it("always includes the bundle's static images (the agents' diversity-check reads)", () => {
    const media = trackMedia(LOG_ID);

    for (const squared of [true, false]) {
      const urls = videoPurgeUrls(LOG_ID, { squared });

      expect(urls).toContain(media.posterUrl);
      expect(urls).toContain(media.coverUrl);
    }
  });

  it("returns a de-duplicated set (no URL listed twice)", () => {
    for (const squared of [true, false]) {
      const urls = videoPurgeUrls(LOG_ID, { squared });

      expect(new Set(urls).size).toBe(urls.length);
    }
  });

  it("legacy: every ladder rendition off footage.mp4 plus the opening poster", () => {
    const urls = videoPurgeUrls(LOG_ID, { squared: false });

    for (const width of [360, 480, 720, 1080] as const) {
      expect(urls).toContain(videoRendition(LOG_ID, { width }));
    }

    expect(urls).toContain(videoPoster(LOG_ID));
  });

  it("legacy: does NOT include the square-crop renditions", () => {
    const urls = videoPurgeUrls(LOG_ID, { squared: false });

    expect(urls).not.toContain(videoCrop(LOG_ID, "portrait"));
    expect(urls).not.toContain(videoCrop(LOG_ID, "landscape"));
  });

  it("squared: includes both orientations × ladder + native crops, silent + poster", () => {
    const urls = videoPurgeUrls(LOG_ID, { squared: true });

    for (const orientation of ["landscape", "portrait"] as const) {
      expect(urls).toContain(videoCrop(LOG_ID, orientation));
      expect(urls).toContain(videoCrop(LOG_ID, orientation, undefined, true));
      expect(urls).toContain(videoCropPoster(LOG_ID, orientation));

      for (const width of [360, 480, 720, 1080] as const) {
        expect(urls).toContain(videoCrop(LOG_ID, orientation, width));
        expect(urls).toContain(videoCrop(LOG_ID, orientation, width, true));
        expect(urls).toContain(videoCropPoster(LOG_ID, orientation, width));
      }
    }
  });

  it("squared: does NOT include the legacy width-ladder renditions", () => {
    const urls = videoPurgeUrls(LOG_ID, { squared: true });

    expect(urls).not.toContain(videoRendition(LOG_ID, { width: 720 }));
    expect(urls).not.toContain(videoPoster(LOG_ID));
  });

  it("stays within two Cloudflare purge requests (the helper chunks at 30 URLs)", () => {
    expect(videoPurgeUrls(LOG_ID, { squared: true }).length).toBeLessThanOrEqual(60);
    expect(videoPurgeUrls(LOG_ID, { squared: true }).length).toBe(32);
  });
});

describe("videoVersion (the transform vintage token)", () => {
  const STAMP = "2026-07-02T08:00:30.940Z";
  const EPOCH = Date.parse(STAMP);

  it("parses a videoSquaredAt/updatedAt stamp to its epoch", () => {
    expect(videoVersion(STAMP)).toBe(EPOCH);
  });

  it("is undefined (-> the constant token) for absent or garbage stamps", () => {
    expect(videoVersion(undefined)).toBeUndefined();
    expect(videoVersion(null)).toBeUndefined();
    expect(videoVersion("")).toBeUndefined();
    expect(videoVersion("not-a-date")).toBeUndefined();
  });

  it("rides every transform source as ?v=<epoch>; absent keeps the constant", () => {
    expect(videoCrop("004.7.2I", "portrait", 720, false, EPOCH)).toContain(`?v=${EPOCH}`);
    expect(videoCrop("004.7.2I", "portrait", 720)).toContain("?v=1");
    expect(videoCropPoster("004.7.2I", "portrait", 720, 0, EPOCH)).toContain(`?v=${EPOCH}`);
    expect(videoRendition("004.7.2I", { version: EPOCH, width: 720 })).toContain(`?v=${EPOCH}`);
    expect(videoPoster("004.7.2I", undefined, EPOCH)).toContain(`?v=${EPOCH}`);
    expect(videoClipCrop("004.7.2I", "portrait", 5, undefined, 60, EPOCH)).toContain(`?v=${EPOCH}`);
    expect(videoAudioStripped(`${FOUND_BASE}/004.7.2I/footage.social.mp4`, EPOCH)).toContain(
      `?v=${EPOCH}`,
    );
  });

  it("videoPurgeUrls carries the vintage on every transform and never on bare objects", () => {
    const media = trackMedia("004.7.2I");
    const urls = videoPurgeUrls("004.7.2I", { squared: true, version: EPOCH });
    const transforms = urls.filter((u) => u.includes("/cdn-cgi/media/"));
    const bare = urls.filter((u) => !u.includes("/cdn-cgi/media/"));

    expect(transforms.length).toBeGreaterThan(0);

    for (const u of transforms) {
      expect(u).toContain(`?v=${EPOCH}`);
    }

    for (const u of bare) {
      expect(u).not.toContain("?v=");
    }

    expect(bare).toContain(media.videoUrl);
    expect(bare).toContain(media.posterUrl);
  });
});

const KEY = "albums/some-album.jpg";

describe("ownedCoverUrl — Cloudflare Images transform", () => {
  it("builds a /cdn-cgi/image URL at the requested rung, ?v riding the source", () => {
    const url = ownedCoverUrl(KEY, "2026-07-13T00:00:00.000Z", "large");
    const v = Date.parse("2026-07-13T00:00:00.000Z");

    expect(url).toBe(
      `${FOUND_BASE}/cdn-cgi/image/width=640,format=auto/${FOUND_BASE}/albums/some-album.jpg?v=${v}`,
    );
  });

  it("maps each ladder rung to its width", () => {
    expect(ownedCoverUrl(KEY, "x", "small")).toContain("width=64,");
    expect(ownedCoverUrl(KEY, "x", "medium")).toContain("width=300,");
    expect(ownedCoverUrl(KEY, "x", "xl")).toContain("width=1200,");
  });

  it("returns undefined when there is no owned master", () => {
    expect(ownedCoverUrl(null, "x", "large")).toBeUndefined();
  });

  it("floors a null vintage to the constant bust rather than failing", () => {
    expect(ownedCoverUrl(KEY, null, "large")).toBe(
      `${FOUND_BASE}/cdn-cgi/image/width=640,format=auto/${FOUND_BASE}/albums/some-album.jpg?v=1`,
    );
  });

  it("busts the rendition cache when the vintage changes (the ?v bust)", () => {
    const a = ownedCoverUrl(KEY, "2026-07-13T00:00:00.000Z", "large");
    const b = ownedCoverUrl(KEY, "2026-07-14T00:00:00.000Z", "large");

    expect(a).not.toBe(b);
  });
});

describe("labelLogoUrl — the label logo on the owned-cover ladder", () => {
  const LOGO = "labels/hospital-records.jpg";

  it("re-sizes through albumCoverAtSize like any other owned master", () => {
    const large = labelLogoUrl(LOGO, "2026-07-13T00:00:00.000Z");

    expect(albumCoverAtSize(large, "small")).toContain("width=64,");
    expect(albumCoverAtSize(large, "small")).toContain("labels/hospital-records.jpg?v=");
  });
});

describe("albumCoverAtSize — resizes BOTH providers", () => {
  it("rewrites an owned-master transform width to the requested rung", () => {
    const large = ownedCoverUrl(KEY, "2026-07-13T00:00:00.000Z", "large");

    expect(albumCoverAtSize(large, "small")).toContain("width=64,");
    expect(albumCoverAtSize(large, "tile")).toContain("width=300,");

    expect(albumCoverAtSize(large, "small")).toContain("?v=");
  });

  it("still swaps a Spotify album-art prefix (xl clamps to 640)", () => {
    const spotify = "https://i.scdn.co/image/ab67616d00001e02cafef00d";

    expect(albumCoverAtSize(spotify, "small")).toBe(
      "https://i.scdn.co/image/ab67616d00004851cafef00d",
    );
    expect(albumCoverAtSize(spotify, "xl")).toBe(
      "https://i.scdn.co/image/ab67616d0000b273cafef00d",
    );
  });

  it("swaps a Spotify ARTIST-portrait prefix down its own ladder", () => {
    const portrait = "https://i.scdn.co/image/ab6761610000e5ebcafef00d";

    expect(albumCoverAtSize(portrait, "medium")).toBe(
      "https://i.scdn.co/image/ab67616100005174cafef00d",
    );

    expect(albumCoverAtSize(portrait, "small")).toBe(
      "https://i.scdn.co/image/ab6761610000f178cafef00d",
    );

    expect(albumCoverAtSize(portrait, "xl")).toBe(portrait);
  });

  it("upgrades a stored small portrait back to the large rung", () => {
    expect(albumCoverAtSize("https://i.scdn.co/image/ab6761610000f178cafef00d", "large")).toBe(
      "https://i.scdn.co/image/ab6761610000e5ebcafef00d",
    );
  });

  it("passes a non-provider URL through untouched", () => {
    const bare = "https://found.fluncle.com/labels/some-label.jpg";

    expect(albumCoverAtSize(bare, "small")).toBe(bare);
  });
});

describe("hubCoverSrcSet", () => {
  it("offers a 128px owned image for a 104px tile and a sharper 300px candidate", () => {
    const large = ownedCoverUrl(KEY, "2026-07-13T00:00:00.000Z", "large");

    expect(albumCoverAtSize(large, "hub")).toContain("width=128,");
    expect(hubCoverSrcSet(large)).toBe(
      `${albumCoverAtSize(large, "hub")?.replaceAll(",", "%2C")} 128w, ${albumCoverAtSize(large, "tile")?.replaceAll(",", "%2C")} 300w`,
    );
  });

  it("uses the portrait ladder and keeps unknown image dimensions out of srcset", () => {
    const portrait = "https://i.scdn.co/image/ab6761610000e5ebcafef00d";

    expect(hubCoverSrcSet(portrait)).toBe(
      `${albumCoverAtSize(portrait, "hub")} 160w, ${albumCoverAtSize(portrait, "tile")} 320w`,
    );
    expect(hubCoverSrcSet("https://example.com/cover.jpg")).toBeUndefined();
  });

  it("uses each provider's actual artwork widths", () => {
    const spotify = "https://i.scdn.co/image/ab67616d0000b273cafef00d";
    const archive =
      "https://coverartarchive.org/release/99b09d02-9cc9-3fed-8431-f162165a9371/front";

    expect(hubCoverSrcSet(spotify)).toBe(
      `${albumCoverAtSize(spotify, "small")} 64w, ${albumCoverAtSize(spotify, "tile")} 300w`,
    );
    expect(hubCoverSrcSet(archive)).toBe(
      `${albumCoverAtSize(archive, "hub")} 250w, ${albumCoverAtSize(archive, "medium")} 500w`,
    );
  });
});

describe("freshStandoutSrcSet", () => {
  it("retains mobile owned-image candidates and adds a desktop-density source", () => {
    const image = ownedCoverUrl(KEY, "2026-07-13T00:00:00.000Z", "large");

    expect(freshStandoutSrcSet(image)).toBe(
      `${hubCoverSrcSet(image)}, ${albumCoverAtSize(image, "large")?.replaceAll(",", "%2C")} 640w`,
    );
  });

  it("uses the larger Spotify and Cover Art Archive renditions when available", () => {
    const portrait = "https://i.scdn.co/image/ab6761610000e5ebcafef00d";
    const archive =
      "https://coverartarchive.org/release/99b09d02-9cc9-3fed-8431-f162165a9371/front";

    expect(freshStandoutSrcSet(portrait)).toBe(
      `${hubCoverSrcSet(portrait)}, ${albumCoverAtSize(portrait, "large")} 640w`,
    );
    expect(freshStandoutSrcSet(archive)).toBe(
      `${hubCoverSrcSet(archive)}, ${albumCoverAtSize(archive, "xl")} 1200w`,
    );
    expect(freshStandoutSrcSet("https://example.com/image.jpg")).toBeUndefined();
  });
});

describe("bestAlbumCoverUrl — owned master preferred, Spotify floor", () => {
  it("serves the owned master (640) when the album resolved one", () => {
    const url = bestAlbumCoverUrl({
      imageKey: KEY,
      imageState: "resolved",
      imageUpdatedAt: "2026-07-13T00:00:00.000Z",
      spotifyUrl: "https://i.scdn.co/image/ab67616d00001e02cafe",
    });

    expect(url).toContain("/cdn-cgi/image/width=640,");
  });

  it("falls through to the Spotify 640 chain when there is no owned master", () => {
    const url = bestAlbumCoverUrl({
      imageKey: null,
      imageState: "pending",
      imageUpdatedAt: null,
      spotifyUrl: "https://i.scdn.co/image/ab67616d00001e02cafe",
    });

    expect(url).toBe("https://i.scdn.co/image/ab67616d0000b273cafe");
  });
});

describe("bestArtistAvatarUrl — owned master preferred, raw avatar floor", () => {
  it("serves the owned master when resolved", () => {
    const url = bestArtistAvatarUrl({
      imageKey: "artists/some-artist.jpg",
      imageState: "resolved",
      imageUpdatedAt: "2026-07-13T00:00:00.000Z",
      imageUrl: "https://i.scdn.co/image/ab6761610000e5ebcafe",
    });

    expect(url).toContain("/cdn-cgi/image/width=640,format=auto/");
    expect(url).toContain("artists/some-artist.jpg");
  });

  it("falls back to the Spotify portrait at the large rung when unowned", () => {
    const raw = "https://i.scdn.co/image/ab6761610000e5ebcafe";
    const url = bestArtistAvatarUrl({
      imageKey: null,
      imageState: "pending",
      imageUpdatedAt: null,
      imageUrl: raw,
    });

    expect(url).toBe(raw);
  });

  it("normalises a stored small portrait UP to the large rung", () => {
    const url = bestArtistAvatarUrl({
      imageKey: null,
      imageState: "pending",
      imageUpdatedAt: null,
      imageUrl: "https://i.scdn.co/image/ab6761610000f178cafe",
    });

    expect(url).toBe("https://i.scdn.co/image/ab6761610000e5ebcafe");
  });
});

describe("srcset candidate separation", () => {
  it.each([coverSrcSet, hubCoverSrcSet, freshStandoutSrcSet])(
    "keeps every comma-delimited candidate absolute and width-qualified",
    (build) => {
      const source = ownedCoverUrl("albums/cover,one.jpg", undefined);
      const candidates = (build(source) ?? "").split(",").map((value) => value.trim());
      expect(candidates.length).toBeGreaterThan(1);
      for (const candidate of candidates) {
        expect(candidate).toMatch(/^https:\/\/\S+ \d+w$/);
        const url = candidate.split(" ")[0] ?? "";
        expect(decodeURIComponent(url)).toContain("format=auto/");
      }
    },
  );
});
