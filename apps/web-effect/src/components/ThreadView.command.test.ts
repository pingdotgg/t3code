import { EnvironmentId, ProjectId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { assert, describe, it, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { Component, Router } from "effect/ui";

import type { ThreadItem } from "../model.ts";
import { AppRoute } from "../routes.ts";
import * as ThreadApi from "../services/ThreadApi.ts";
import * as ServerConfigFixtures from "../services/ServerConfig.test-fixtures.ts";
import * as ThreadApiFixtures from "../services/ThreadApi.test-fixtures.ts";
import { messagesFor } from "../i18n/messages.ts";
import { snapshotFromDetail } from "../domain/thread/timeline.ts";
import {
  dispatchStarting,
  ResolveRelatedThread,
  RestoreThreadBranch,
  ThreadViewMessage,
  unstartedThreadModel,
  withDispatchStartingRow,
} from "./ThreadView.ts";

const threadId = ThreadId.make("thread-1");

layer(
  RestoreThreadBranch.layer.pipe(
    Layer.provideMerge(ThreadApiFixtures.makeMemory({ switchRefFailure: "local changes" })),
  ),
)("RestoreThreadBranch", (it) => {
  it.effect("reports a refused checkout in the server's words, as apps/web's toast", () =>
    Effect.gen(function* () {
      const result = yield* RestoreThreadBranch.make({
        threadId,
        cwd: "/repo",
        branch: "feature",
      }).effect;
      assert.deepStrictEqual(
        result,
        ThreadViewMessage.FailedRestoreBranch({ stage: "checkout", description: "local changes" }),
      );
    }),
  );
});

/** ResolveRelatedThread where the shell read takes `meanwhile`, as a wait for a new thread does. */
const resolveRelated = (meanwhile: (router: Router.Router) => Effect.Effect<unknown>) =>
  Effect.gen(function* () {
    const router = yield* Router.Router;
    const base = yield* Effect.provide(ThreadApi.ThreadApi, ThreadApiFixtures.makeMemory());
    const api = Layer.succeed(ThreadApi.ThreadApi, {
      ...base,
      relatedThreadOpen: () => meanwhile(router).pipe(Effect.as("side" as const)),
    });
    return yield* ResolveRelatedThread.make({ threadId, shellOmitsChildren: false }).effect.pipe(
      Effect.provide(ResolveRelatedThread.layer.pipe(Layer.provide(api))),
    );
  }).pipe(Effect.provide(Router.memory({ routes: AppRoute, url: "/" })));

describe("ResolveRelatedThread", () => {
  it.effect("opens nothing once the page changed while it waited, as apps/web", () =>
    Effect.gen(function* () {
      assert.deepStrictEqual(
        yield* resolveRelated(() => Effect.void),
        ThreadViewMessage.ResolvedRelatedThread({ threadId, open: "side" }),
      );
      assert.deepStrictEqual(
        yield* resolveRelated((router) =>
          router.push(AppRoute.SettingsSection({ params: { section: "connections" } })),
        ),
        Component.noop,
      );
    }),
  );
});

describe("unstartedThreadModel", () => {
  type ProviderEncoded = ServerConfigFixtures.ServerConfigOverrides["providers"];
  const codex = ProviderInstanceId.make("codex");
  const claude = ProviderInstanceId.make("claudeAgent");
  const provider = (
    instanceId: string,
    slug: string,
    fields: Partial<NonNullable<ProviderEncoded>[number]>,
  ): NonNullable<ProviderEncoded>[number] => ({
    instanceId,
    driver: instanceId,
    displayName: instanceId,
    enabled: true,
    installed: true,
    status: "ready",
    auth: { status: "authenticated" },
    version: "1.0.0",
    checkedAt: "2026-01-01T00:00:00.000Z",
    models: [{ slug, name: "Default", isDefault: true, isCustom: false, capabilities: null }],
    ...fields,
  });
  const configWithCodex = (
    codexFields: Partial<NonNullable<ProviderEncoded>[number]>,
    settings?: ServerConfigFixtures.ServerConfigOverrides["settings"],
  ) =>
    AsyncResult.success(
      ServerConfigFixtures.serverConfig({
        ...(settings === undefined ? {} : { settings }),
        providers: [
          provider(codex, "gpt-5.4", codexFields),
          provider(claude, "claude-opus-4-6", {}),
        ],
      }),
    );
  const thread: ThreadItem = {
    id: threadId,
    environmentId: EnvironmentId.make("local"),
    projectId: ProjectId.make("project-1"),
    title: "New thread",
    status: "idle",
    provider: codex,
    model: "gpt-5.4",
    interactionMode: "default",
    runtimeMode: "full-access",
    branch: null,
    updatedAt: "2026-01-01T00:00:00.000Z",
    latestMessagePreview: null,
    hasPendingApproval: false,
    lastError: null,
  };
  const installedClaude = { provider: claude, model: "claude-opus-4-6", options: [] };

  it("an unstarted thread whose agent is not installed uses an installed one, as apps/web (#51386)", () => {
    const missing = configWithCodex({
      installed: false,
      status: "error",
      auth: { status: "unknown" },
      version: null,
    });
    assert.deepStrictEqual(unstartedThreadModel(null, thread, missing), installedClaude);
    assert.isNull(unstartedThreadModel(null, { ...thread, latestMessagePreview: "Hi" }, missing));
    const checking = configWithCodex({
      installed: false,
      status: "warning",
      auth: { status: "unknown" },
      version: null,
    });
    assert.isNull(unstartedThreadModel(null, thread, checking));
  });

  it("an unstarted thread whose agent is disabled uses another one, as apps/web (#52113)", () => {
    const disabled = configWithCodex(
      { enabled: false, status: "disabled" },
      { providerInstances: { [codex]: { driver: "codex", enabled: false } } },
    );
    assert.deepStrictEqual(unstartedThreadModel(null, thread, disabled), installedClaude);
  });
});

describe("dispatchStarting", () => {
  const work = ProviderInstanceId.make("codex_work");
  const config = AsyncResult.success(
    ServerConfigFixtures.serverConfig({
      providers: [
        {
          instanceId: work,
          driver: "codex",
          displayName: "Work Codex",
          enabled: true,
          installed: true,
          status: "ready",
          auth: { status: "authenticated" },
          version: "1.0.0",
          checkedAt: "2026-01-01T00:00:00.000Z",
          models: [],
        },
      ],
    }),
  );
  const base = snapshotFromDetail({
    threadId,
    title: "Thread",
    status: "idle",
    provider: work,
    model: "gpt-5.4",
    interactionMode: "default",
    runtimeMode: "full-access",
    branch: null,
    items: [],
  });
  const withStartups = (
    providerStartups: Record<string, { readonly phase?: string } | null>,
  ): typeof base => ({ ...base, meta: { ...base.meta, providerStartups } });

  it("a send names the provider instance it starts before the run exists, as apps/web (#53774)", () => {
    const label = (snapshot: typeof base) => {
      const starting = dispatchStarting(snapshot, work, config);
      return starting === null ? null : [messagesFor(undefined)(starting.label), starting.driver];
    };
    assert.deepStrictEqual(label(base), ["Starting Work Codex", "codex"]);
    assert.deepStrictEqual(label(withStartups({ [work]: { phase: "mcp" } })), [
      "Starting Work Codex MCP servers",
      "codex",
    ]);
    assert.isNull(label(withStartups({ [work]: null })));
    assert.isNull(dispatchStarting(base, ProviderInstanceId.make("unknown"), config));
  });

  it("the dispatch's row ends the timeline until the run's own row shows", () => {
    const starting = { label: "Starting Work Codex", driver: "codex" };
    const rows = withDispatchStartingRow(base.rows, starting);
    assert.deepStrictEqual(rows.at(-1)?._tag, "Thinking");
    assert.strictEqual(withDispatchStartingRow(rows, starting), rows);
    assert.strictEqual(withDispatchStartingRow(base.rows, null), base.rows);
  });
});
