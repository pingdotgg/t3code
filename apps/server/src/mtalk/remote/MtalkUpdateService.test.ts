// @effect-diagnostics-next-line nodeBuiltinImport:off -- Mocks local build metadata reads without touching an installed app.
import * as NodeFS from "node:fs";
import { expect, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import * as Effect from "effect/Effect";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as MtalkUpdateService from "./MtalkUpdateService.ts";

vi.mock("node:fs", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:fs")>()),
  readFileSync: vi.fn(),
  existsSync: vi.fn(),
}));

it("reports source runs as dev even with an installed app, and reads the running bundle's stamp", () => {
  const installed = {
    commit: "abcdef123456",
    builtAt: "2026-12-05T12:00:00Z",
    githubClientId: "test-client",
  };
  vi.mocked(NodeFS.readFileSync).mockReturnValue(JSON.stringify(installed));
  vi.mocked(NodeFS.existsSync).mockReturnValue(true);
  const prior = Object.getOwnPropertyDescriptor(process, "resourcesPath");
  try {
    Object.defineProperty(process, "resourcesPath", { configurable: true, value: undefined });
    expect(MtalkUpdateService.readAboutBuildInfo()).toMatchObject({ commit: null, builtAt: null });
    Object.defineProperty(process, "resourcesPath", {
      configurable: true,
      value: "/example/mTalk.app/Contents/Resources",
    });
    expect(MtalkUpdateService.readAboutBuildInfo()).toMatchObject({
      commit: installed.commit,
      builtAt: installed.builtAt,
    });
  } finally {
    if (prior) Object.defineProperty(process, "resourcesPath", prior);
    else Reflect.deleteProperty(process, "resourcesPath");
  }
});

it.effect("keeps the installed release's update status on a source server", () =>
  Effect.gen(function* () {
    const installed = {
      releaseTag: "v1.2.3",
      commit: "abcdef123456",
      builtAt: "2026-12-05T12:00:00Z",
      arch: "arm64",
    };
    vi.mocked(NodeFS.readFileSync).mockReturnValue(JSON.stringify(installed));
    vi.mocked(NodeFS.existsSync).mockReturnValue(true);
    using _platform = vi.spyOn(HostProcess.Platform, "defaultValue").mockReturnValue("darwin");
    using _fetch = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(
        JSON.stringify({
          tag_name: installed.releaseTag,
          assets: [
            {
              name: "mTalk-darwin-arm64.tar.gz",
              browser_download_url: "https://example.test/app.tar.gz",
            },
            { name: "SHA256SUMS", browser_download_url: "https://example.test/SHA256SUMS" },
          ],
        }),
        { status: 200 },
      ),
    );
    const prior = Object.getOwnPropertyDescriptor(process, "resourcesPath");
    try {
      Object.defineProperty(process, "resourcesPath", { configurable: true, value: undefined });
      expect(MtalkUpdateService.readBundledBuildInfo()).toMatchObject(installed);
      expect(MtalkUpdateService.readAboutBuildInfo()).toEqual({ commit: null, builtAt: null });
      const status = yield* Effect.gen(function* () {
        return yield* (yield* MtalkUpdateService.MtalkUpdateService).check();
      }).pipe(Effect.provide(MtalkUpdateService.layer));
      expect(status.current.releaseTag).toBe(installed.releaseTag);
      expect(status.updateAvailable).toBe(false);
    } finally {
      if (prior) Object.defineProperty(process, "resourcesPath", prior);
      else Reflect.deleteProperty(process, "resourcesPath");
    }
  }),
);
