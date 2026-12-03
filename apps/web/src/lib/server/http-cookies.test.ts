import { describe, expect, it } from "vitest";
import { readCookie } from "./http-cookies";

describe("readCookie", () => {
  it("returns undefined when the request carries no Cookie header", () => {
    expect(readCookie(null, "session")).toBeUndefined();
    expect(readCookie("", "session")).toBeUndefined();
  });

  it("reads the named cookie out of a multi-cookie header", () => {
    expect(readCookie("theme=dark; session=abc; lang=en", "session")).toBe("abc");
    expect(readCookie("theme=dark;session=abc", "session")).toBe("abc");
  });

  it("matches the whole name, never a prefix or suffix of another cookie", () => {
    const header = "xsession=forged; session_old=stale; session=real";

    expect(readCookie(header, "session")).toBe("real");
    expect(readCookie("xsession=forged; session_old=stale", "session")).toBeUndefined();
  });

  it("keeps every '=' after the first as part of the value", () => {
    expect(readCookie("grant=payload.sig==; other=1", "grant")).toBe("payload.sig==");
  });

  it("returns the first occurrence when the name repeats", () => {
    expect(readCookie("session=first; session=second", "session")).toBe("first");
  });

  it("skips a segment with no '=' and an empty value is still a value", () => {
    expect(readCookie("flag; session=abc", "session")).toBe("abc");
    expect(readCookie("flag", "flag")).toBeUndefined();
    expect(readCookie("session=", "session")).toBe("");
  });
});
