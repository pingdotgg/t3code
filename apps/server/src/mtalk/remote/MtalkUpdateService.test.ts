// @effect-diagnostics-next-line nodeBuiltinImport:off -- Mocks local build metadata reads without touching an installed app.
import * as NodeFS from "node:fs";
import { expect, it, vi } from "vite-plus/test";
import { readBundledBuildInfo } from "./MtalkUpdateService.ts";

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
    expect(readBundledBuildInfo()).toMatchObject({ commit: null, builtAt: null });
    Object.defineProperty(process, "resourcesPath", {
      configurable: true,
      value: "/example/mTalk.app/Contents/Resources",
    });
    expect(readBundledBuildInfo()).toMatchObject({
      commit: installed.commit,
      builtAt: installed.builtAt,
    });
  } finally {
    if (prior) Object.defineProperty(process, "resourcesPath", prior);
    else Reflect.deleteProperty(process, "resourcesPath");
  }
});
