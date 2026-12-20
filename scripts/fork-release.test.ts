// oxlint-disable effecttsgo/node-builtin-import -- Workflow tests execute checked-in shell and expressions.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeVM from "node:vm";
import { assert, it } from "@effect/vitest";
import { fromYaml } from "@t3tools/shared/schemaYaml";
import * as Schema from "effect/Schema";

const workflowStep = Schema.Struct({
  id: Schema.optional(Schema.String),
  name: Schema.optional(Schema.String),
  if: Schema.optional(Schema.String),
  "timeout-minutes": Schema.optional(Schema.Number),
  uses: Schema.optional(Schema.String),
  with: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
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
          outputs: Schema.optional(Schema.Record(Schema.String, Schema.String)),
          steps: Schema.Array(workflowStep),
        }),
        android: Schema.Struct({
          needs: Schema.Union([Schema.String, Schema.Array(Schema.String)]),
          env: Schema.optional(Schema.Record(Schema.String, Schema.String)),
          steps: Schema.Array(workflowStep),
        }),
        macos: Schema.Struct({
          if: Schema.String,
          env: Schema.Record(Schema.String, Schema.String),
          steps: Schema.Array(workflowStep),
        }),
        linux: Schema.Struct({
          if: Schema.String,
          steps: Schema.Array(workflowStep),
        }),
        "browser-extension": Schema.Struct({
          env: Schema.Record(Schema.String, Schema.String),
          steps: Schema.Array(workflowStep),
        }),
        publish: Schema.Struct({
          if: Schema.String,
          steps: Schema.Array(workflowStep),
        }),
      }),
    }),
  ),
);

const readWorkflow = () =>
  decodeWorkflow(
    NodeFS.readFileSync(new URL("../.github/workflows/fork-release.yml", import.meta.url), "utf8"),
  );

const repoRoot = NodePath.resolve(
  NodePath.dirname(
    NodeURL.fileURLToPath(new URL("../.github/workflows/fork-release.yml", import.meta.url)),
  ),
  "../..",
);

interface WorkflowInputs {
  android_only: boolean;
  verify_cache: boolean;
  force_android_apk: boolean;
  rollback_android_ota: boolean;
  publish_nightly: boolean;
}

interface PrepareOutputs {
  release_channel: "stable" | "nightly" | "none";
  release_tag: string;
  should_publish: "true" | "false";
  android_mode: "apk" | "ota" | "rollback";
  android_fingerprint: string;
  has_ota_cert: "true" | "false";
}

const defaultInputs: WorkflowInputs = {
  android_only: false,
  verify_cache: false,
  force_android_apk: false,
  rollback_android_ota: false,
  publish_nightly: false,
};

const context = (
  event: string,
  ref: string,
  inputs: Partial<WorkflowInputs> = {},
  prepareOutputs: Partial<PrepareOutputs> = {},
) => {
  const isTag = ref.startsWith("refs/tags/");
  const refName = isTag ? ref.slice("refs/tags/".length) : ref.replace(/^refs\/heads\//u, "");
  const outputs: PrepareOutputs = {
    release_channel: isTag ? "stable" : "none",
    release_tag: isTag ? refName : "",
    should_publish: isTag ? "true" : "false",
    android_mode: "apk",
    android_fingerprint: "",
    has_ota_cert: "false",
    ...prepareOutputs,
  };
  return {
    github: {
      event_name: event,
      ref,
      ref_name: refName,
      ref_type: isTag ? "tag" : "branch",
      repository: "uiliugang/t3code",
    },
    inputs: { ...defaultInputs, ...inputs },
    needs: { prepare: { outputs } },
  };
};

const contains = (search: string, item: string): boolean => String(search).includes(String(item));
const format = (template: string, ...args: ReadonlyArray<unknown>): string =>
  template.replace(/\{(\d+)\}/gu, (_, index: string) => String(args[Number(index)] ?? ""));

// These expressions use equality and boolean operators shared with JavaScript.
const evaluate = (expression: string, input: ReturnType<typeof context>): unknown =>
  NodeVM.runInNewContext(expression.replace(/^\$\{\{|\}\}$/g, "").trim(), {
    ...input,
    contains,
    format,
  });

const resolveTemplate = (template: string, input: ReturnType<typeof context>): string =>
  template.replace(/\$\{\{(.*?)\}\}/gu, (_, expression: string) =>
    String(evaluate(expression, input)),
  );

const runVersionStep = (options: {
  readonly refName: string;
  readonly isTag: boolean;
  readonly publishNightly?: boolean;
  readonly androidOnly?: boolean;
  readonly verifyCache?: boolean;
  readonly rollbackOta?: boolean;
  readonly runStartedAt?: string;
  readonly runNumber?: string;
  readonly releases?: ReadonlyArray<{ readonly tagName: string }>;
  readonly latestStableTag?: string;
}) => {
  const step = readWorkflow().jobs.prepare.steps.find((candidate) => candidate.id === "version");
  if (!step?.run) throw new Error("Expected the release version step.");
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "fork-release-version-"));
  const outputPath = NodePath.join(directory, "output");
  const summaryPath = NodePath.join(directory, "summary");
  NodeFS.writeFileSync(outputPath, "");
  NodeFS.writeFileSync(summaryPath, "");
  try {
    const result = NodeChildProcess.spawnSync(
      "bash",
      [
        "-c",
        `gh() {
  if [[ "$1" == "release" && "$2" == "view" ]]; then
    if [[ -n "\${FAKE_LATEST_STABLE_TAG:-}" ]]; then
      printf '%s\\n' "$FAKE_LATEST_STABLE_TAG"
    fi
    return 0
  fi
  printf '%s\\n' "$FAKE_RELEASES"
}
${step.run}`,
      ],
      {
        cwd: repoRoot,
        encoding: "utf8",
        env: {
          ...process.env,
          FORCE_COLOR: undefined,
          GITHUB_REF_NAME: options.refName,
          GITHUB_RUN_NUMBER: options.runNumber ?? "77",
          GITHUB_OUTPUT: outputPath,
          GITHUB_STEP_SUMMARY: summaryPath,
          GH_REPO: "uiliugang/t3code",
          GH_TOKEN: "test-token",
          IS_TAG: String(options.isTag),
          PUBLISH_NIGHTLY: String(options.publishNightly ?? false),
          ANDROID_ONLY: String(options.androidOnly ?? false),
          VERIFY_CACHE: String(options.verifyCache ?? false),
          ROLLBACK_OTA: String(options.rollbackOta ?? false),
          RUN_STARTED_AT: options.runStartedAt ?? "2026-12-15T08:30:00Z",
          FAKE_RELEASES: JSON.stringify(options.releases ?? []),
          FAKE_LATEST_STABLE_TAG: options.latestStableTag ?? "",
        },
      },
    );
    const outputs = Object.fromEntries(
      NodeFS.readFileSync(outputPath, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => {
          const separator = line.indexOf("=");
          return [line.slice(0, separator), line.slice(separator + 1)];
        }),
    );
    return { status: result.status, stdout: result.stdout, stderr: result.stderr, outputs };
  } finally {
    NodeFS.rmSync(directory, { recursive: true, force: true });
  }
};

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

it("exposes a boolean publish_nightly dispatch input and prepare channel outputs", () => {
  const workflow = readWorkflow();
  const on = workflow.on as unknown as {
    readonly workflow_dispatch?: {
      readonly inputs?: Record<
        string,
        { readonly type?: string; readonly default?: boolean; readonly description?: string }
      >;
    };
  };
  const input = on.workflow_dispatch?.inputs?.publish_nightly;
  assert.ok(input);
  assert.equal(input.type, "boolean");
  assert.equal(input.default, false);
  assert.include(input.description ?? "", "prerelease Nightly");

  const outputs = workflow.jobs.prepare.outputs ?? {};
  assert.equal(outputs.release_channel, "${{ steps.version.outputs.release_channel }}");
  assert.equal(outputs.release_tag, "${{ steps.version.outputs.release_tag }}");
  assert.equal(outputs.should_publish, "${{ steps.version.outputs.should_publish }}");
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

it("routes nightly releases to an isolated concurrency group that is never cancelled", () => {
  const { concurrency } = readWorkflow();
  const group = (input: ReturnType<typeof context>) => resolveTemplate(concurrency.group, input);
  const warmup = group(context("push", "refs/heads/main"));
  const release = group(context("push", "refs/tags/v0.2.7"));
  const manual = group(context("workflow_dispatch", "refs/heads/main"));
  const androidOnly = group(
    context("workflow_dispatch", "refs/heads/main", { android_only: true }),
  );
  const verifyCache = group(
    context("workflow_dispatch", "refs/heads/main", { verify_cache: true }),
  );
  const rollback = group(
    context("workflow_dispatch", "refs/tags/v0.2.7", { rollback_android_ota: true }),
  );
  const nightlyInputs = [
    context(
      "workflow_dispatch",
      "refs/heads/main",
      { publish_nightly: true },
      { release_channel: "nightly", should_publish: "true" },
    ),
    context(
      "push",
      "refs/tags/v0.2.8-nightly.20261215.42",
      {},
      { release_channel: "nightly", should_publish: "true" },
    ),
  ];
  for (const input of nightlyInputs) {
    const nightlyGroup = group(input);
    assert.equal(nightlyGroup, "fork-release-nightly");
    assert.notEqual(nightlyGroup, warmup);
    assert.notEqual(nightlyGroup, release);
    assert.notEqual(nightlyGroup, manual);
    assert.notEqual(nightlyGroup, androidOnly);
    assert.notEqual(nightlyGroup, verifyCache);
    assert.notEqual(nightlyGroup, rollback);
    assert.equal(evaluate(concurrency["cancel-in-progress"], input), false);
  }

  const firstBranchNightly = context("workflow_dispatch", "refs/heads/feature-a", {
    publish_nightly: true,
  });
  const secondBranchNightly = context("workflow_dispatch", "refs/heads/feature-b", {
    publish_nightly: true,
  });
  assert.equal(group(firstBranchNightly), "fork-release-nightly");
  assert.equal(group(secondBranchNightly), "fork-release-nightly");
  assert.equal(evaluate(concurrency["cancel-in-progress"], firstBranchNightly), false);
  assert.equal(evaluate(concurrency["cancel-in-progress"], secondBranchNightly), false);

  const nightlyNamedBranch = context(
    "workflow_dispatch",
    "refs/heads/feature-nightly.20261215",
    {},
  );
  assert.notEqual(group(nightlyNamedBranch), "fork-release-nightly");
  assert.match(
    group(nightlyNamedBranch),
    /^fork-release-refs\/heads\/feature-nightly\.20261215-release$/u,
  );
});

it("resolves stable, nightly, and private fork versions with channel isolation", () => {
  const stable = runVersionStep({ refName: "v0.2.7", isTag: true });
  assert.equal(stable.status, 0, stable.stderr);
  assert.equal(stable.outputs.version, "0.2.7");
  assert.equal(stable.outputs.version_code, "101002007");
  assert.equal(stable.outputs.release_channel, "stable");
  assert.equal(stable.outputs.release_tag, "v0.2.7");
  assert.equal(stable.outputs.should_publish, "true");

  const nightlyTag = runVersionStep({
    refName: "v0.2.8-nightly.20261215.42",
    isTag: true,
  });
  assert.equal(nightlyTag.status, 0, nightlyTag.stderr);
  assert.equal(nightlyTag.outputs.version, "0.2.8-nightly.20261215.42");
  assert.equal(nightlyTag.outputs.version_code, "534800042");
  assert.equal(nightlyTag.outputs.release_channel, "nightly");
  assert.equal(nightlyTag.outputs.release_tag, "v0.2.8-nightly.20261215.42");
  assert.equal(nightlyTag.outputs.should_publish, "true");

  const packageVersion = JSON.parse(
    NodeFS.readFileSync(NodePath.join(repoRoot, "apps/desktop/package.json"), "utf8"),
  ).version;
  const privateBuild = runVersionStep({
    refName: "main",
    isTag: false,
  });
  assert.equal(privateBuild.status, 0, privateBuild.stderr);
  assert.equal(privateBuild.outputs.version, `${packageVersion}-pr.fork.77`);
  assert.match(privateBuild.outputs.version_code ?? "", /^\d+$/u);
  assert.equal(privateBuild.outputs.release_channel, "none");
  assert.equal(privateBuild.outputs.release_tag, "");
  assert.equal(privateBuild.outputs.should_publish, "false");

  const nightlyDispatch = runVersionStep({
    refName: "main",
    isTag: false,
    publishNightly: true,
    releases: [{ tagName: "v0.2.7" }],
  });
  assert.equal(nightlyDispatch.status, 0, nightlyDispatch.stderr);
  assert.equal(nightlyDispatch.outputs.version, "0.2.8-nightly.20261215.77");
  assert.equal(nightlyDispatch.outputs.version_code, "534800077");
  assert.ok(Number(nightlyDispatch.outputs.version_code) > Number(nightlyTag.outputs.version_code));
  assert.equal(nightlyDispatch.outputs.release_channel, "nightly");
  assert.equal(nightlyDispatch.outputs.release_tag, "v0.2.8-nightly.20261215.77");
  assert.equal(nightlyDispatch.outputs.should_publish, "true");

  const sortedReleases = runVersionStep({
    refName: "main",
    isTag: false,
    publishNightly: true,
    releases: [{ tagName: "v0.2.6" }, { tagName: "v0.2.10" }],
  });
  assert.equal(sortedReleases.status, 0, sortedReleases.stderr);
  assert.equal(sortedReleases.outputs.version, "0.2.11-nightly.20261215.77");

  const overflowedReleases = runVersionStep({
    refName: "main",
    isTag: false,
    publishNightly: true,
    releases: [],
    latestStableTag: "v0.2.7",
  });
  assert.equal(overflowedReleases.status, 0, overflowedReleases.stderr);
  assert.equal(overflowedReleases.outputs.version, "0.2.8-nightly.20261215.77");
  assert.equal(overflowedReleases.outputs.version_code, "534800077");
  assert.equal(overflowedReleases.outputs.release_channel, "nightly");
  assert.equal(overflowedReleases.outputs.release_tag, "v0.2.8-nightly.20261215.77");
  assert.equal(overflowedReleases.outputs.should_publish, "true");
});

it("rejects invalid tags and conflicting nightly dispatch inputs", () => {
  const invalidTag = runVersionStep({ refName: "v0.2.8-beta.1", isTag: true });
  assert.notEqual(invalidTag.status, 0);
  assert.include(invalidTag.stderr, "Release tags must use vX.Y.Z or vX.Y.Z-nightly.YYYYMMDD.N.");

  const stableWithNightly = runVersionStep({
    refName: "v0.2.7",
    isTag: true,
    publishNightly: true,
  });
  assert.notEqual(stableWithNightly.status, 0);
  assert.include(stableWithNightly.stderr, "publish_nightly cannot publish a stable tag");

  for (const conflict of [{ androidOnly: true }, { verifyCache: true }, { rollbackOta: true }]) {
    const result = runVersionStep({
      refName: "main",
      isTag: false,
      publishNightly: true,
      ...conflict,
    });
    assert.notEqual(result.status, 0);
    assert.include(result.stderr, "publish_nightly cannot be combined");
  }
});

it("isolates Android nightly builds from OTA and stable APK update links", () => {
  const workflow = readWorkflow();
  const env = workflow.jobs.android.env ?? {};
  const nightly = context(
    "workflow_dispatch",
    "refs/heads/main",
    { publish_nightly: true },
    { release_channel: "nightly", should_publish: "true", has_ota_cert: "true" },
  );
  const nightlyWithoutCert = context(
    "workflow_dispatch",
    "refs/heads/main",
    { publish_nightly: true },
    { release_channel: "nightly", should_publish: "true", has_ota_cert: "false" },
  );
  const expectedNightlyApkUpdateUrl =
    "https://github.com/uiliugang/t3code/releases/download/update-feed/nightly-android-update.json";
  for (const nightlyCase of [nightly, nightlyWithoutCert]) {
    assert.equal(evaluate(env.T3CODE_MOBILE_UPDATES_ENABLED ?? "", nightlyCase), "0");
    assert.equal(evaluate(env.T3CODE_MOBILE_UPDATES_URL ?? "", nightlyCase), "");
    assert.equal(evaluate(env.T3CODE_MOBILE_CODE_SIGNING_CERT ?? "", nightlyCase), "");
    assert.equal(
      evaluate(env.T3CODE_ANDROID_APK_UPDATE_URL ?? "", nightlyCase),
      expectedNightlyApkUpdateUrl,
    );
    assert.equal(evaluate(env.MOBILE_VERSION_POLICY ?? "", nightlyCase), "appVersion");
  }

  const stable = context(
    "push",
    "refs/tags/v0.2.8",
    {},
    { release_channel: "stable", has_ota_cert: "true" },
  );
  assert.equal(evaluate(env.T3CODE_MOBILE_UPDATES_ENABLED ?? "", stable), "1");
  assert.equal(
    evaluate(env.T3CODE_MOBILE_UPDATES_URL ?? "", stable),
    "https://ota.uiliugang.site/expo/manifest",
  );
  assert.equal(
    evaluate(env.T3CODE_ANDROID_APK_UPDATE_URL ?? "", stable),
    "https://ota.uiliugang.site/android/apk.json",
  );
  assert.equal(evaluate(env.MOBILE_VERSION_POLICY ?? "", stable), "fingerprint");

  const stableWithoutCert = context(
    "push",
    "refs/tags/v0.2.8",
    {},
    { release_channel: "stable", has_ota_cert: "false" },
  );
  assert.equal(
    evaluate(env.T3CODE_ANDROID_APK_UPDATE_URL ?? "", stableWithoutCert),
    "https://github.com/uiliugang/t3code/releases/latest/download/android-update.json",
  );

  const fingerprintAssert = workflow.jobs.android.steps.find(
    (step) => step.name === "Assert the APK resolves its runtimeVersion from the fingerprint",
  );
  assert.ok(fingerprintAssert?.if);
  assert.include(fingerprintAssert.if, "needs.prepare.outputs.release_channel != 'nightly'");
  assert.equal(evaluate(fingerprintAssert.if, nightly), false);
  assert.equal(
    evaluate(
      fingerprintAssert.if,
      context("push", "refs/tags/v0.2.8", {}, { release_channel: "stable", has_ota_cert: "true" }),
    ),
    true,
  );

  const planStep = workflow.jobs.prepare.steps.find((step) => step.id === "android_plan");
  assert.ok(planStep?.run);
  assert.include(planStep.run, 'if [[ "$RELEASE_CHANNEL" == nightly ]]; then');
  assert.include(planStep.run, "hot-update-live");
  assert.equal(planStep.env?.RELEASE_CHANNEL, "${{ steps.version.outputs.release_channel }}");

  const setupDeps = workflow.jobs.prepare.steps.find((step) =>
    step.uses?.startsWith("./.github/actions/setup-ci-deps"),
  );
  assert.ok(setupDeps?.if);
  assert.include(setupDeps.if, "steps.version.outputs.release_channel == 'stable'");
});

it("uploads channel-specific Linux update manifests", () => {
  const workflow = readWorkflow();
  const upload = workflow.jobs.linux.steps.find(
    (step) => step.uses?.startsWith("actions/upload-artifact") === true,
  );
  assert.ok(upload?.with?.path);
  const uploadPath = String(upload.with.path);
  const nightlyPath = resolveTemplate(
    uploadPath,
    context("workflow_dispatch", "refs/heads/main", {}, { release_channel: "nightly" }),
  );
  assert.include(nightlyPath, "release/nightly-linux*.yml");
  assert.include(nightlyPath, "release/*.AppImage");
  assert.include(nightlyPath, "release/*.deb");
  assert.include(nightlyPath, "release/t3-*.tar.gz");
  const stablePath = resolveTemplate(
    uploadPath,
    context("push", "refs/tags/v0.2.8", {}, { release_channel: "stable" }),
  );
  assert.include(stablePath, "release/latest-linux*.yml");
});

it("skips live AMO extension signing unless the release channel is stable", () => {
  const workflow = readWorkflow();
  const extension = workflow.jobs["browser-extension"];
  assert.notProperty(extension.env, "IS_TAG");
  assert.equal(
    evaluate(
      extension.env.RELEASE_CHANNEL ?? "",
      context("push", "refs/tags/v0.2.7", {}, { release_channel: "stable" }),
    ),
    "stable",
  );
  assert.equal(
    evaluate(
      extension.env.RELEASE_CHANNEL ?? "",
      context(
        "workflow_dispatch",
        "refs/heads/main",
        { publish_nightly: true },
        {
          release_channel: "nightly",
        },
      ),
    ),
    "nightly",
  );
  const build = extension.steps.find((step) => step.run?.includes("sign:xpi"));
  assert.ok(build?.run);
  assert.include(build.run, 'if [[ "$RELEASE_CHANNEL" == stable ]]; then');
  assert.equal(build.run.includes("IS_TAG"), false);
});

it("publishes nightlies as prereleases without touching stable latest or OTA pointers", () => {
  const workflow = readWorkflow();
  const publishStep = workflow.jobs.publish.steps.find(
    (step) => step.name === "Publish GitHub Release",
  );
  assert.ok(publishStep?.run);
  assert.ok(publishStep.env);
  for (const key of ["RELEASE_CHANNEL", "RELEASE_TAG", "RELEASE_VERSION", "IS_TAG", "TARGET_SHA"]) {
    assert.property(publishStep.env, key);
  }

  const nightlyStart = publishStep.run.indexOf('if [[ "$RELEASE_CHANNEL" == "nightly" ]]; then');
  assert.ok(nightlyStart >= 0);
  const nightlyEnd = publishStep.run.indexOf("exit 0", nightlyStart);
  assert.ok(nightlyEnd > nightlyStart);
  const nightlyScript = publishStep.run.slice(nightlyStart, nightlyEnd + "exit 0".length);
  assert.include(nightlyScript, "--prerelease --latest=false");
  assert.include(nightlyScript, "test -f nightly-android-update.json");
  assert.include(nightlyScript, "test ! -f android-update.json");
  assert.include(
    nightlyScript,
    'sha256sum *.dmg ${mac_updater_files[@]+"${mac_updater_files[@]}"} *.apk *.AppImage *.deb nightly-linux*.yml nightly-android-update.json t3-*.tar.gz t3-browser-bridge-*.xpi > SHA256SUMS',
  );
  assert.include(
    nightlyScript,
    'gh release create "$RELEASE_TAG" *.dmg ${mac_updater_files[@]+"${mac_updater_files[@]}"} *.apk *.AppImage *.deb nightly-linux*.yml nightly-android-update.json t3-*.tar.gz t3-browser-bridge-*.xpi SHA256SUMS',
  );
  assert.include(nightlyScript, 'tag_args=(--target "$TARGET_SHA")');
  assert.include(nightlyScript, "tag_args=(--verify-tag)");
  assert.include(nightlyScript, 'gh api "repos/$GH_REPO/releases/tags/$RELEASE_TAG"');
  assert.include(nightlyScript, "nightly.json");
  assert.include(
    nightlyScript,
    'gh release upload update-feed nightly.json nightly-android-update.json --repo "$GH_REPO" --clobber',
  );
  assert.include(nightlyScript, "update-feed");
  assert.include(nightlyScript, "--draft=false --prerelease --latest=false");
  assert.include(nightlyScript, 'tagName != "hot-update-live"');
  assert.equal(nightlyScript.includes("make_latest"), false);
  assert.equal(nightlyScript.includes("gh release view hot-update-live"), false);
  assert.equal(nightlyScript.includes("gh release create hot-update-live"), false);
  assert.equal(nightlyScript.includes("gh release upload hot-update-live"), false);

  const stableScript = publishStep.run.slice(nightlyEnd);
  assert.include(stableScript, "latest-linux.yml");
  assert.include(stableScript, "test ! -f nightly-android-update.json");
  assert.include(stableScript, "android-update.json");
  assert.include(stableScript, "make_latest=legacy");
  assert.include(stableScript, "hot-update-live");

  assert.equal(
    evaluate(
      workflow.jobs.publish.if,
      context(
        "workflow_dispatch",
        "refs/heads/main",
        { publish_nightly: true },
        { release_channel: "nightly", should_publish: "true" },
      ),
    ),
    true,
  );
  assert.equal(
    evaluate(
      workflow.jobs.publish.if,
      context(
        "workflow_dispatch",
        "refs/heads/main",
        {},
        {
          release_channel: "none",
          should_publish: "false",
        },
      ),
    ),
    false,
  );

  const apkManifest = workflow.jobs.publish.steps.find(
    (step) => step.name === "Prepare Android APK update manifest",
  );
  assert.ok(apkManifest?.if);
  assert.ok(apkManifest?.run);
  assert.equal(apkManifest.env?.RELEASE_CHANNEL, "${{ needs.prepare.outputs.release_channel }}");
  assert.equal(apkManifest.env?.RELEASE_TAG, "${{ needs.prepare.outputs.release_tag }}");
  assert.equal(apkManifest.env?.RELEASE_VERSION, "${{ needs.prepare.outputs.version }}");
  assert.equal(
    evaluate(
      apkManifest.if,
      context(
        "workflow_dispatch",
        "refs/heads/main",
        { publish_nightly: true },
        { release_channel: "nightly", android_mode: "apk", should_publish: "true" },
      ),
    ),
    true,
  );
  assert.equal(
    evaluate(
      apkManifest.if,
      context(
        "push",
        "refs/tags/v0.2.8",
        {},
        { release_channel: "stable", android_mode: "apk", should_publish: "true" },
      ),
    ),
    true,
  );
  assert.equal(
    evaluate(
      apkManifest.if,
      context(
        "push",
        "refs/tags/v0.2.8",
        {},
        { release_channel: "stable", android_mode: "ota", should_publish: "true" },
      ),
    ),
    false,
  );

  for (const scenario of [
    {
      channel: "nightly",
      tag: "v0.2.8-nightly.20261215.77",
      version: "0.2.8-nightly.20261215.77",
      versionCode: "534800077",
      fingerprint: "ignored-on-nightly",
      expectedFile: "nightly-android-update.json",
      forbiddenFile: "android-update.json",
      expectRuntimeVersion: false,
    },
    {
      channel: "stable",
      tag: "v0.2.8",
      version: "0.2.8",
      versionCode: "101002008",
      fingerprint: "fp-stable-028",
      expectedFile: "android-update.json",
      forbiddenFile: "nightly-android-update.json",
      expectRuntimeVersion: true,
    },
  ] as const) {
    const dir = NodeFS.mkdtempSync(
      NodePath.join(NodeOS.tmpdir(), `fork-release-apk-manifest-${scenario.channel}-`),
    );
    try {
      const apkName = `T3-Code-${scenario.version}-android.apk`;
      const apkBytes = `fake-apk-${scenario.channel}`;
      const expectedSha256 = NodeCrypto.createHash("sha256").update(apkBytes).digest("hex");
      NodeFS.writeFileSync(NodePath.join(dir, apkName), apkBytes);
      const result = NodeChildProcess.spawnSync("bash", ["-c", apkManifest.run], {
        cwd: dir,
        encoding: "utf8",
        env: {
          ...process.env,
          GH_REPO: "uiliugang/t3code",
          RELEASE_CHANNEL: scenario.channel,
          RELEASE_TAG: scenario.tag,
          RELEASE_VERSION: scenario.version,
          RELEASE_VERSION_CODE: scenario.versionCode,
          ANDROID_FINGERPRINT: scenario.fingerprint,
        },
      });
      assert.equal(result.status, 0, result.stderr);
      assert.equal(NodeFS.existsSync(NodePath.join(dir, scenario.forbiddenFile)), false);
      const manifest = JSON.parse(
        NodeFS.readFileSync(NodePath.join(dir, scenario.expectedFile), "utf8"),
      );
      assert.equal(manifest.packageName, "com.uiliugang.t3code");
      assert.equal(manifest.versionCode, Number(scenario.versionCode));
      assert.equal(manifest.versionName, scenario.version);
      assert.equal(
        manifest.url,
        `https://github.com/uiliugang/t3code/releases/download/${scenario.tag}/${apkName}`,
      );
      assert.equal(manifest.sha256, expectedSha256);
      if (scenario.expectRuntimeVersion) {
        assert.equal(manifest.runtimeVersion, scenario.fingerprint);
      } else {
        assert.notProperty(manifest, "runtimeVersion");
      }
    } finally {
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  }

  const otaAssets = workflow.jobs.publish.steps.find(
    (step) => step.name === "Prepare Android OTA release assets",
  );
  assert.ok(otaAssets?.if);
  assert.include(otaAssets.if, "needs.prepare.outputs.release_channel == 'stable'");
});

it("enables macOS self-signed signing and updater artifacts only for nightly releases", () => {
  const workflow = readWorkflow();
  assert.notProperty(workflow.jobs.macos.env, "T3CODE_DESKTOP_DISABLE_UPDATE_FEED");

  const signingStep = workflow.jobs.macos.steps.find((step) => step.id === "macos_signing");
  assert.ok(signingStep?.run);
  assert.equal(signingStep.env?.RELEASE_CHANNEL, "${{ needs.prepare.outputs.release_channel }}");
  assert.include(signingStep.run, 'if [[ "$RELEASE_CHANNEL" != "nightly" ]]; then');
  assert.include(signingStep.run, "apps/desktop/certs/fork-macos-codesign.cer");
  assert.include(signingStep.run, "MACOS_SELF_SIGNED_P12_BASE64");
  assert.include(signingStep.run, "T3CODE_CLI_MAC_SIGN_IDENTITY=$expected_sha1");
  assert.include(signingStep.run, "T3CODE_CLI_MAC_SELF_SIGNED=true");

  const dmgStep = workflow.jobs.macos.steps.find((step) => step.name === "Build Apple Silicon DMG");
  assert.ok(dmgStep?.env);
  const withSigning = {
    ...context(
      "workflow_dispatch",
      "refs/heads/main",
      { publish_nightly: true },
      { release_channel: "nightly" },
    ),
    steps: { macos_signing: { outputs: { enabled: "true" } } },
  };
  const withoutSigning = {
    ...context("push", "refs/tags/v0.2.8", {}, { release_channel: "stable" }),
    steps: { macos_signing: { outputs: { enabled: "false" } } },
  };
  assert.equal(
    evaluate(
      dmgStep.env.T3CODE_DESKTOP_DISABLE_UPDATE_FEED ?? "",
      withSigning as ReturnType<typeof context>,
    ),
    "false",
  );
  assert.equal(
    evaluate(
      dmgStep.env.T3CODE_DESKTOP_MAC_SELF_SIGNED ?? "",
      withSigning as ReturnType<typeof context>,
    ),
    "true",
  );
  assert.equal(
    evaluate(
      dmgStep.env.T3CODE_DESKTOP_DISABLE_UPDATE_FEED ?? "",
      withoutSigning as ReturnType<typeof context>,
    ),
    "true",
  );
  assert.equal(
    evaluate(
      dmgStep.env.T3CODE_DESKTOP_MAC_SELF_SIGNED ?? "",
      withoutSigning as ReturnType<typeof context>,
    ),
    "false",
  );

  const updaterUpload = workflow.jobs.macos.steps.find(
    (step) => step.with?.name === "fork-macos-arm64-updater",
  );
  assert.ok(updaterUpload?.if);
  assert.equal(evaluate(updaterUpload.if, withSigning as ReturnType<typeof context>), true);
  assert.equal(evaluate(updaterUpload.if, withoutSigning as ReturnType<typeof context>), false);
  const updaterPaths = String(updaterUpload.with?.path ?? "");
  assert.include(updaterPaths, "release/*.zip");
  assert.include(updaterPaths, "release/*.zip.blockmap");
  assert.include(updaterPaths, "release/nightly-mac.yml");

  const verifyStep = workflow.jobs.macos.steps.find(
    (step) => step.name === "Verify packaged desktop starts",
  );
  assert.ok(verifyStep?.run);
  assert.include(verifyStep.run, "test ! -f release/latest-mac.yml");
  assert.include(verifyStep.run, "test ! -f release/nightly-mac.yml");
  assert.include(
    verifyStep.run,
    "test \"$(find release -maxdepth 1 -name '*.zip' | wc -l)\" -eq 0",
  );

  const cleanupStep = workflow.jobs.macos.steps.find(
    (step) => step.name === "Remove macOS signing material",
  );
  assert.equal(cleanupStep?.if, "always()");
  assert.equal(cleanupStep?.["timeout-minutes"], 2);
  assert.include(cleanupStep?.run ?? "", "t3-fork-macos-signing.p12");
  assert.include(cleanupStep?.run ?? "", "security delete-keychain");
  assert.notInclude(cleanupStep?.run ?? "", "remove-trusted-cert");

  // Execute the real macos_signing shell script for stable skip and nightly fallback paths.
  for (const [channel, expectSummary] of [
    ["stable", false],
    ["nightly", true],
  ] as const) {
    const dir = NodeFS.mkdtempSync(
      NodePath.join(NodeOS.tmpdir(), `fork-macos-signing-${channel}-`),
    );
    const outputPath = NodePath.join(dir, "output");
    const envPath = NodePath.join(dir, "env");
    const summaryPath = NodePath.join(dir, "summary");
    NodeFS.writeFileSync(outputPath, "");
    NodeFS.writeFileSync(envPath, "");
    NodeFS.writeFileSync(summaryPath, "");
    try {
      const result = NodeChildProcess.spawnSync("bash", ["-c", signingStep.run], {
        cwd: dir,
        encoding: "utf8",
        env: {
          ...process.env,
          RELEASE_CHANNEL: channel,
          MACOS_SELF_SIGNED_P12_BASE64: "",
          MACOS_SELF_SIGNED_P12_PASSWORD: "",
          GITHUB_OUTPUT: outputPath,
          GITHUB_ENV: envPath,
          GITHUB_STEP_SUMMARY: summaryPath,
          RUNNER_TEMP: dir,
        },
      });
      assert.equal(result.status, 0, result.stderr);
      assert.include(NodeFS.readFileSync(outputPath, "utf8"), "enabled=false");
      assert.equal(NodeFS.readFileSync(envPath, "utf8").trim(), "");
      assert.equal(
        NodeFS.readFileSync(summaryPath, "utf8").includes("macOS nightly signing: `ad-hoc`"),
        expectSummary,
      );
    } finally {
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  }

  const publishStep = workflow.jobs.publish.steps.find(
    (step) => step.name === "Publish GitHub Release",
  );
  assert.ok(publishStep?.run);
  const nightlyStart = publishStep.run.indexOf('if [[ "$RELEASE_CHANNEL" == "nightly" ]]; then');
  const nightlyEnd = publishStep.run.indexOf("exit 0", nightlyStart);
  const nightlyScript = publishStep.run.slice(nightlyStart, nightlyEnd);
  const stableScript = publishStep.run.slice(nightlyEnd);
  assert.include(nightlyScript, "if [[ -f nightly-mac.yml ]]; then");
  assert.include(nightlyScript, "mac_updater_files=(*.zip *.zip.blockmap nightly-mac.yml)");
  assert.include(stableScript, "test ! -f latest-mac.yml");
  assert.include(stableScript, "test ! -f nightly-mac.yml");
});
