// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-fetch -- Tests exercise the Node filesystem and Vite dev server build boundary.

import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { createServer } from "vite-plus";
import { afterEach, describe, expect, it } from "vite-plus/test";

import {
  generateThirdPartyLicenseManifest,
  thirdPartyLicensesPlugin,
} from "./third-party-licenses.js";

const tempDirectories: string[] = [];

async function writeJson(path: string, value: unknown): Promise<void> {
  await NodeFSP.mkdir(NodePath.dirname(path), { recursive: true });
  await NodeFSP.writeFile(path, `${JSON.stringify(value)}\n`, "utf8");
}

async function createFixture(): Promise<{
  readonly appManifest: string;
  readonly configFile: string;
  readonly dependencyRoot: string;
  readonly root: string;
}> {
  const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3code-licenses-"));
  tempDirectories.push(root);
  const appManifest = NodePath.join(root, "package.json");
  const dependencyRoot = NodePath.join(root, "node_modules", "demo-dependency");
  const configFile = NodePath.join(root, "third-party-licenses.config.json");

  await writeJson(appManifest, {
    name: "fixture-app",
    dependencies: { "demo-dependency": "1.2.3" },
  });
  await writeJson(NodePath.join(dependencyRoot, "package.json"), {
    name: "demo-dependency",
    version: "1.2.3",
    license: "MIT",
    main: "index.js",
    repository: "example/demo-dependency",
  });
  await NodeFSP.writeFile(NodePath.join(dependencyRoot, "index.js"), "export {};\n", "utf8");
  await NodeFSP.writeFile(
    NodePath.join(dependencyRoot, "LICENSE"),
    "Demo MIT license text\n",
    "utf8",
  );
  await NodeFSP.writeFile(NodePath.join(root, "asset-notice.txt"), "Asset notice text\n", "utf8");
  await writeJson(configFile, {
    customNotices: [
      {
        name: "demo-asset",
        license: "CC-BY-4.0",
        noticeFile: "asset-notice.txt",
        bundles: ["assets", "web"],
      },
    ],
    packageOverrides: [],
  });
  return { appManifest, configFile, dependencyRoot, root };
}

afterEach(async () => {
  await Promise.all(
    tempDirectories
      .splice(0)
      .map((directory) => NodeFSP.rm(directory, { force: true, recursive: true })),
  );
});

describe("third-party license generation", () => {
  it("collects production packages and custom asset notices", async () => {
    const fixture = await createFixture();
    const manifest = await generateThirdPartyLicenseManifest({
      configFile: fixture.configFile,
      packageManifests: [{ bundle: "web", path: fixture.appManifest }],
    });

    expect(manifest).toEqual({
      schemaVersion: 1,
      entries: [
        {
          bundles: ["assets", "web"],
          kind: "custom",
          license: "CC-BY-4.0",
          name: "demo-asset",
          noticeText: "Asset notice text",
          sourceUrl: null,
          version: null,
        },
        {
          bundles: ["web"],
          kind: "package",
          license: "MIT",
          name: "demo-dependency",
          noticeText: "Demo MIT license text",
          sourceUrl: "https://github.com/example/demo-dependency",
          version: "1.2.3",
        },
      ],
    });
  });

  it("fails when a production package has no distributable notice text", async () => {
    const fixture = await createFixture();
    await NodeFSP.rm(NodePath.join(fixture.dependencyRoot, "LICENSE"));

    await expect(
      generateThirdPartyLicenseManifest({
        configFile: fixture.configFile,
        packageManifests: [{ bundle: "web", path: fixture.appManifest }],
      }),
    ).rejects.toThrow("does not include a license or notice file");
  });

  it("skips generateBundle in serve mode while serving the manifest lazily on request", async () => {
    const fixture = await createFixture();
    await NodeFSP.writeFile(
      NodePath.join(fixture.root, "index.html"),
      '<!doctype html><html><body><script type="module" src="/main.js"></script></body></html>',
      "utf8",
    );
    await NodeFSP.writeFile(NodePath.join(fixture.root, "main.js"), "export {};\n", "utf8");
    const bundled = Promise.withResolvers<void>();
    const server = await createServer({
      configFile: false,
      root: fixture.root,
      logLevel: "silent",
      experimental: { bundledDev: true },
      plugins: [
        thirdPartyLicensesPlugin({
          bundleName: "web",
          configFile: fixture.configFile,
          packageManifests: [{ bundle: "web", path: fixture.appManifest }],
        }),
        {
          name: "capture-bundle-complete",
          generateBundle() {
            bundled.resolve();
          },
        },
      ],
      server: { host: "127.0.0.1", port: 0 },
    });

    try {
      await server.listen();
      await bundled.promise;
      expect(
        server.environments.client.bundledDev?.memoryFiles.has("third-party-licenses.json"),
      ).toBe(false);
      const address = server.httpServer?.address();
      expect(address && typeof address === "object").toBe(true);
      const port = address && typeof address === "object" ? address.port : 0;
      const response = await fetch(`http://127.0.0.1:${String(port)}/third-party-licenses.json`);
      expect(response.status).toBe(200);
      const manifest = (await response.json()) as {
        readonly entries: ReadonlyArray<{ name: string }>;
      };
      expect(manifest.entries.map((entry) => entry.name)).toEqual([
        "demo-asset",
        "demo-dependency",
      ]);
    } finally {
      await server.close();
    }
  });
});
