import { describe, expect, it } from "vitest";
import { openTarget } from "./open-target";

describe("openTarget", () => {
  it("canonicalizes allowed relative paths and preserves the query", () => {
    expect(openTarget("/events/166525?foo=bar%20baz")).toBe("https://connect-ph.beinsports.com/en/events/166525?foo=bar%20baz");
    expect(openTarget("/en/videos/example")).toBe("https://connect-ph.beinsports.com/en/videos/example");
    expect(openTarget("/tv")).toBe("https://connect-ph.beinsports.com/en/tv");
    expect(openTarget("chatgpt")).toBe("https://chatgpt.com/");
  });
  it("rejects external URLs, traversal and unsafe encodings", () => {
    for (const value of ["https://evil.test/en/events/1", "//evil.test/events/1", "/events/../admin", "/events/%2e%2e", "/events/1#fragment", "/events/1?x=%0a"]) expect(openTarget(value)).toBeNull();
  });
});
