import { describe, expect, it } from "vite-plus/test";

import { sanitizeOpenUiUrl } from "./openUiUrl";

describe("sanitizeOpenUiUrl", () => {
  it.each([
    ["https://example.com/a?b=1#c", "https://example.com/a?b=1#c"],
    ["http://example.com", "http://example.com/"],
    ["  https://example.com/x  ", "https://example.com/x"],
    ["HTTPS://EXAMPLE.com/Path", "https://example.com/Path"],
    ["MailTo:dev@example.com?subject=Hi", "mailto:dev@example.com?subject=Hi"],
  ])("opens %j", (input, href) => {
    expect(sanitizeOpenUiUrl(input)).toBe(href);
  });

  it.each([
    "javascript:alert(1)",
    "JavaScript:alert(1)",
    "  javascript:alert(1)",
    "data:text/html,<script>alert(1)</script>",
    "vbscript:msgbox(1)",
    "file:///etc/passwd",
    "blob:https://example.com/uuid",
    "ftp://example.com/file",
    "tel:+15555550100",
    "sms:+15555550100",
    "ws://example.com",
    "about:blank",
    "//evil.com/path",
    "/relative/path",
    "example.com",
    "",
    "   ",
    "https://",
  ])("refuses %j", (input) => {
    expect(sanitizeOpenUiUrl(input)).toBeNull();
  });

  it.each([
    ["tab inside the scheme", "java\tscript:alert(1)"],
    ["newline inside the scheme", "java\nscript:alert(1)"],
    ["carriage return inside the scheme", "java\rscript:alert(1)"],
    ["tab inside an allowed scheme", "ht\ttps://example.com"],
    ["space inside the url", "https://example.com/a b"],
    ["null byte", "https://example.com/\u0000"],
    ["zero-width space before the scheme", "​javascript:alert(1)"],
    ["zero-width joiner inside the scheme", "ja‍vascript:alert(1)"],
    ["byte order mark inside", "https://exa﻿mple.com"],
    ["fullwidth scheme", "ｈｔｔｐｓ://example.com"],
    ["fullwidth colon", "https：//example.com"],
    ["dotless i scheme", "javascrıpt:alert(1)"],
    ["backslash host", "\\\\evil.com\\share"],
  ])("refuses %s", (_label, input) => {
    expect(sanitizeOpenUiUrl(input)).toBeNull();
  });

  it("refuses values that are not strings", () => {
    expect(sanitizeOpenUiUrl(undefined)).toBeNull();
    expect(sanitizeOpenUiUrl(null)).toBeNull();
    expect(sanitizeOpenUiUrl(42)).toBeNull();
    expect(sanitizeOpenUiUrl({ href: "https://example.com" })).toBeNull();
    expect(sanitizeOpenUiUrl(["https://example.com"])).toBeNull();
  });

  it("returns the parsed href, not the model's string", () => {
    expect(sanitizeOpenUiUrl("https://EXAMPLE.com:443/a/../b")).toBe("https://example.com/b");
  });
});
