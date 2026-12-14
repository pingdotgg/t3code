// @effect-diagnostics nodeBuiltinImport:off -- Reads optional build provenance once when opening server storage.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import { GIT_OUTPUT_MAX_BYTES } from "../../../../.github/scripts/git-history.cjs";
import { ServerBuildProvenance } from "../environment/ServerBuildProvenance.ts";

const exec = NodeUtil.promisify(NodeChildProcess.execFile);
const sha = (value: string | undefined) =>
  value && /^[a-f0-9]{40,64}$/i.test(value) ? value : null;
async function revision(root: string, override: string | undefined) {
  const configured = sha(override);
  if (configured || !NodeFS.existsSync(NodePath.join(root, ".git"))) return configured;
  try {
    const { stdout } = await exec(
      "git",
      ["--git-dir", NodePath.join(root, ".git"), "rev-parse", "--verify", "HEAD"],
      { timeout: 1000, maxBuffer: GIT_OUTPUT_MAX_BYTES },
    );
    return sha(stdout.trim());
  } catch {
    return null;
  }
}

export const snapshotFailureRuntime = Effect.fn("FailureLedger.snapshotRuntime")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const sourceOverride = yield* Config.String("T3CODE_COMMIT_HASH").pipe(
    Effect.orElseSucceed(() => ""),
  );
  const configOverride = yield* Config.String("AGENT_CONFIG_SHA").pipe(
    Effect.orElseSucceed(() => ""),
  );
  const build = yield* yield* ServerBuildProvenance;
  const codeshipSha = sha(sourceOverride) ?? build.headSha;
  const agentConfigSha = yield* Effect.promise(() =>
    revision(NodePath.join(NodeOS.homedir(), ".agents"), configOverride),
  );
  yield* sql`UPDATE failure_runtime SET codeship_sha=${codeshipSha},agent_config_sha=${agentConfigSha} WHERE id=1`;
});
