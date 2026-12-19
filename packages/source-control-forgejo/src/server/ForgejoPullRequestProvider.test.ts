import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";

import * as ForgejoCli from "./ForgejoCli.ts";
import * as ForgejoPullRequestProvider from "./ForgejoPullRequestProvider.ts";

it.effect("filters listed pull requests by the requested state", () =>
  Effect.gen(function* () {
    // Forgejo answers a `state=closed` query with merged and closed-unmerged rows alike.
    const rows = [true, false].map((merged) => ({
      number: merged ? 1 : 2,
      title: `Pull request ${merged ? 1 : 2}`,
      body: "",
      html_url: `https://forge.example:3000/maria/project/pulls/${merged ? 1 : 2}`,
      user: { login: "maria" },
      state: "closed",
      merged,
      head: { ref: "feature", sha: "head-sha", repo: null },
      base: { ref: "main", sha: "base-sha", repo: null },
      created_at: "2026-10-12T00:00:00Z",
      updated_at: "2026-10-12T00:00:00Z",
      closed_at: "2026-10-13T00:00:00Z",
      merged_at: merged ? "2026-10-13T00:00:00Z" : null,
      labels: [],
    }));
    const provider = yield* ForgejoPullRequestProvider.make.pipe(
      Effect.provide(
        Layer.mock(ForgejoCli.ForgejoCli)({
          api: (input) => {
            const [path, query] = input.path.split("?");
            assert.strictEqual(path, "repos/maria/project/pulls");
            const params = new URLSearchParams(query);
            // A merged list asks Forgejo for closed rows and separates them itself.
            const state = params.get("state");
            assert.ok(state === "closed" || state === "open" || state === "all");
            const page = params.get("page") === "1" && state !== "open" ? rows : [];
            return Effect.succeed(TestSourceControlHost.processOutput(JSON.stringify(page)));
          },
        }),
      ),
    );
    const input = {
      cwd: "/forgejo",
      repository: "maria/project",
      host: "forge.example:3000",
      involvement: "all" as const,
      viewer: "maria",
      limit: 10,
    };
    const numbers = (state: "open" | "closed" | "merged" | "all") =>
      provider
        .listChangeRequests({ ...input, state })
        .pipe(Effect.map((page) => page.items.map((item) => item.number)));

    assert.deepStrictEqual(yield* numbers("merged"), [1]);
    assert.deepStrictEqual(yield* numbers("closed"), [2]);
    assert.deepStrictEqual(yield* numbers("all"), [1, 2]);
    assert.deepStrictEqual(yield* numbers("open"), []);
  }),
);

const fastForwardOnly = {
  cwd: "/forgejo",
  repository: "maria/project",
  host: "forge.example:3000",
  number: 3,
};
const fastForwardOnlySettings = {
  allow_merge_commits: false,
  allow_squash_merge: false,
  allow_rebase: false,
  allow_rebase_explicit: false,
  allow_fast_forward_only_merge: true,
  default_merge_style: "fast-forward-only",
};
const fastForwardOnlyProvider = (
  writes: Array<{ path: string; body: unknown; method?: string }>,
  mergeSettings: object = fastForwardOnlySettings,
  timeline: ReadonlyArray<{ type: string } | null> = [],
) =>
  ForgejoPullRequestProvider.make.pipe(
    Effect.provide(
      Layer.mock(ForgejoCli.ForgejoCli)({
        api: (input) => {
          const [path, query] = input.path.split("?");
          const reply = (value: unknown) =>
            Effect.succeed(TestSourceControlHost.processOutput(JSON.stringify(value)));
          if (input.method === "POST") {
            writes.push({ path: input.path, body: input.body });
            return reply("");
          }
          if (input.method === "DELETE") {
            writes.push({ path: input.path, body: input.body, method: "DELETE" });
            return reply("");
          }
          switch (path) {
            case "user":
              return reply({ login: "maria" });
            case "repos/maria/project":
              return reply({
                full_name: "maria/project",
                permissions: { push: true, admin: true },
                ...mergeSettings,
              });
            case "repos/maria/project/pulls/3":
              return reply({
                number: 3,
                title: "Fast-forward me",
                body: "",
                html_url: "https://forge.example:3000/maria/project/pulls/3",
                user: { login: "maria" },
                state: "open",
                merged: false,
                mergeable: true,
                head: { ref: "feature", sha: "head-sha", repo: null },
                base: { ref: "main", sha: "base-sha", repo: null },
                merge_base: "base-sha",
                created_at: "2026-10-12T00:00:00Z",
                updated_at: "2026-10-12T00:00:00Z",
                closed_at: null,
                merged_at: null,
                labels: [],
              });
            case "repos/maria/project/branches/main":
              return reply({});
            case "repos/maria/project/issues/3/timeline":
              // Without a `link` header the provider pages until one comes back empty.
              return reply(new URLSearchParams(query).get("page") === "1" ? timeline : []);
            default:
              return reply([]);
          }
        },
      }),
    ),
  );

it.effect("offers a fast-forward merge on a repository that only allows fast-forward", () =>
  Effect.gen(function* () {
    const provider = yield* fastForwardOnlyProvider([]);
    const detail = yield* provider.getChangeRequest(fastForwardOnly);
    const allowed = provider.capabilities.mergeMethods.filter(
      (method) => detail.mergeCapabilities[method],
    );
    assert.deepStrictEqual(allowed, ["fast-forward"]);
  }),
);

it.effect("schedules a squash merge for when checks succeed", () =>
  Effect.gen(function* () {
    const writes: Array<{ path: string; body: unknown }> = [];
    const provider = yield* fastForwardOnlyProvider(writes, {});
    yield* provider.runAction({
      ...fastForwardOnly,
      action: "enable-auto-merge",
      mergeMethod: "squash",
    });
    assert.deepStrictEqual(writes, [
      {
        path: "repos/maria/project/pulls/3/merge",
        body: { Do: "squash", delete_branch_after_merge: false, merge_when_checks_succeed: true },
      },
    ]);
  }),
);

it.effect("reads auto-merge state from the latest timeline schedule event", () =>
  Effect.gen(function* () {
    const autoMerge = (timeline: ReadonlyArray<{ type: string }>) =>
      fastForwardOnlyProvider([], {}, timeline).pipe(
        Effect.flatMap((provider) => provider.getChangeRequest(fastForwardOnly)),
        Effect.map((detail) => detail.autoMergeEnabled),
      );
    assert.strictEqual(yield* autoMerge([]), false);
    assert.strictEqual(
      yield* autoMerge([{ type: "comment" }, { type: "pull_scheduled_merge" }, { type: "label" }]),
      true,
    );
    assert.strictEqual(
      yield* autoMerge([{ type: "pull_scheduled_merge" }, { type: "pull_cancel_scheduled_merge" }]),
      false,
    );
  }),
);

// Forgejo answers `null` for a timeline event whose referenced issue or comment is gone.
it.effect("reads auto-merge state past a null timeline entry", () =>
  Effect.gen(function* () {
    const detail = yield* fastForwardOnlyProvider([], {}, [
      { type: "comment" },
      null,
      { type: "pull_scheduled_merge" },
    ]).pipe(Effect.flatMap((provider) => provider.getChangeRequest(fastForwardOnly)));
    assert.strictEqual(detail.autoMergeEnabled, true);
  }),
);

// An empty `link` header marks the last page.
const labelPage = (value: unknown) =>
  Effect.succeed({
    ...TestSourceControlHost.processOutput(JSON.stringify(value)),
    stderr: "link: \n",
  });

it.effect("lists organization labels after repository labels, tolerating a personal owner", () =>
  Effect.gen(function* () {
    // A stateful pull request: org labels refuse a DELETE by id as Forgejo 17 does, and
    // `afterRead` lands another user's edit right after the next read is answered.
    const catalog = [
      { id: 3, name: "bug", color: "d73a4a" },
      { id: 4, name: "wip", color: "cccccc" },
      { id: 101, name: "security", color: "ff0000" },
    ];
    let applied: Array<number> = [];
    let afterRead: (() => void) | undefined;
    const respond = (
      input: ForgejoCli.ForgejoApiInput,
      orgLabels: ReturnType<typeof labelPage> | Effect.Effect<never, ForgejoCli.ForgejoCliError>,
    ) => {
      const [route] = input.path.split("?");
      const body = input.body as { labels: Array<number> } | undefined;
      if (route === "repos/forgejo/acme/web/issues/3/labels") {
        if (input.method === "POST")
          applied = [...applied, ...body!.labels.filter((id) => !applied.includes(id))];
        if (input.method === "PUT") applied = [...body!.labels];
        return labelPage("");
      }
      const deleted = /^repos\/forgejo\/acme\/web\/issues\/3\/labels\/(\d+)$/.exec(route ?? "");
      if (deleted && input.method === "DELETE") {
        const id = Number(deleted[1]);
        if (id === 101)
          return Effect.fail(
            new ForgejoCli.ForgejoCliError({
              command: "fj",
              cwd: "/forgejo",
              detail: "label does not exist",
              httpStatus: 422,
            }),
          );
        applied = applied.filter((other) => other !== id);
        return labelPage("");
      }
      if (route === "repos/forgejo/acme/web/labels") {
        return labelPage(catalog.filter((label) => label.id < 100));
      }
      if (route === "orgs/acme/labels") return orgLabels;
      if (route === "repos/forgejo/acme/web/pulls/3") {
        return labelPage({
          number: 3,
          title: "Tighten auth",
          body: "",
          html_url: "https://forge.example:3000/forgejo/acme/web/pulls/3",
          user: { login: "maria" },
          state: "open",
          merged: false,
          head: { ref: "feature", sha: "head-sha", repo: null },
          base: { ref: "main", sha: "base-sha", repo: null },
          created_at: "2026-10-12T00:00:00Z",
          updated_at: "2026-10-12T00:00:00Z",
          closed_at: null,
          merged_at: null,
          labels: catalog.filter((label) => applied.includes(label.id)),
        });
      }
      return Effect.die(`unexpected route ${route}`);
    };
    const make = (
      orgLabels: ReturnType<typeof labelPage> | Effect.Effect<never, ForgejoCli.ForgejoCliError>,
    ) =>
      ForgejoPullRequestProvider.make.pipe(
        Effect.provide(
          Layer.mock(ForgejoCli.ForgejoCli)({
            api: (input) =>
              Effect.suspend(() => {
                const response = respond(input, orgLabels);
                const edit = input.method === undefined ? afterRead : undefined;
                if (!edit) return response;
                afterRead = undefined;
                edit();
                return response;
              }),
          }),
        ),
      );
    const input = { cwd: "/forgejo", repository: "forgejo/acme/web", host: "forge.example:3000" };

    const org = yield* make(
      labelPage([
        { id: 99, name: "bug", color: "000000" },
        { id: 101, name: "security", color: "ff0000" },
      ]),
    );
    assert.deepStrictEqual(yield* org.listRepositoryLabels!(input), {
      items: [
        { name: "bug", color: "d73a4a" },
        { name: "wip", color: "cccccc" },
        { name: "security", color: "ff0000" },
      ],
      truncated: false,
    });
    const pull = { ...input, number: 3 };
    yield* org.setLabels!({ ...pull, labels: ["bug", "security"], applied: true });
    assert.deepStrictEqual(applied, [3, 101]);
    assert.deepStrictEqual(yield* org.listLabelCandidates!(pull), {
      candidates: [
        { name: "bug", color: "d73a4a", description: null, isApplied: true },
        { name: "wip", color: "cccccc", description: null, isApplied: false },
        { name: "security", color: "ff0000", description: null, isApplied: true },
      ],
      truncated: false,
    });

    afterRead = () => {
      applied = [...applied, 4];
    };
    yield* org.setLabels!({ ...pull, labels: ["bug"], applied: false });
    assert.deepStrictEqual(applied, [101, 4]);
    yield* org.setLabels!({ ...pull, labels: ["security"], applied: false });
    assert.deepStrictEqual(applied, [4]);

    const personal = yield* make(
      Effect.fail(
        new ForgejoCli.ForgejoCliError({
          command: "fj",
          cwd: "/forgejo",
          detail: "404",
          reason: "not-found",
          httpStatus: 404,
        }),
      ),
    );
    assert.deepStrictEqual(yield* personal.listRepositoryLabels!(input), {
      items: [
        { name: "bug", color: "d73a4a" },
        { name: "wip", color: "cccccc" },
      ],
      truncated: false,
    });
  }),
);

it.effect("retries a merge Forgejo refuses while it is still computing mergeability", () =>
  Effect.gen(function* () {
    const merges: Array<string> = [];
    const provider = yield* ForgejoPullRequestProvider.make.pipe(
      Effect.provide(
        Layer.mock(ForgejoCli.ForgejoCli)({
          api: (input) => {
            if (input.method === "POST") {
              merges.push(input.path);
              // Forgejo's answer while a pull request's status is still "checking".
              return merges.length === 1
                ? Effect.fail(
                    new ForgejoCli.ForgejoCliError({
                      command: "fj",
                      cwd: "/forgejo",
                      httpStatus: 405,
                      detail:
                        'Forgejo API request failed (HTTP 405): {"message":"Please try again later"}',
                    }),
                  )
                : Effect.succeed(TestSourceControlHost.processOutput(""));
            }
            return Effect.succeed(
              TestSourceControlHost.processOutput(
                JSON.stringify(
                  input.path === "repos/maria/project"
                    ? { full_name: "maria/project", permissions: { push: true, admin: true } }
                    : {},
                ),
              ),
            );
          },
        }),
      ),
    );
    const fiber = yield* Effect.forkChild(
      provider.runAction({ ...fastForwardOnly, action: "merge", mergeMethod: "merge" }),
    );
    yield* TestClock.adjust("1 minute");
    yield* Fiber.join(fiber);
    assert.deepStrictEqual(merges, [
      "repos/maria/project/pulls/3/merge",
      "repos/maria/project/pulls/3/merge",
    ]);
  }),
);

const actionsProvider = (
  calls: Array<string>,
  answer: (path: string) => Effect.Effect<string, ForgejoCli.ForgejoCliError>,
) =>
  ForgejoPullRequestProvider.make.pipe(
    Effect.provide(
      Layer.mock(ForgejoCli.ForgejoCli)({
        api: (input) => {
          calls.push(`${input.method ?? "GET"} ${input.path}`);
          return answer(input.path).pipe(Effect.map(TestSourceControlHost.processOutput));
        },
      }),
    ),
  );
const actionsRepo = { cwd: "/forgejo", repository: "maria/project", host: "forge.example:3000" };
// Forgejo links a job's status to `actions/runs/{run number}/jobs/{index}`, the index in id order.
const actionsAnswer = (path: string) =>
  Effect.succeed(
    path === "repos/maria/project/actions/runs?run_number=7"
      ? JSON.stringify({ workflow_runs: [{ id: 41 }], total_count: 1 })
      : path === "repos/maria/project/actions/runs/41/jobs"
        ? JSON.stringify([{ id: 902 }, { id: 901 }])
        : path === "repos/maria/project/actions/jobs/902/logs"
          ? "setting up\nfirst-line\nboom-marker\nJob 'bad' failed\n"
          : "",
  );

it.effect("reads the log of a failed Forgejo Actions job", () =>
  Effect.gen(function* () {
    const calls: Array<string> = [];
    const provider = yield* actionsProvider(calls, actionsAnswer);
    const logs = yield* provider.getCheckLogs!({
      ...actionsRepo,
      tailLines: 2,
      checks: [
        {
          name: "/ bad (pull_request)",
          url: "https://forge.example:3000/maria/project/actions/runs/7/jobs/1",
        },
      ],
    });
    assert.deepStrictEqual(logs, [
      {
        name: "/ bad (pull_request)",
        url: "https://forge.example:3000/maria/project/actions/runs/7/jobs/1",
        log: "boom-marker\nJob 'bad' failed",
        truncated: true,
        detail: null,
      },
    ]);
  }),
);

it.effect("re-runs a finished Forgejo Actions job and explains what it cannot re-run", () =>
  Effect.gen(function* () {
    const calls: Array<string> = [];
    const provider = yield* actionsProvider(calls, actionsAnswer);
    const reruns = yield* provider.rerunChecks!({
      ...actionsRepo,
      checks: [
        { name: "ok", url: "https://forge.example:3000/maria/project/actions/runs/7/jobs/0" },
        { name: "external", url: "https://ci.example/builds/7" },
        {
          name: "elsewhere",
          url: "https://other.example/maria/project/actions/runs/7/jobs/0",
        },
      ],
    });
    assert.deepStrictEqual(reruns, [
      { name: "ok", rerun: true, detail: null },
      {
        name: "external",
        rerun: false,
        detail: "This check is not a Forgejo Actions job, so it cannot be re-run from here.",
      },
      {
        name: "elsewhere",
        rerun: false,
        detail: "This check is not a Forgejo Actions job, so it cannot be re-run from here.",
      },
    ]);
    assert.strictEqual(calls.filter((call) => call.startsWith("POST")).length, 1);
    assert.include(calls, "POST repos/maria/project/actions/jobs/901/rerun");

    // Forgejo 16 and earlier have no job re-run endpoint.
    const older = yield* actionsProvider([], (path) =>
      path.endsWith("/rerun")
        ? Effect.fail(
            new ForgejoCli.ForgejoCliError({
              command: "fj",
              cwd: "/forgejo",
              httpStatus: 404,
              reason: "not-found",
              detail: "Forgejo repository or pull request was not found.",
            }),
          )
        : actionsAnswer(path),
    );
    const refused = yield* older.rerunChecks!({
      ...actionsRepo,
      checks: [
        { name: "ok", url: "https://forge.example:3000/maria/project/actions/runs/7/jobs/0" },
      ],
    });
    assert.strictEqual(refused[0]?.rerun, false);
    assert.include(refused[0]?.detail ?? "", "Push a new commit");
  }),
);
