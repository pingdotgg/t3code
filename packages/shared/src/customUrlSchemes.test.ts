import { describe, expect, it } from "vite-plus/test";

import {
  findCustomUrlSchemeRule,
  isCustomUrlSchemeAllowed,
  parseCustomUrlSchemeRule,
} from "./customUrlSchemes.ts";

const allowed = (url: string, ...rules: string[]) => isCustomUrlSchemeAllowed(url, rules);

describe("custom URL scheme rules", () => {
  it("allows nothing by default", () => {
    expect(allowed("portfolio://ws/schema")).toBe(false);
    expect(allowed("myapp://open/thing")).toBe(false);
  });

  it("matches scheme, host and path glob", () => {
    expect(allowed("portfolio://ws/schema", "portfolio://ws/*")).toBe(true);
    expect(allowed("portfolio://WS/a/b", "portfolio://ws/*")).toBe(true);
    expect(allowed("myapp://open/thing", "myapp://open/thing")).toBe(true);
  });

  it("matches serialized Unicode hosts and paths without decoding escaped separators", () => {
    expect(allowed("myapp://hôte/café", "myapp://hôte/café")).toBe(true);
    expect(allowed("myapp://h%C3%B4te/caf%C3%A9/test", "myapp://hôte/café/*")).toBe(true);
    expect(allowed("myapp://open/a%2Fb", "myapp://open/a/b")).toBe(false);
  });

  it("matches repeated wildcards without reusing text or backtracking on a long host", () => {
    expect(allowed("myapp://ab/path", "myapp://ab*b/*")).toBe(false);
    expect(allowed("myapp://aXXbYYc/path", "myapp://a**b*c/*")).toBe(true);
    expect(allowed(`myapp://${"a".repeat(5000)}/path`, `myapp://${"*a".repeat(24)}b/*`)).toBe(
      false,
    );
  });

  it("rejects another host, path, or scheme", () => {
    expect(allowed("portfolio://evil/schema", "portfolio://ws/*")).toBe(false);
    expect(allowed("portfolio://ws", "portfolio://ws/*")).toBe(false);
    expect(allowed("myapp://open/other", "myapp://open/thing")).toBe(false);
    expect(allowed("myapp://open/thing/extra", "myapp://open/thing")).toBe(false);
    expect(allowed("other://ws/schema", "portfolio://ws/*")).toBe(false);
  });

  it("does not let dot segments escape a path rule", () => {
    expect(allowed("portfolio://ws/safe/../admin", "portfolio://ws/safe/*")).toBe(false);
    expect(allowed("portfolio://ws/safe/%2e%2e/admin", "portfolio://ws/safe/*")).toBe(false);
  });

  it("allows any host or path when the rule leaves them out", () => {
    expect(allowed("myapp://anything/at/all", "myapp://")).toBe(true);
    expect(allowed("myapp://host/x", "myapp://host")).toBe(true);
    expect(allowed("myapp://other/x", "myapp://host")).toBe(false);
  });

  it("refuses credentials and links without an authority", () => {
    expect(allowed("portfolio://user:pw@ws/schema", "portfolio://ws/*")).toBe(false);
    expect(allowed("portfolio://user@ws/schema", "portfolio://ws/*")).toBe(false);
    expect(allowed("portfolio:ws/schema", "portfolio://")).toBe(false);
  });

  it("allows a query or fragment only when the rule says so", () => {
    expect(allowed("ssh://host/path?", "ssh://host/path")).toBe(false);
    expect(allowed("ssh://host/path#", "ssh://host/path")).toBe(false);
    expect(allowed("portfolio://ws/schema?", "portfolio://ws/*?*")).toBe(true);
    expect(allowed("portfolio://ws/schema#", "portfolio://ws/*#*")).toBe(true);
    expect(allowed("portfolio://ws/schema#part?two", "portfolio://ws/*#*")).toBe(true);
    expect(allowed("portfolio://ws/schema?#", "portfolio://ws/*#*")).toBe(false);
    expect(allowed("portfolio://ws/schema?v=3", "portfolio://ws/*")).toBe(false);
    expect(allowed("portfolio://ws/schema#top", "portfolio://ws/*")).toBe(false);
    expect(allowed("portfolio://ws/schema?v=3", "portfolio://ws/*?*")).toBe(true);
    expect(allowed("portfolio://ws/schema#top", "portfolio://ws/*?*")).toBe(false);
    expect(allowed("portfolio://ws/schema#top", "portfolio://ws/*#*")).toBe(true);
    expect(allowed("portfolio://ws/schema?v=3#top", "portfolio://ws/*?*#*")).toBe(true);
  });

  it("never lets a rule override the hard deny list", () => {
    for (const scheme of [
      "javascript",
      "file",
      "filesystem",
      "devtools",
      "view-source",
      "data",
      "blob",
      "vbscript",
      "http",
      "https",
    ]) {
      expect(parseCustomUrlSchemeRule(`${scheme}://host/path`)).toEqual({
        ok: false,
        error: "blocked-scheme",
      });
      expect(allowed(`${scheme}://host/path`, `${scheme}://host/path`), scheme).toBe(false);
    }
    expect(allowed("javascript:alert(1)", "javascript://")).toBe(false);
  });

  it("allows sensitive handlers only by exact rule", () => {
    for (const rule of ["ssh://", "ssh://host", "ssh://host/*", "smb://*/share", "vnc://h/p?*"]) {
      expect(parseCustomUrlSchemeRule(rule), rule).toEqual({
        ok: false,
        error: "needs-exact-rule",
      });
    }
    expect(allowed("ssh://host/path", "ssh://host/*")).toBe(false);
    expect(allowed("ssh://host/path", "ssh://host/path")).toBe(true);
    expect(allowed("ssh://host/other", "ssh://host/path")).toBe(false);
  });

  it("ignores malformed rules and reports which rule matched", () => {
    for (const rule of [
      "",
      "portfolio",
      "portfolio:/ws",
      "://ws",
      "portfolio://ws path",
      "1x://a",
    ]) {
      expect(parseCustomUrlSchemeRule(rule).ok, rule).toBe(false);
    }
    expect(
      findCustomUrlSchemeRule(new URL("portfolio://ws/schema"), ["bad", "portfolio://ws/*"]),
    ).toBe("portfolio://ws/*");
  });
});
