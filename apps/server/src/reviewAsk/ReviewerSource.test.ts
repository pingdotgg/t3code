import { describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as References from "effect/References";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ProcessRunner from "../processRunner.ts";
import * as ReviewerSource from "./ReviewerSource.ts";

const MR = "https://gitlab.example.com/example-group/web/storefront/-/merge_requests/88";

const REVIEWDESK_CALL = {
  command: "reviewdesk",
  args: ["reviewers", MR, "--json"],
  timeout: "10 seconds",
};
const HOME_REVIEWDESK_CALL = {
  ...REVIEWDESK_CALL,
  command: "/home/example/.reviewdesk/bin/reviewdesk",
};
const GLAB_CALL = {
  command: "glab",
  args: [
    "api",
    "projects/example-group%2Fweb%2Fstorefront/merge_requests/88/approval_state",
    "--hostname",
    "gitlab.example.com",
  ],
  timeout: "15 seconds",
};

const EXAMPLE_STDOUT =
  '{"schemaVersion":1,"projectId":412,"iid":88,"headSha":"3f2c9a1e0b7d4c5a6e8f9012ab34cd56ef7890ab","viewer":"author","state":"needs-people","suggested":[{"userId":1201,"username":"tove.l","name":"Tove Lindqvist","reasons":[{"kind":"code-owner","text":"Owns packages/payments"},{"kind":"light-load","text":"2 reviews open"}],"optional":false,"requested":false}],"alternatives":[{"userId":1377,"username":"sam.k","name":"Sam Kariuki","reasons":[{"kind":"knows-area","text":"Knows checkout/"},{"kind":"available","text":"Available"}],"optional":true,"requested":false}],"reviewers":[],"computedAt":"2026-12-03T18:02:11.000Z"}\n';

const TOVE = {
  name: "Tove Lindqvist",
  gitlabUsername: "tove.l",
  reasons: ["Owns packages/payments", "2 reviews open"],
};
const SAM = {
  name: "Sam Kariuki",
  gitlabUsername: "sam.k",
  reasons: ["Knows checkout/", "Available"],
};

const person = (id: number, username: string, name: string) => ({
  id,
  username,
  name,
  state: "active",
  web_url: `https://gitlab.example.com/${username}`,
});
const author = person(1, "ines.m", "Ines Moreau");
const approved = person(2, "noor.a", "Noor Adeyemi");
const priya = person(3, "priya.r", "Priya Raman");
const sam = person(4, "sam.k", "Sam Kariuki");

const APPROVAL_STATE = JSON.stringify({
  approval_rules_overwritten: false,
  rules: [
    {
      id: 11,
      name: "Storefront maintainers",
      rule_type: "regular",
      code_owner: false,
      approvals_required: 1,
      eligible_approvers: [priya, author, approved, sam],
      approved_by: [approved],
      approved: true,
    },
    {
      id: 12,
      name: "/checkout/",
      rule_type: "code_owner",
      code_owner: true,
      approvals_required: 1,
      eligible_approvers: [sam, approved, author],
      approved_by: [approved],
      approved: true,
    },
  ],
});

const FROM_GITLAB = {
  source: "gitlab",
  people: [
    { name: "Sam Kariuki", gitlabUsername: "sam.k", reasons: ["Code owner: /checkout/"] },
    { name: "Priya Raman", gitlabUsername: "priya.r", reasons: ["Storefront maintainers"] },
  ],
};

type Run = ProcessRunner.ProcessRunner["Service"]["run"];

const exited = (stdout: string, code = 0) =>
  Effect.succeed({
    stdout,
    stderr: code === 0 ? "" : "reviewers: unavailable\n",
    code: ChildProcessSpawner.ExitCode(code),
    timedOut: false,
    stdoutTruncated: false,
    stderrTruncated: false,
    stdoutInvalidUtf8: false,
    stderrInvalidUtf8: false,
  });

const missingBinary: Run = (input) =>
  Effect.fail(
    new ProcessRunner.ProcessSpawnError({
      command: input.command,
      argumentCount: input.args.length,
      cause: PlatformError.systemError({
        _tag: "NotFound",
        module: "ChildProcess",
        method: "spawn",
      }),
    }),
  );

const timedOut: Run = (input) =>
  Effect.fail(
    new ProcessRunner.ProcessTimeoutError({
      command: input.command,
      argumentCount: input.args.length,
      timeoutMs: 10_000,
    }),
  );

const setup = Effect.fnUntraced(function* (reviewdesk: Run, glab?: Run) {
  const calls: ProcessRunner.ProcessRunInput[] = [];
  const runner = ProcessRunner.ProcessRunner.of({
    run: (input) =>
      Effect.suspend(() => {
        calls.push(input);
        return input.command === "glab"
          ? (glab?.(input) ?? exited(APPROVAL_STATE))
          : reviewdesk(input);
      }),
  });
  const context = yield* Layer.build(
    ReviewerSource.layer.pipe(
      Layer.provide(Layer.mergeAll(Layer.succeed(ProcessRunner.ProcessRunner, runner), Path.layer)),
    ),
  ).pipe(Effect.provideService(HostProcess.HomeDirectory, "/home/example"));
  return { reviewers: Context.get(context, ReviewerSource.ReviewerSource), calls };
});

describe("ReviewerSource with reviewdesk", () => {
  it.effect("reads the contract's example answer", () =>
    Effect.gen(function* () {
      const { reviewers, calls } = yield* setup(() => exited(EXAMPLE_STDOUT));

      expect(yield* reviewers.suggest({ prUrl: MR })).toEqual({
        source: "reviewdesk",
        people: [TOVE, SAM],
      });
      expect(calls).toEqual([REVIEWDESK_CALL]);
    }),
  );

  it.effect("leaves out the author", () =>
    Effect.gen(function* () {
      const { reviewers } = yield* setup(() => exited(EXAMPLE_STDOUT));

      expect(yield* reviewers.suggest({ prUrl: MR, authorUsername: "tove.l" })).toEqual({
        source: "reviewdesk",
        people: [SAM],
      });
    }),
  );

  it.effect("keeps suggested before alternatives in order and each username once", () =>
    Effect.gen(function* () {
      const entry = (username: string, text: string) => ({
        username,
        name: username,
        reasons: [{ kind: "a-kind-added-later", text }],
      });
      const { reviewers } = yield* setup(() =>
        exited(
          JSON.stringify({
            schemaVersion: 1,
            state: "needs-people",
            suggested: [entry("zed", "first"), entry("amy", "second")],
            alternatives: [entry("zed", "repeated"), entry("mia", "third"), entry("bo", "fourth")],
          }),
        ),
      );

      const result = yield* reviewers.suggest({ prUrl: MR });
      expect(result.people.map((each) => [each.gitlabUsername, each.reasons])).toEqual([
        ["zed", ["first"]],
        ["amy", ["second"]],
        ["mia", ["third"]],
        ["bo", ["fourth"]],
      ]);
    }),
  );

  it.effect("runs the installer's binary when reviewdesk is not on PATH", () =>
    Effect.gen(function* () {
      const { reviewers, calls } = yield* setup((input) =>
        input.command === "reviewdesk" ? missingBinary(input) : exited(EXAMPLE_STDOUT),
      );

      expect((yield* reviewers.suggest({ prUrl: MR })).source).toBe("reviewdesk");
      expect(calls).toEqual([REVIEWDESK_CALL, HOME_REVIEWDESK_CALL]);
    }),
  );
});

describe("ReviewerSource falling back to GitLab approval rules", () => {
  it.effect.each([1, 2, 3, 4, 5])("falls back on reviewdesk exit %i", (code) =>
    Effect.gen(function* () {
      const { reviewers, calls } = yield* setup(() => exited(EXAMPLE_STDOUT, code));

      expect(yield* reviewers.suggest({ prUrl: MR, authorUsername: "ines.m" })).toEqual(
        FROM_GITLAB,
      );
      expect(calls).toEqual([REVIEWDESK_CALL, GLAB_CALL]);
    }),
  );

  it.effect("falls back when the binary is missing from PATH and the home directory", () =>
    Effect.gen(function* () {
      const { reviewers, calls } = yield* setup(missingBinary);

      expect(yield* reviewers.suggest({ prUrl: MR, authorUsername: "ines.m" })).toEqual(
        FROM_GITLAB,
      );
      expect(calls).toEqual([REVIEWDESK_CALL, HOME_REVIEWDESK_CALL, GLAB_CALL]);
    }),
  );

  it.effect("falls back on a timeout without trying another binary", () =>
    Effect.gen(function* () {
      const { reviewers, calls } = yield* setup(timedOut);

      expect(yield* reviewers.suggest({ prUrl: MR, authorUsername: "ines.m" })).toEqual(
        FROM_GITLAB,
      );
      expect(calls).toEqual([REVIEWDESK_CALL, GLAB_CALL]);
    }),
  );

  it.effect.each([
    ["is not JSON", "reviewers are on their way\n"],
    [
      "has another schema version",
      EXAMPLE_STDOUT.replace('"schemaVersion":1', '"schemaVersion":2'),
    ],
    ["lacks a username", EXAMPLE_STDOUT.replace('"username":"tove.l",', "")],
  ] as const)("falls back when the body %s", ([, stdout]) =>
    Effect.gen(function* () {
      const { reviewers } = yield* setup(() => exited(stdout));

      expect(yield* reviewers.suggest({ prUrl: MR, authorUsername: "ines.m" })).toEqual(
        FROM_GITLAB,
      );
    }),
  );

  it.effect("falls back when the facts are pending and nobody is suggested yet", () =>
    Effect.gen(function* () {
      const { reviewers } = yield* setup(() =>
        exited(
          JSON.stringify({
            schemaVersion: 1,
            state: "facts-pending",
            suggested: [],
            alternatives: [{ username: "sam.k", name: "Sam Kariuki", reasons: [] }],
          }),
        ),
      );

      expect(yield* reviewers.suggest({ prUrl: MR, authorUsername: "ines.m" })).toEqual(
        FROM_GITLAB,
      );
    }),
  );

  it.effect.each([
    ["exits non-zero", () => exited("", 1)],
    ["is missing", missingBinary],
    ["times out", timedOut],
  ] as const)("answers none when glab also %s", ([, glab]) =>
    Effect.gen(function* () {
      const { reviewers } = yield* setup(() => exited("", 1), glab);

      expect(yield* reviewers.suggest({ prUrl: MR })).toEqual({ source: "none", people: [] });
    }),
  );
});

it.effect("a pull request that is not a GitLab merge request spawns nothing", () =>
  Effect.gen(function* () {
    const { reviewers, calls } = yield* setup(() => exited(EXAMPLE_STDOUT));

    expect(
      yield* reviewers.suggest({ prUrl: "https://github.com/example-org/widgets/pull/7" }),
    ).toEqual({ source: "none", people: [] });
    expect(calls).toEqual([]);
  }),
);

it.effect("logs one line with only the source, exit code and count", () =>
  Effect.gen(function* () {
    const lines: Array<{ message: unknown; annotations: object }> = [];
    const logger = Logger.make((options) => {
      lines.push({
        message: options.message,
        annotations: { ...options.fiber.getRef(References.CurrentLogAnnotations) },
      });
    });
    const { reviewers } = yield* setup(() => exited(EXAMPLE_STDOUT));

    yield* reviewers
      .suggest({ prUrl: MR })
      .pipe(
        Effect.provide(Logger.layer([logger])),
        Effect.provideService(References.MinimumLogLevel, "Debug"),
      );

    expect(lines.map((line) => line.annotations)).toEqual([
      { source: "reviewdesk", exitCode: 0, count: 2 },
    ]);
    const messages = lines.map((line) => String(line.message)).join();
    expect(messages).not.toContain("gitlab.example.com");
    expect(messages).not.toContain("Tove");
  }),
);
