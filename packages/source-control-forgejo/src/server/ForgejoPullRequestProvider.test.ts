import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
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

it.effect("omits sort=recentupdate when listing by creation date", () =>
  Effect.gen(function* () {
    const sorts: Array<string | null> = [];
    const provider = yield* ForgejoPullRequestProvider.make.pipe(
      Effect.provide(
        Layer.mock(ForgejoCli.ForgejoCli)({
          api: (input) => {
            const [, query] = input.path.split("?");
            sorts.push(new URLSearchParams(query).get("sort"));
            return Effect.succeed(TestSourceControlHost.processOutput("[]"));
          },
        }),
      ),
    );
    const input = {
      cwd: "/forgejo",
      repository: "maria/project",
      host: "forge.example:3000",
      state: "open" as const,
      involvement: "all" as const,
      viewer: "maria",
      limit: 10,
    };

    yield* provider.listChangeRequests(input);
    yield* provider.listChangeRequests({ ...input, sort: "created" });

    assert.deepStrictEqual(sorts, ["recentupdate", null]);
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
  pullFields: object = {},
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
                ...pullFields,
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

it.effect("lists teams asked to review alongside people", () =>
  Effect.gen(function* () {
    const provider = yield* fastForwardOnlyProvider([], fastForwardOnlySettings, [], {
      requested_reviewers: [{ login: "sam" }],
      requested_reviewers_teams: [
        null,
        { name: "Docs", organization: { username: "acme" } },
        { name: "Infra" },
      ],
    });
    const detail = yield* provider.getChangeRequest(fastForwardOnly);
    assert.deepStrictEqual(
      detail.reviewers.map((reviewer) => reviewer.login),
      ["sam", "acme/Docs", "Infra"],
    );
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

it.effect("drafts and readies a pull request through Forgejo's WIP title prefix", () =>
  Effect.gen(function* () {
    const pullResponse = (title: string, draft?: boolean) =>
      TestSourceControlHost.processOutput(
        JSON.stringify({
          number: 3,
          title,
          ...(draft === undefined ? {} : { draft }),
          body: "",
          html_url: "https://forge.example:3000/maria/project/pulls/3",
          user: { login: "maria" },
          state: "open",
          merged: false,
          head: { ref: "feature", sha: "head-sha", repo: null },
          base: { ref: "main", sha: "base-sha", repo: null },
          created_at: "2026-10-12T00:00:00Z",
          updated_at: "2026-10-12T00:00:00Z",
          closed_at: null,
          merged_at: null,
          labels: [],
        }),
      );
    const makeProvider = (
      api: (
        input: ForgejoCli.ForgejoApiInput,
      ) => Effect.Effect<ReturnType<typeof TestSourceControlHost.processOutput>>,
    ) =>
      ForgejoPullRequestProvider.make.pipe(
        Effect.provide(Layer.mock(ForgejoCli.ForgejoCli)({ api })),
      );

    let title = "Add the relay";
    let draft: boolean | undefined;
    const patches: Array<unknown> = [];
    const provider = yield* makeProvider((input) => {
      assert.strictEqual(input.path, "repos/maria/project/pulls/3");
      if (input.method === "PATCH") {
        patches.push(input.body);
        title = (input.body as { title: string }).title;
      }
      return Effect.succeed(pullResponse(title, draft));
    });
    assert.includeMembers([...provider.capabilities.actions], ["draft", "ready"]);
    const pr = {
      cwd: "/forgejo",
      repository: "maria/project",
      host: "forge.example:3000",
      number: 3,
    };

    const drafted = yield* provider.runAction({ ...pr, action: "draft" });
    assert.strictEqual(drafted?.title, "WIP: Add the relay");
    assert.strictEqual(drafted?.isDraft, true);
    yield* provider.runAction({ ...pr, action: "draft" });

    const readied = yield* provider.runAction({ ...pr, action: "ready" });
    assert.strictEqual(readied?.title, "Add the relay");
    assert.strictEqual(readied?.isDraft, false);

    title = "WIP: [WIP] Add the relay";
    const stripped = yield* provider.runAction({ ...pr, action: "ready" });
    assert.strictEqual(stripped?.title, "Add the relay");
    assert.strictEqual(stripped?.isDraft, false);
    yield* provider.runAction({ ...pr, action: "ready" });

    assert.deepStrictEqual(patches, [
      { title: "WIP: Add the relay" },
      { title: "Add the relay" },
      { title: "[WIP] Add the relay" },
      { title: "Add the relay" },
    ]);

    // When a server recognizes only `[WIP]`, stripping stops once Forgejo marks it ready.
    title = "[WIP] WIP: cleanup";
    draft = true;
    const onePrefixReady = yield* makeProvider((input) => {
      if (input.method === "PATCH") {
        title = (input.body as { title: string }).title;
        draft = /^\[WIP\]/i.test(title);
      }
      return Effect.succeed(pullResponse(title, draft));
    }).pipe(Effect.flatMap((custom) => custom.runAction({ ...pr, action: "ready" })));
    assert.strictEqual(onePrefixReady?.title, "WIP: cleanup");
    assert.strictEqual(onePrefixReady?.isDraft, false);

    title = "Draft: Add the relay";
    draft = true;
    assert.strictEqual(
      (yield* Effect.exit(provider.runAction({ ...pr, action: "ready" })))._tag,
      "Failure",
    );
    // A custom-prefix draft is already a draft, so drafting it again makes no edit.
    assert.strictEqual((yield* provider.runAction({ ...pr, action: "draft" }))?.isDraft, true);

    title = "WIP:";
    draft = true;
    assert.strictEqual(
      (yield* Effect.exit(provider.runAction({ ...pr, action: "ready" })))._tag,
      "Failure",
    );
    assert.strictEqual(patches.length, 4);

    title = "WIP: Draft: Add the relay";
    draft = true;
    assert.strictEqual(
      (yield* Effect.exit(provider.runAction({ ...pr, action: "ready" })))._tag,
      "Failure",
    );
    assert.deepStrictEqual(patches.at(-1), { title: "Draft: Add the relay" });

    title = "Add the relay";
    draft = false;
    const patchCountBeforeRejectedWip = patches.length;
    assert.strictEqual(
      (yield* Effect.exit(provider.runAction({ ...pr, action: "draft" })))._tag,
      "Failure",
    );
    // Does not issue an unconditional second PATCH to roll back.
    assert.strictEqual(patches.length, patchCountBeforeRejectedWip + 1);

    title = "é".repeat(126);
    draft = false;
    const patchCountBeforeLongTitle = patches.length;
    assert.strictEqual(
      (yield* Effect.exit(provider.runAction({ ...pr, action: "draft" })))._tag,
      "Failure",
    );
    assert.strictEqual(patches.length, patchCountBeforeLongTitle);

    // An undecodable PATCH response falls back to getPull so stacked prefixes finish stripping.
    let rereadTitle = "WIP: [WIP] Add the relay";
    let rereadPatches = 0;
    const rereadReady = yield* makeProvider((input) => {
      if (input.method === "PATCH") {
        rereadPatches++;
        rereadTitle = (input.body as { title: string }).title;
        return Effect.succeed(TestSourceControlHost.processOutput(""));
      }
      return Effect.succeed(pullResponse(rereadTitle));
    }).pipe(Effect.flatMap((reread) => reread.runAction({ ...pr, action: "ready" })));
    assert.strictEqual(rereadPatches, 2);
    assert.strictEqual(rereadReady?.title, "Add the relay");
    assert.strictEqual(rereadReady?.isDraft, false);

    // Drafting fails if a server omitting `draft` still returns an unprefixed title.
    const unchangedDraft = yield* makeProvider(() =>
      Effect.succeed(pullResponse("Add the relay")),
    ).pipe(Effect.flatMap((stale) => Effect.exit(stale.runAction({ ...pr, action: "draft" }))));
    assert.strictEqual(unchangedDraft._tag, "Failure");

    // A concurrent rename to another draft title stops the ready loop instead of stripping it.
    let concurrentPatches = 0;
    const concurrentReady = yield* makeProvider((input) => {
      if (input.method === "PATCH") concurrentPatches++;
      return Effect.succeed(
        pullResponse(input.method === "PATCH" ? "WIP: Revised" : "[WIP] Original", true),
      );
    }).pipe(
      Effect.flatMap((concurrent) => Effect.exit(concurrent.runAction({ ...pr, action: "ready" }))),
    );
    assert.strictEqual(concurrentReady._tag, "Failure");
    assert.strictEqual(concurrentPatches, 1);
  }),
);
