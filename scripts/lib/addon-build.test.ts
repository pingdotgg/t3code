// oxlint-disable effecttsgo/node-builtin-import -- Exercises the build helper against temporary directories.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";

import {
  ADDON_FILES,
  verifyAddonFiles,
  verifyAddonManifest,
} from "../../packages/contracts/src/addon.ts";
import {
  AddonBuildError,
  buildAddon,
  generateAddonKeyPair,
  signAddonDirectory,
  signAddonManifest,
} from "./addon-build.ts";

const FIXTURE = NodePath.resolve(
  import.meta.dirname,
  "../../packages/extension-api/fixtures/example",
);

const temporary: Array<string> = [];
afterEach(() => {
  for (const directory of temporary.splice(0)) NodeFS.rmSync(directory, { recursive: true });
});
const tempDir = () => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3code-addon-build-"));
  temporary.push(dir);
  return dir;
};

/** An extension directory whose server module also imports `extra`. */
const extensionImporting = (extra: string, into: "server" | "web" = "server") => {
  const dir = tempDir();
  for (const file of ["contracts.ts", "server.ts", "web.tsx"]) {
    NodeFS.copyFileSync(NodePath.join(FIXTURE, file), NodePath.join(dir, file));
  }
  const target = NodePath.join(dir, into === "server" ? "server.ts" : "web.tsx");
  NodeFS.writeFileSync(
    target,
    `import * as Extra from ${JSON.stringify(extra)};\nexport const extra = Extra;\n${NodeFS.readFileSync(target, "utf8")}`,
  );
  return dir;
};

describe("buildAddon", () => {
  it("bundles self-contained modules that read shared modules from the host", async () => {
    const out = tempDir();
    const manifest = await buildAddon({
      extensionDir: FIXTURE,
      outDir: out,
      id: "example",
      truhubVersion: "1.2.3",
    });
    expect(manifest).toMatchObject({
      id: "example",
      truhubVersion: "1.2.3",
      addonVersion: "1.2.3",
    });
    expect(Object.keys(manifest.files).toSorted()).toEqual([...ADDON_FILES].toSorted());
    for (const file of ["server.js", "web.js"]) {
      const code = NodeFS.readFileSync(NodePath.join(out, file), "utf8");
      // No import is left for anything to resolve, and no copy of effect is bundled.
      expect(code).not.toMatch(/\bfrom\s*"|\bimport\s*\(\s*"|\brequire\(\s*"/u);
      expect(code).toContain('get("effect/Schema")');
      expect(code).not.toContain("class SchemaError");
    }
    expect(NodeFS.existsSync(NodePath.join(out, "manifest.sig"))).toBe(false);
  });

  it("fails when the add-on imports a host package outside the allowlist", async () => {
    for (const specifier of ["effect/Cause", "effect", "@t3tools/contracts", "react-dom"]) {
      await expect(
        buildAddon({
          extensionDir: extensionImporting(specifier),
          outDir: tempDir(),
          id: "example",
          truhubVersion: "1.2.3",
        }),
      ).rejects.toThrow(AddonBuildError);
    }
  });

  it("fails when server code imports a module shared with the web only", async () => {
    await expect(
      buildAddon({
        extensionDir: extensionImporting("react"),
        outDir: tempDir(),
        id: "example",
        truhubVersion: "1.2.3",
      }),
    ).rejects.toThrow(/not shared with the add-on's server code/u);
  });

  it("orders the add-on's utilities with the app's, so neither side's breakpoints lose", async () => {
    // A sublayer lost every add-on breakpoint to the app's bases: the ticket page stacked its
    // details under the reply box at every width.
    const dir = extensionImporting("react", "web");
    NodeFS.appendFileSync(
      NodePath.join(dir, "web.tsx"),
      '\nexport const Layout = () => <div className="@container flex flex-col @3xl:flex-row hidden" />;\n',
    );
    const out = tempDir();
    await buildAddon({ extensionDir: dir, outDir: out, id: "example", truhubVersion: "1.2.3" });
    const css = NodeFS.readFileSync(NodePath.join(out, "web.css"), "utf8");

    expect(css).not.toContain("utilities.addon");
    const layer = css.indexOf("@layer utilities{");
    expect(layer).toBeGreaterThanOrEqual(0);
    const at = (rule: string) => {
      const index = css.indexOf(rule, layer);
      expect(index, rule).toBeGreaterThan(layer);
      return index;
    };
    // The add-on's breakpoint comes after the base utility it overrides.
    expect(at(".\\@3xl\\:flex-row{")).toBeGreaterThan(at(".flex-col{"));
    // The app's sidebar breakpoint (apps/web uses `hidden md:block`) still follows `.hidden`.
    expect(at(".md\\:block{")).toBeGreaterThan(at(".hidden{"));
  });
});

describe("signing", () => {
  it("signs a built add-on so the app's verification accepts it", async () => {
    const out = tempDir();
    await buildAddon({ extensionDir: FIXTURE, outDir: out, id: "example", truhubVersion: "1.2.3" });
    const keys = await generateAddonKeyPair();
    await signAddonDirectory(out, keys.privateKey);
    const verified = await verifyAddonManifest({
      manifest: NodeFS.readFileSync(NodePath.join(out, "manifest.json")),
      signature: NodeFS.readFileSync(NodePath.join(out, "manifest.sig")),
      expected: { id: "example", truhubVersion: "1.2.3", apiVersion: 1, publicKey: keys.publicKey },
    });
    expect(verified.ok).toBe(true);
    if (!verified.ok) return;
    const files = new Map(
      ADDON_FILES.map((name) => [name, NodeFS.readFileSync(NodePath.join(out, name))]),
    );
    expect(await verifyAddonFiles(verified.manifest, files)).toEqual({ ok: true });
  });

  it("accepts the private key as PEM too, and refuses anything else", async () => {
    const keys = await generateAddonKeyPair();
    const pem = `-----BEGIN PRIVATE KEY-----\n${keys.privateKey}\n-----END PRIVATE KEY-----\n`;
    const manifest = new TextEncoder().encode("{}\n");
    expect(await signAddonManifest(manifest, pem)).toEqual(
      await signAddonManifest(manifest, keys.privateKey),
    );
    await expect(signAddonManifest(manifest, "not a key")).rejects.toThrow(AddonBuildError);
    await expect(signAddonManifest(manifest, keys.publicKey)).rejects.toThrow(AddonBuildError);
  });
});
