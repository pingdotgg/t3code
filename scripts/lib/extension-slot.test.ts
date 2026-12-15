// oxlint-disable effecttsgo/node-builtin-import -- Exercises the build helper against temporary directories.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";

import {
  EXTENSION_DIR_ENV,
  extensionSlotPlugin,
  resolveExtensionSlot,
  WEB_UI_SPECIFIER,
} from "./extension-slot.ts";

const FIXTURE = NodePath.resolve(
  import.meta.dirname,
  "../../packages/extension-api/fixtures/example",
);
const HOST = NodePath.resolve(import.meta.dirname, "../../apps/server/src/bin.ts");

const temporary: Array<string> = [];
afterEach(() => {
  for (const directory of temporary.splice(0)) NodeFS.rmSync(directory, { recursive: true });
});

/** Records what the plugin asks the bundler to resolve on its behalf. */
const context = () => {
  const asked: Array<{ source: string; importer: string | undefined }> = [];
  return {
    asked,
    resolve: async (source: string, importer?: string) => {
      asked.push({ source, importer });
      return { id: `resolved:${source}` };
    },
  };
};

describe("resolveExtensionSlot", () => {
  it("is null without the variable", () => {
    expect(resolveExtensionSlot({})).toBeNull();
    expect(resolveExtensionSlot({ [EXTENSION_DIR_ENV]: "  " })).toBeNull();
  });

  it("finds the three entries and refuses an incomplete directory", () => {
    const slot = resolveExtensionSlot({ [EXTENSION_DIR_ENV]: FIXTURE });
    expect(slot?.entries).toEqual({
      contracts: NodePath.join(FIXTURE, "contracts.ts"),
      server: NodePath.join(FIXTURE, "server.ts"),
      web: NodePath.join(FIXTURE, "web.tsx"),
    });
    const incomplete = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "extension-slot-"));
    temporary.push(incomplete);
    NodeFS.writeFileSync(NodePath.join(incomplete, "contracts.ts"), "");
    expect(() => resolveExtensionSlot({ [EXTENSION_DIR_ENV]: incomplete })).toThrow(/server\.ts/u);
  });
});

describe("extensionSlotPlugin", () => {
  it("leaves the default package alone without an extension", async () => {
    const plugin = extensionSlotPlugin({ hostImporter: HOST, slot: null });
    const bundler = context();
    expect(await plugin.resolveId.call(bundler, "@t3tools/extension/server", HOST)).toBeNull();
    expect(plugin.transform('@import "tailwindcss";', "/repo/apps/web/src/index.css")).toBeNull();
    expect(await plugin.resolveId.call(bundler, WEB_UI_SPECIFIER, HOST)).toMatch(/hostUi\.ts$/u);
  });

  it("points the slot at the extension and resolves its bare imports from the host", async () => {
    const slot = resolveExtensionSlot({ [EXTENSION_DIR_ENV]: FIXTURE });
    const plugin = extensionSlotPlugin({ hostImporter: HOST, slot });
    const bundler = context();
    expect(await plugin.resolveId.call(bundler, "@t3tools/extension/web", HOST)).toBe(
      NodePath.join(FIXTURE, "web.tsx"),
    );
    const fromExtension = NodePath.join(FIXTURE, "server.ts");
    expect(await plugin.resolveId.call(bundler, "effect/Schema", fromExtension)).toEqual({
      id: "resolved:effect/Schema",
    });
    expect(await plugin.resolveId.call(bundler, "./contracts.ts", fromExtension)).toBeNull();
    expect(await plugin.resolveId.call(bundler, "effect/Schema", HOST)).toBeNull();
    expect(bundler.asked).toEqual([{ source: "effect/Schema", importer: HOST }]);
    expect(
      plugin.transform('@import "tailwindcss";', "/repo/apps/web/src/index.css")?.code,
    ).toContain(`@source ${JSON.stringify(FIXTURE)};`);
  });
});
