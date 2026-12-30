import { CABRICODE_KIND } from "@cabricode/issue-tracker-cabricode/shared/issueUrl";
import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as CabriCodeIssueSync from "../issue/CabriCodeIssueSync.ts";
import * as ThreadIssueService from "../orchestration-v2/ThreadIssueService.ts";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as IssueTrackerBindings from "../persistence/IssueTrackerBindings.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as CabriCodeDispatchClient from "./CabriCodeDispatchClient.ts";
import { RELAY_ENVIRONMENT_CREDENTIAL_SECRET, RELAY_URL_SECRET } from "./config.ts";

const AT = "2026-12-29T10:00:00.000Z";
const PROJECT = ProjectId.make("project-1");
const queued = (id: string, scopeKey = "WEB") => ({
  id,
  scopeKey,
  issueKey: `${scopeKey}-1`,
  environmentId: "env-1",
  status: "queued",
  triggerSource: "auto_rule",
  createdAt: AT,
});

/** A machine with one project on WEB's issues, whose cloud has `dispatches` for it. */
const start = Effect.fnUntraced(function* (
  dispatches: ReadonlyArray<ReturnType<typeof queued>>,
  {
    accept = "true",
    asked = {},
    cancelled = "",
  }: { readonly accept?: string; readonly asked?: object; readonly cancelled?: string } = {},
) {
  const requests: Array<string> = [];
  const launched: Array<Parameters<ThreadLaunch.ThreadLaunchService["Service"]["launch"]>[0]> = [];
  const linked: Array<unknown> = [];
  /** What the machine told the cloud, by dispatch. */
  const reports = yield* Queue.unbounded<readonly [string, unknown]>();
  const http = HttpClient.make((request) =>
    Effect.sync(() => {
      const { pathname } = new URL(request.url);
      expect(request.headers.authorization).toBe("Bearer credential");
      requests.push(`${request.method} ${pathname}`);
      const [, id = "", action] = /dispatches\/([^/]+)\/(\w+)$/u.exec(pathname) ?? [];
      const answer = (body: unknown, status = 200) =>
        HttpClientResponse.fromWeb(request, Response.json(body, { status }));
      if (action === undefined) return answer({ dispatches });
      if (action === "claim" && id === cancelled) {
        return answer({ _tag: "CabriCodeConflictError", detail: "Gone." }, 409);
      }
      const dispatch = dispatches.find((candidate) => candidate.id === id)!;
      if (action === "complete") {
        if (request.body._tag !== "Uint8Array") throw new Error("Sent no JSON.");
        const report = JSON.parse(new TextDecoder().decode(request.body.body));
        Queue.offerUnsafe(reports, [id, report]);
        return answer({ ...dispatch, status: report.status });
      }
      return answer({
        ...dispatch,
        status: "running",
        issueTitle: "Login fails",
        issueUrl: `https://cloud.test/cabricode/issue/${dispatch.issueKey}`,
        prompt: "Fix the login",
        defaultProvider: null,
        defaultModel: null,
        ...asked,
      });
    }),
  );
  const secrets: Record<string, string> = {
    [RELAY_URL_SECRET]: "https://cloud.test",
    [RELAY_ENVIRONMENT_CREDENTIAL_SECRET]: "credential",
  };
  const project = {
    id: PROJECT,
    title: "web",
    workspaceRoot: "/workspace/web",
    defaultModelSelection: { instanceId: "claudeAgent", model: "claude-opus-5-6" },
    scripts: [],
    createdAt: AT,
    updatedAt: AT,
  };
  const layerMachine = Layer.mergeAll(
    Layer.succeed(HostProcess.Environment, { CABRICODE_ACCEPT_ISSUE_DISPATCH: accept }),
    Layer.succeed(HttpClient.HttpClient, http),
    Layer.succeed(ServerSecretStore.ServerSecretStore, {
      get: (name: string) =>
        Effect.succeed(
          Option.map(Option.fromNullishOr(secrets[name]), (value) =>
            new TextEncoder().encode(value),
          ),
        ),
    } as never),
    Layer.succeed(ServerEnvironment.ServerEnvironment, {
      getEnvironmentId: Effect.succeed(EnvironmentId.make("env-1")),
    } as never),
    Layer.succeed(CabriCodeIssueSync.CabriCodeIssueSync, {
      refreshes: Stream.concat(Stream.make(0), Stream.never),
      remoteThreads: () => Effect.succeed([]),
    }),
    Layer.succeed(IssueTrackerBindings.IssueTrackerBindingsRepository, {
      list: () => Effect.succeed(new Map([[PROJECT, { tracker: CABRICODE_KIND, scope: "WEB" }]])),
    } as never),
    Layer.succeed(ProjectService.ProjectService, {
      listShells: () => Effect.succeed([{ ...project, id: ProjectId.make("other") }, project]),
    } as never),
    Layer.succeed(ProviderRegistry.ProviderRegistry, {
      getProviders: Effect.succeed([
        { instanceId: "codex", driver: "codex", enabled: true },
        { instanceId: "off", driver: "codex", enabled: false },
      ]),
    } as never),
    Layer.succeed(ThreadLaunch.ThreadLaunchService, {
      isNonGitProject: () => Effect.succeed(false),
      launch: (input: (typeof launched)[number]) =>
        Effect.sync(() => {
          launched.push(input);
          return { threadId: ThreadId.make("thread-7") };
        }),
    } as never),
    Layer.succeed(ThreadIssueService.ThreadIssueService, {
      link: (input: unknown) =>
        Effect.sync(() => {
          linked.push(input);
          return { alreadyLinked: false };
        }),
    } as never),
    ServerSettings.layerTest(),
  );
  yield* Layer.build(CabriCodeDispatchClient.layer.pipe(Layer.provide(layerMachine)));
  return { requests, launched, linked, report: Queue.take(reports) };
});

describe("the issues the cloud hands to this machine", () => {
  it.effect("start a thread in the project of their scope, and the cloud hears which", () =>
    Effect.gen(function* () {
      const machine = yield* start([queued("d-0"), queued("d-1")], { cancelled: "d-0" });
      expect(yield* machine.report).toEqual(["d-1", { status: "completed", threadId: "thread-7" }]);
      expect(machine.launched).toMatchObject([
        {
          projectId: PROJECT,
          title: "WEB-1: Login fails",
          modelSelection: { instanceId: "claudeAgent", model: "claude-opus-5-6" },
          workspaceStrategy: { type: "worktree", baseRef: "HEAD" },
          initialMessage: { text: "Fix the login" },
        },
      ]);
      expect(machine.linked).toMatchObject([
        { threadId: "thread-7", ref: { scope: "WEB", key: "WEB-1" }, source: "agent" },
      ]);
    }),
  );

  it.effect("use the provider and model the rule names", () =>
    Effect.gen(function* () {
      const asked = { defaultProvider: "codex", defaultModel: "gpt-5" };
      const machine = yield* start([queued("d-1")], { asked });
      yield* machine.report;
      expect(machine.launched[0]?.modelSelection).toEqual({ instanceId: "codex", model: "gpt-5" });
    }),
  );

  it.effect("say why they cannot start", () =>
    Effect.gen(function* () {
      const elsewhere = yield* start([queued("d-1", "API")]);
      expect(yield* elsewhere.report).toEqual([
        "d-1",
        { status: "failed", errorMessage: "No project on this machine uses the issues of API." },
      ]);
      const off = yield* start([queued("d-1")], { asked: { defaultProvider: "off" } });
      expect(yield* off.report).toEqual([
        "d-1",
        { status: "failed", errorMessage: 'The machine cannot use the provider "off".' },
      ]);
      expect([...elsewhere.launched, ...off.launched]).toEqual([]);
    }),
  );

  it.effect("are left alone unless the operator opted in", () =>
    Effect.gen(function* () {
      for (const accept of ["", "false", "1"]) {
        const machine = yield* start([queued("d-1")], { accept });
        yield* Effect.yieldNow;
        expect(machine.requests, accept).toEqual([]);
      }
    }),
  );
});
