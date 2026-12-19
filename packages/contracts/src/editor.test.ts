import { describe, expect, it } from "vite-plus/test";

import { isLocalEditorFileUrl } from "./editor.ts";

describe("isLocalEditorFileUrl", () => {
  it.each([
    "vscode://file/Users/alice/app.ts",
    "vscode://file/tmp/my%20file.ts",
    "vscode://file/C:/repo/app.ts",
    "cursor://file/c:/repo/app.ts",
  ])("accepts local path %s", (href) => {
    expect(isLocalEditorFileUrl(new URL(href))).toBe(true);
  });

  it.each([
    "vscode://file//host/share/x",
    "cursor://file//192.0.2.1/share/file",
    "vscode://file/\\\\host\\share\\x",
    "vscode://file/\\host\\share\\x",
    "vscode://file/%2f/host/share/x",
    "vscode://file/%2f%2fhost/share/x",
    "vscode://file/%5c%5chost/share/x",
    "vscode://file/%2f%5chost/share/x",
    "vscode://file/tmp/file%",
    "vscode://file/tmp/%FF",
  ])("rejects network shares and malformed paths (%s)", (href) => {
    expect(isLocalEditorFileUrl(new URL(href))).toBe(false);
  });
});
