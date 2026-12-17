// oxlint-disable effecttsgo/node-builtin-import -- Tests exercise the Node filesystem build boundary.

import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, describe, expect, it } from "vite-plus/test";

import { generateThirdPartyLicenseManifest } from "./third-party-licenses.js";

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

  it.each(["effect-acp", "effect-codex-app-server"])(
    "omits the local %s workspace package but retains its dependencies",
    async (name) => {
      const fixture = await createFixture();
      const packageRoot = NodePath.join(fixture.root, "packages", name);
      await writeJson(fixture.appManifest, {
        name: "fixture-app",
        dependencies: { [name]: "workspace:*" },
      });
      await writeJson(NodePath.join(packageRoot, "package.json"), {
        name,
        private: true,
        exports: { "./client": "./src/client.ts" },
        dependencies: { "demo-dependency": "1.2.3" },
      });
      await NodeFSP.symlink(
        packageRoot,
        NodePath.join(fixture.root, "node_modules", name),
        "junction",
      );

      const manifest = await generateThirdPartyLicenseManifest({
        configFile: fixture.configFile,
        packageManifests: [{ bundle: "server", path: fixture.appManifest }],
      });

      expect(manifest.entries.map((entry) => entry.name)).toEqual(["demo-dependency"]);
      expect(manifest.entries[0]?.bundles).toEqual(["server"]);
    },
  );

  it.each(["effect-acp", "effect-codex-app-server", "private-third-party"])(
    "still requires a license for the installed private package %s",
    async (name) => {
      const fixture = await createFixture();
      await writeJson(fixture.appManifest, {
        name: "fixture-app",
        dependencies: { [name]: "1.0.0" },
      });
      await writeJson(NodePath.join(fixture.root, "node_modules", name, "package.json"), {
        name,
        private: true,
        exports: { "./client": "./src/client.ts" },
      });

      await expect(
        generateThirdPartyLicenseManifest({
          configFile: fixture.configFile,
          packageManifests: [{ bundle: "server", path: fixture.appManifest }],
        }),
      ).rejects.toThrow(`${name}@unknown does not declare a distributable license`);
    },
  );

  it("retains upstream schema notices for the repository-owned protocol implementations", async () => {
    const fixture = await createFixture();
    const config = JSON.parse(
      await NodeFSP.readFile(
        new URL("../../third-party-licenses.config.json", import.meta.url),
        "utf8",
      ),
    ) as { readonly customNotices: ReadonlyArray<{ readonly name: string }> };
    const acpName = "Agent Client Protocol schemas (effect-acp)";
    const codexName = "Codex app-server protocol schemas (effect-codex-app-server)";
    const notices = config.customNotices.filter(
      (notice) => notice.name === acpName || notice.name === codexName,
    );
    expect(notices).toHaveLength(2);
    await writeJson(fixture.configFile, { customNotices: notices });
    await writeJson(
      NodePath.join(fixture.root, "third-party-licenses/spdx/v3.28.0/Apache-2.0.json"),
      {
        licenseId: "Apache-2.0",
        licenseText: "Apache License, Version 2.0 terms",
      },
    );

    const manifest = await generateThirdPartyLicenseManifest({
      configFile: fixture.configFile,
      packageManifests: [{ bundle: "server", path: fixture.appManifest }],
    });

    const acp = manifest.entries.find((entry) => entry.name === acpName);
    expect(acp?.license).toBe("Apache-2.0");
    expect(acp?.noticeText).toContain("Copyright 2025 Zed Industries, Inc. and contributors");
    expect(acp?.noticeText).toContain("schema-v2.0.0-alpha.3");
    expect(acp?.noticeText).toContain("schema-v1.21.0");
    expect(acp?.noticeText).toContain("Apache License, Version 2.0 terms");

    const codex = manifest.entries.find((entry) => entry.name === codexName);
    expect(codex?.license).toBe("Apache-2.0");
    expect(codex?.noticeText).toContain("687a119f0fcaace47e1f1abcc77cec6c813fd6da");
    expect(codex?.noticeText).toContain("OpenAI Codex\nCopyright\u00a02025\u00a0OpenAI");
    expect(codex?.noticeText).toContain("Copyright (c) 2016-2022 Florian Dehau");
    expect(codex?.noticeText).toContain("Copyright (c) 2023-2025 The Ratatui Developers");
    expect(codex?.noticeText).toContain("Apache License, Version 2.0 terms");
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
});
