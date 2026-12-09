import { slugify } from "@fluncle/contracts/util/galaxy-slug";
import { TRACK_ID_PATTERN } from "./track-id-pattern";

const ENTITY_FRESH_FEED_SUFFIX = "/fresh.xml";

export function isMalformedEntityPagePath(pathname: string): boolean {
  const match = /^\/(album|artist|label|track)\/(.*)$/.exec(pathname);

  if (!match) {
    return false;
  }

  let raw = (match[2] ?? "").replace(/\/+$/, "");

  if ((match[1] === "artist" || match[1] === "label") && raw.endsWith(ENTITY_FRESH_FEED_SUFFIX)) {
    raw = raw.slice(0, -ENTITY_FRESH_FEED_SUFFIX.length);
  }

  let value: string;

  try {
    value = decodeURIComponent(raw);
  } catch {
    return true;
  }

  if (/[/=:]|https/i.test(value)) {
    return true;
  }

  if (match[1] === "track") {
    return !TRACK_ID_PATTERN.test(value);
  }

  return !value || slugify(value) !== value;
}
