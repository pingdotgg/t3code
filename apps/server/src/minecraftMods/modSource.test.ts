import { expect, it } from "vite-plus/test";

import { parseModSource } from "./modSource.ts";

it.each([
  ["sodium", { kind: "modrinth", project: "sodium", version: null }],
  ["https://modrinth.com/mod/sodium", { kind: "modrinth", project: "sodium", version: null }],
  [
    "modrinth.com/mod/sodium/version/mc26.4.1-0.9.0-fabric?x=1",
    { kind: "modrinth", project: "sodium", version: "mc26.4.1-0.9.0-fabric" },
  ],
  ["https://modrinth.com/modpack/anything", null],
  ["https://github.com/o/r", { kind: "github", owner: "o", repo: "r", tag: null }],
  [
    "https://github.com/o/r/releases/tag/v1%2F2",
    { kind: "github", owner: "o", repo: "r", tag: "v1/2" },
  ],
  [
    "https://github.com/o/r/releases/download/v1/a.jar",
    { kind: "download", url: "https://github.com/o/r/releases/download/v1/a.jar" },
  ],
  [
    "https://github.com/o/r/blob/main/a.jar",
    { kind: "download", url: "https://github.com/o/r/raw/main/a.jar" },
  ],
  ["https://example.com/a.jar", { kind: "download", url: "https://example.com/a.jar" }],
  ["http://example.com/a.jar", null],
  ["https://www.curseforge.com/minecraft/mc-mods/jei", "curseforge"],
  ["~/mods/a.jar", { kind: "path", path: "~/mods/a.jar" }],
  ["C:\\mods\\a.jar", { kind: "path", path: "C:\\mods\\a.jar" }],
  ["a mod with stairs", null],
] as const)("reads %s", (input, expected) => {
  expect(parseModSource(input)).toEqual(expected);
});
