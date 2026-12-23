import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { piTrackedSkillArgs } from "./trackedSkills.ts";

it.layer(NodeServices.layer)("piTrackedSkillArgs", (it) => {
  it.effect.each([
    { name: "no decision", launchArgs: [], trusted: false },
    { name: "a trusted parent", launchArgs: [], parent: true, trusted: true },
    { name: "a closer refusal", launchArgs: [], parent: true, folder: false, trusted: false },
    { name: "trust by default", launchArgs: [], defaultTrust: "always", trusted: true },
    {
      name: "a refusal over the default",
      launchArgs: [],
      defaultTrust: "always",
      folder: false,
      trusted: false,
    },
    { name: "--approve", launchArgs: ["--approve"], folder: false, trusted: true },
    { name: "--no-approve", launchArgs: ["--no-approve"], folder: true, trusted: false },
    { name: "--no-skills", launchArgs: ["--approve", "--no-skills"], trusted: false },
    { name: "a flag-like value", launchArgs: ["--name", "--approve"], trusted: false },
  ] as ReadonlyArray<{
    readonly name: string;
    readonly launchArgs: ReadonlyArray<string>;
    readonly parent?: boolean;
    readonly folder?: boolean;
    readonly defaultTrust?: string;
    readonly trusted: boolean;
  }>)("follows Pi's trust for a tracked folder: $name", (row) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const temp = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "t3-pi-trust-" }),
      );
      const agentDir = path.join(temp, "agent");
      const folder = path.join(temp, "repos", "api");
      const skills = path.join(folder, ".agents", "skills");
      yield* fs.makeDirectory(agentDir);
      yield* fs.makeDirectory(skills, { recursive: true });
      yield* fs.writeFileString(
        path.join(agentDir, "trust.json"),
        JSON.stringify({
          ...(row.parent === undefined ? {} : { [path.dirname(folder)]: row.parent }),
          ...(row.folder === undefined ? {} : { [folder]: row.folder }),
        }),
      );
      yield* fs.writeFileString(
        path.join(agentDir, "settings.json"),
        JSON.stringify({ defaultProjectTrust: row.defaultTrust, theme: "dark" }),
      );
      assert.deepEqual(
        yield* piTrackedSkillArgs(row.launchArgs, { PI_CODING_AGENT_DIR: agentDir }, [folder]),
        row.trusted ? ["--skill", skills] : [],
      );
    }).pipe(Effect.scoped),
  );
});
