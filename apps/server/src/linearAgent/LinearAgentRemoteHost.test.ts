import { assert, it } from "@effect/vitest";
import type { OrchestratorMcpFailure } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import * as PeerThreadRelay from "../peer/PeerThreadRelay.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as PublicAccess from "../publicAccess/PublicAccess.ts";
import * as LinearAgentRemoteHost from "./LinearAgentRemoteHost.ts";
import { LinearAgentStore } from "./LinearAgentStore.ts";

const { replyLost, sessionNotStarted } = PeerMcpClient.transportFailure;

/**
 * Launches one chat on a machine whose `t3_thread_launch` answers with `replies` in turn. The
 * machine already has a project of the repository, listed with its key in another case.
 */
const launch = (replies: Array<OrchestratorMcpFailure | "ok">, resumed = false) => {
  const calls: Array<{ readonly tool: string; readonly input: Record<string, unknown> }> = [];
  const peers = PeerMcpClient.PeerMcpClient.of({
    call: (input) =>
      Effect.suspend(() => {
        calls.push({ tool: input.tool, input: { ...input.arguments, limits: input.limits } });
        if (input.tool === "t3_project_list") {
          return Effect.succeed({
            projects: [
              {
                id: "project-there",
                deletedAt: null,
                archivedAt: null,
                repositoryIdentity: { canonicalKey: "GitHub.com/Acme/J4Code" },
              },
            ],
            nextCursor: null,
          } as never);
        }
        const reply = replies.shift();
        return reply === undefined || reply === "ok"
          ? Effect.succeed({ threadId: "thread-there" } as never)
          : Effect.fail(reply);
      }),
  });
  // Launching touches only the peer's tools; the other services are never called.
  const untouched = <S>() => ({}) as S;
  const layer = LinearAgentRemoteHost.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(PeerMcpClient.PeerMcpClient, peers),
        Layer.succeed(LinearAgentStore, {
          getConfig: () => Effect.succeed(null),
        } as unknown as LinearAgentStore["Service"]),
        Layer.succeed(PeerLinks.PeerLinks, untouched<PeerLinks.PeerLinks["Service"]>()),
        Layer.succeed(
          PeerThreadRelay.PeerThreadRelay,
          untouched<PeerThreadRelay.PeerThreadRelay["Service"]>(),
        ),
        Layer.succeed(PublicAccess.PublicAccess, {
          resolveUrl: Effect.succeedNone,
        } as unknown as PublicAccess.PublicAccess["Service"]),
        Layer.succeed(
          ServerEnvironment.ServerEnvironmentIdentity,
          untouched<ServerEnvironment.ServerEnvironmentIdentity["Service"]>(),
        ),
        Layer.succeed(
          RepositoryIdentityResolver.RepositoryIdentityResolver,
          untouched<RepositoryIdentityResolver.RepositoryIdentityResolver["Service"]>(),
        ),
      ),
    ),
  );

  return LinearAgentRemoteHost.LinearAgentRemoteHost.pipe(
    Effect.flatMap((remote) =>
      remote.launchChat({
        machine: { environmentId: "env-w", label: "Workshop Mac" },
        request: {
          sessionId: "s1",
          projectId: "project-here",
          issue: {
            identifier: "ENG-1",
            url: "https://linear.app/acme/issue/ENG-1",
            title: "Fix it",
            branchName: "eng-1-fix-it",
            teamKey: "ENG",
          },
          prompt: "framed prompt",
          runtimeMode: null,
        },
        project: {
          id: "project-here",
          name: "j4code",
          folder: "/x/j4code",
          repository: "acme/j4code",
          hostname: "github.com",
        },
        repository: {
          key: "github.com/acme/j4code",
          remoteUrl: "https://github.com/acme/j4code.git",
          name: "j4code",
        },
        runtimeMode: "approval-required",
        resumed,
      }),
    ),
    Effect.result,
    Effect.map((result) => ({
      result,
      launches: calls.filter((entry) => entry.tool === "t3_thread_launch").map((e) => e.input),
      tools: calls.map((entry) => entry.tool),
    })),
    Effect.provide(layer),
  );
};

it.effect("launches in the machine's own project of the repository, in the clamped mode", () =>
  Effect.gen(function* () {
    const { result, launches, tools } = yield* launch(["ok"]);
    assert.strictEqual(result._tag, "Success");
    assert.notInclude(tools, "t3_project_clone");
    assert.deepInclude(launches[0], {
      projectId: "project-there",
      title: "ENG-1: Fix it",
      message: "framed prompt",
      runtimeMode: "approval-required",
      workspaceStrategy: { type: "worktree", baseRef: "HEAD", branch: "eng-1-fix-it" },
      clientRequestId: "linear-agent:launch:s1",
      limits: { runtimeMode: "approval-required", interactionMode: "default" },
    });
    assert.notProperty(launches[0], "modelSelection");
    assert.notProperty(launches[0], "issue");
  }),
);

it.effect("asks once more with the same request id when the answer was lost", () =>
  Effect.gen(function* () {
    const { result, launches } = yield* launch([replyLost, "ok"]);
    assert.strictEqual(result._tag, "Success");
    assert.deepStrictEqual(
      launches.map((input) => input["clientRequestId"]),
      ["linear-agent:launch:s1", "linear-agent:launch:s1"],
    );
  }),
);

it.effect("never calls a retry after a lost answer nothing-ran, so it does not run twice", () =>
  Effect.gen(function* () {
    const { result, launches } = yield* launch([replyLost, sessionNotStarted]);
    assert.strictEqual(launches.length, 2);
    assert.strictEqual(result._tag === "Failure" && result.failure.outcome, "unknown");
  }),
);

it.effect("lets a launch that never reached the machine run elsewhere", () =>
  Effect.gen(function* () {
    const { result, launches } = yield* launch([sessionNotStarted]);
    assert.strictEqual(launches.length, 1);
    assert.strictEqual(result._tag === "Failure" && result.failure.outcome, "nothing-ran");
    // Unless an earlier launch of the session may have reached it.
    const resumed = yield* launch([sessionNotStarted, sessionNotStarted], true);
    assert.strictEqual(
      resumed.result._tag === "Failure" && resumed.result.failure.outcome,
      "unknown",
    );
  }),
);
