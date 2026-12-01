// @effect-diagnostics nodeBuiltinImport:off - These assertions read static repository files synchronously.
import * as NodeFS from "node:fs";
import { describe, expect, it } from "vite-plus/test";

const source = (path: string) =>
  NodeFS.readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

const consumers = [
  "apps/desktop/package.json",
  "apps/desktop/resources/linux/com.t3tools.t3code.metainfo.xml",
  "apps/desktop/scripts/electron-launcher.mjs",
  "apps/mobile/app.config.ts",
  "apps/server/src/cli/browser.ts",
  "apps/server/src/cli/feedback.ts",
  "apps/server/src/cli/triage.ts",
  "apps/web/index.html",
  "apps/web/public/manifest.webmanifest",
  "apps/web/src/branding.ts",
  "packages/provider-core/src/server/runtimeInstructions.ts",
  "packages/provider-core/src/server/orchestrationInstructions.ts",
] as const;

describe("Y3 product identity", () => {
  it.each(consumers)("brands %s without reviving the upstream display name", (path) => {
    const contents = source(path);
    expect(contents).toContain("Y3 Code");
    expect(contents).not.toMatch(/\bT3 Code\b/);
  });

  it("registers native Windows links with the installed executable", () => {
    const installer = source("apps/desktop/resources/installer.nsh");
    expect(installer).toContain(String.raw`Software\Classes\y3code`);
    expect(installer).toContain("$INSTDIR\\${APP_EXECUTABLE_FILENAME}");
    expect(installer).toContain('"URL Protocol" ""');
    expect(installer).toContain("!macro customUnInstall");
  });

  it("does not provision upstream services by copying the example env", () => {
    const assignments = source(".env.example")
      .split("\n")
      .filter((line) => /^\s*[A-Z_]+\s*=/.test(line));
    expect(assignments).toEqual([]);
  });
});
