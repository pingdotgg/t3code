import { describe, expect, it } from "vite-plus/test";

import { matchesFabricVersion, matchesMavenRange, parseModMetadata } from "./modMetadata.ts";

describe("matchesFabricVersion", () => {
  it.each([
    ["26.4.1", "26.4.1", true],
    ["26.4", "26.4.1", false],
    ["26.4.1", "~26.4", true],
    ["26.5", "~26.4", false],
    ["1.21.4", ">=1.21 <1.22-", true],
    ["1.22", ">=1.21 <1.22-", false],
    ["1.21.4", "1.21.x", true],
    ["1.20.1", ["1.21.x", "1.20.1"], true],
    ["1.20.1", "*", true],
  ])("%s against %j is %s", (version, predicate, expected) => {
    expect(matchesFabricVersion(version, predicate)).toBe(expected);
  });
});

describe("matchesMavenRange", () => {
  it.each([
    ["1.20.1", "[1.20.1,1.21)", true],
    ["1.21", "[1.20.1,1.21)", false],
    ["1.21", "[1.20.1,)", true],
    ["1.20.1", "[1.20.1]", true],
    ["1.20.2", "[1.20.1]", false],
    ["1.19", "(,1.18],[1.19,1.19.4]", true],
    ["1.21", "1.20", true],
  ])("%s against %s is %s", (version, range, expected) => {
    expect(matchesMavenRange(version, range)).toBe(expected);
  });
});

describe("parseModMetadata", () => {
  it("reads a jar that supports both Fabric and NeoForge", () => {
    const mods = parseModMetadata({
      "fabric.mod.json": `{"id":"both","name":"Both","version":"1.0","description":"line one
line two","depends":{"minecraft":"26.4.1","fabric-api":"*"}}`,
      "META-INF/neoforge.mods.toml": `
[[mods]]
modId = "both"
version = "\${file.jarVersion}"
displayName = 'Both'
[[dependencies.both]]
modId = "minecraft"
type = "required"
versionRange = "[26.4,26.5)"
[[dependencies.both]]
modId = "jei"
type = "optional"
`,
    });
    expect(
      mods.map(({ supportsMinecraft, ...mod }) => ({
        ...mod,
        fits: supportsMinecraft?.("26.4.1"),
      })),
    ).toEqual([
      {
        loader: "fabric",
        id: "both",
        name: "Both",
        version: "1.0",
        requires: ["minecraft", "fabric-api"],
        bundlesMods: false,
        fits: true,
      },
      {
        loader: "neoforge",
        id: "both",
        name: "Both",
        version: null,
        requires: ["minecraft"],
        bundlesMods: false,
        fits: true,
      },
    ]);
  });

  it("reads old Forge jars and reports no mod for other files", () => {
    expect(
      parseModMetadata({ "mcmod.info": `[{"modid":"old","mcversion":"1.8.9"}]` }),
    ).toMatchObject([{ loader: "forge", id: "old", name: "old", version: null }]);
    expect(parseModMetadata({ "fabric.mod.json": "not json" })).toEqual([]);
  });
});
