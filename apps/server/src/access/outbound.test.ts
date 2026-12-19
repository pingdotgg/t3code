/** Ways out: a fork-owned file that calls out must be in OUTBOUND, and every entry still must. */
// @effect-diagnostics nodeBuiltinImport:off -- scans the server's own source files.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { expect, it } from "@effect/vitest";

import { OUTBOUND } from "./outbound.ts";

const SRC = NodePath.join(import.meta.dirname, "..");
const FORK_OWNED = ["cluster", "fleet", "problemAnalytics", "voice"];
const CALLS_OUT =
  /\bHttpClient\b|\bfetch\s*\(|ProcessRunner|node:child_process|node:net|node:http|\bWebSocket\s*\(/;

it("lists every fork-owned file that sends data out", () => {
  const callingOut = FORK_OWNED.flatMap((folder) =>
    NodeFS.readdirSync(NodePath.join(SRC, folder))
      .filter((file) => file.endsWith(".ts") && !/\.test\.ts$|testkit/.test(file))
      .map((file) => `${folder}/${file}`)
      .filter((file) => CALLS_OUT.test(NodeFS.readFileSync(NodePath.join(SRC, file), "utf8"))),
  );
  expect(callingOut.toSorted()).toEqual(OUTBOUND.map((entry) => entry.file).toSorted());
});
