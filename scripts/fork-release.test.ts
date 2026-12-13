// oxlint-disable effecttsgo/node-builtin-import -- Workflow tests execute checked-in shell and expressions.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeVM from "node:vm";
import { assert, it } from "@effect/vitest";
import { fromYaml } from "@t3tools/shared/schemaYaml";
import * as Schema from "effect/Schema";

const workflowStep = Schema.Struct({
  name: Schema.optional(Schema.String),
  if: Schema.optional(Schema.String),
  run: Schema.optional(Schema.String),
  env: Schema.optional(Schema.Record(Schema.String, Schema.String)),
});

const decodeWorkflow = Schema.decodeUnknownSync(
  fromYaml(
    Schema.Struct({
      on: Schema.Record(Schema.String, Schema.Unknown),
      concurrency: Schema.Struct({ group: Schema.String, "cancel-in-progress": Schema.String }),
      jobs: Schema.Struct({
        prepare: Schema.Struct({
          steps: Schema.Array(workflowStep),
        }),
        android: Schema.Struct({
          needs: Schema.Union([Schema.String, Schema.Array(Schema.String)]),
          steps: Schema.Array(workflowStep),
        }),
        macos: Schema.Struct({
          if: Schema.String,
          env: Schema.Record(Schema.String, Schema.String),
        }),
        linux: Schema.Struct({ if: Schema.String }),
        publish: Schema.Struct({ if: Schema.String }),
      }),
    }),
  ),
);

const readWorkflow = () =>
  decodeWorkflow(
    NodeFS.readFileSync(new URL("../.github/workflows/fork-release.yml", import.meta.url), "utf8"),
  );

interface WorkflowInputs {
  android_only: boolean;
  verify_cache: boolean;
  force_android_apk: boolean;
  rollback_android_ota: boolean;
}

const context = (
  event: string,
  ref: string,
  inputs: Partial<WorkflowInputs> = {
    android_only: false,
    verify_cache: false,
    force_android_apk: false,
    rollback_android_ota: false,
  },
) => ({
  github: { event_name: event, ref, ref_type: ref.startsWith("refs/tags/") ? "tag" : "branch" },
  inputs,
});

// These expressions use equality and boolean operators shared with JavaScript.
const evaluate = (expression: string, input: ReturnType<typeof context>): unknown =>
  NodeVM.runInNewContext(expression.replace(/^\$\{\{|\}\}$/g, "").trim(), input);

it("waits before checkout only for automatic main warmups and preserves release routing", () => {
  const workflow = readWorkflow();
  const debounce = workflow.jobs.prepare.steps[0];
  if (!debounce?.if || !debounce.run) throw new Error("Expected a guarded wait before checkout.");

  for (const [input, waits, desktop, publishes] of [
    [context("push", "refs/heads/main"), true, false, false],
    [context("push", "refs/tags/v1.2.3"), false, true, true],
    [context("workflow_dispatch", "refs/heads/main"), false, true, false],
    [context("workflow_dispatch", "refs/tags/v1.2.3"), false, true, true],
    [
      context("workflow_dispatch", "refs/heads/main", { android_only: true, verify_cache: false }),
      false,
      false,
      false,
    ],
    [
      context("workflow_dispatch", "refs/heads/main", { android_only: false, verify_cache: true }),
      false,
      false,
      false,
    ],
    [
      context("workflow_dispatch", "refs/tags/v1.2.3", {
        android_only: false,
        verify_cache: false,
        rollback_android_ota: true,
      }),
      false,
      false,
      false,
    ],
  ] as const) {
    assert.equal(evaluate(debounce.if, input), waits);
    assert.equal(evaluate(workflow.jobs.macos.if, input), desktop);
    assert.equal(evaluate(workflow.jobs.linux.if, input), desktop);
    assert.equal(evaluate(workflow.jobs.publish.if, input), publishes);
  }

  const wait = NodeChildProcess.spawnSync(
    "bash",
    ["-c", 'sleep() { printf "wait:%s\\n" "$*"; };\n' + debounce.run],
    { encoding: "utf8" },
  );
  assert.ifError(wait.error);
  assert.equal(wait.status, 0, wait.stderr);
  assert.equal(wait.stdout, "wait:300\n");
  const dependencies = workflow.jobs.android.needs;
  assert.include(typeof dependencies === "string" ? [dependencies] : dependencies, "prepare");
  assert.notProperty(workflow.on, "pull_request");
});

it("selects a macOS SDK that provides the native Apple Speech APIs", () => {
  assert.match(readWorkflow().jobs.macos.env.DEVELOPER_DIR ?? "", /Xcode_26\./u);
});

it("hashes the release version into the prepare fingerprint and checks it inside the APK", () => {
  const workflow = readWorkflow();
  const fingerprintStep = workflow.jobs.prepare.steps.find((step) =>
    step.run?.includes("fingerprint:generate"),
  );
  if (!fingerprintStep?.run) throw new Error("Expected the Android fingerprint step.");
  assert.include(
    fingerprintStep.run,
    'T3CODE_MOBILE_VERSION="${{ steps.version.outputs.version }}"',
  );
  assert.include(
    fingerprintStep.run,
    'T3CODE_ANDROID_VERSION_CODE="${{ steps.version.outputs.version_code }}"',
  );

  const verifyStep = workflow.jobs.android.steps.find(
    (step) => step.name === "Verify and collect APK",
  );
  if (!verifyStep?.run) throw new Error("Expected the APK verification step.");
  assert.include(verifyStep.run, 'unzip -p "$apk" assets/fingerprint');
  assert.include(verifyStep.run, '"$apk_fp" == "$ANDROID_FINGERPRINT"');
  assert.match(
    verifyStep.env?.ANDROID_FINGERPRINT ?? "",
    /needs\.prepare\.outputs\.android_fingerprint/u,
  );
  assert.match(verifyStep.env?.HAS_OTA_CERT ?? "", /needs\.prepare\.outputs\.has_ota_cert/u);
});

it("replaces earlier main warmups without cancelling tag releases or manual cache checks", () => {
  const { concurrency } = readWorkflow();
  const group = (input: ReturnType<typeof context>) =>
    concurrency.group.replace(/\$\{\{(.*?)\}\}/g, (_, expression: string) =>
      String(evaluate(expression, input)),
    );
  const first = context("push", "refs/heads/main");
  const warmupGroup = group(first);
  for (const sha of ["first-merge", "second-merge", "last-merge"]) {
    const input = { ...first, github: { ...first.github, sha } };
    assert.equal(group(input), warmupGroup);
    assert.equal(evaluate(concurrency["cancel-in-progress"], input), true);
  }
  const tag = context("push", "refs/tags/v1.2.3");
  assert.notEqual(group(tag), warmupGroup);
  assert.equal(evaluate(concurrency["cancel-in-progress"], tag), false);
  for (const inputs of [
    { android_only: false, verify_cache: false },
    { android_only: true, verify_cache: false },
    { android_only: false, verify_cache: true },
  ]) {
    assert.notEqual(group(context("workflow_dispatch", "refs/heads/main", inputs)), warmupGroup);
  }
});
