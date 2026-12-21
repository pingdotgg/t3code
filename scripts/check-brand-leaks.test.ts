// oxlint-disable effecttsgo/node-builtin-import -- builds a throwaway output folder synchronously
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it } from "@effect/vitest";

import { FORK_ATTRIBUTION } from "@t3tools/shared/installIdentity";

import { scanBrandLeaks } from "./check-brand-leaks.ts";

const UPSTREAM = ["T3", "Code"].join(" ");
const FORMER = ["Tru", "Code"].join("");

function outputDir(files: Record<string, string>) {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "brand-leaks-"));
  for (const [name, contents] of Object.entries(files)) {
    NodeFS.mkdirSync(NodePath.dirname(NodePath.join(dir, name)), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(dir, name), contents);
  }
  return dir;
}

describe("scanBrandLeaks", () => {
  it("reports upstream names in shipped code with file and line", () => {
    const dir = outputDir({
      "assets/main.js": `a();\nb("${UPSTREAM} updates.");`,
      "index.html": "<title>The Hub</title>",
      "settings.json": `{"home":"~/.trucode","scheme":"trucode://","label":"${FORMER} (Beta)"}`,
    });
    expect(scanBrandLeaks([dir])).toEqual([
      { file: NodePath.join(dir, "assets/main.js"), line: 2, match: UPSTREAM },
      { file: NodePath.join(dir, "settings.json"), line: 1, match: FORMER },
    ]);
  });

  it("skips source maps, which carry the original source and never ship", () => {
    const dir = outputDir({ "assets/main.js.map": `{"sourcesContent":["${UPSTREAM}"]}` });
    expect(scanBrandLeaks([dir])).toEqual([]);
  });

  it("allows the attribution line, also when a bundler escaped its dash", () => {
    const escaped = FORK_ATTRIBUTION.replace("—", "\\u2014");
    const dir = outputDir({ "main.cjs": `x=${JSON.stringify(FORK_ATTRIBUTION)};y="${escaped}"` });
    expect(scanBrandLeaks([dir])).toEqual([]);
  });

  it("fails loudly when an output folder is missing", () => {
    expect(() => scanBrandLeaks([NodePath.join(NodeOS.tmpdir(), "no-such-build-output")])).toThrow(
      /Build it first/,
    );
  });
});
