import { expect, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProjectWriteFileInput } from "@t3tools/contracts/project";
import type { ReviewDiffPreviewInput } from "@t3tools/contracts/review";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";

import {
  AVAILABLE_CONNECTION_STATE,
  PrimaryConnectionTarget,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import type * as RpcSession from "../rpc/session.ts";
import { createProjectEnvironmentAtoms, projectFileReplaceWarning } from "./projectCommands.ts";
import { createReviewEnvironmentAtoms } from "./review.ts";

const TARGET = new PrimaryConnectionTarget({
  environmentId: EnvironmentId.make("project-commands"),
  label: "Project commands",
  httpBaseUrl: "https://project-commands.example.test",
  wsBaseUrl: "wss://project-commands.example.test",
});

const makeRuntime = (session: unknown) =>
  Effect.gen(function* () {
    const rpcSession = session as RpcSession.RpcSession;
    const state: SupervisorConnectionState = {
      ...AVAILABLE_CONNECTION_STATE,
      desired: true,
      network: "online",
      phase: "connected",
      attempt: 1,
      generation: 1,
    };
    const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
      target: TARGET,
      state: yield* SubscriptionRef.make(state),
      session: yield* SubscriptionRef.make(Option.some(rpcSession)),
      prepared: yield* SubscriptionRef.make<Option.Option<PreparedConnection>>(Option.none()),
      connect: Effect.void,
      disconnect: Effect.void,
      retryNow: Effect.void,
    } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
    const run: EnvironmentRegistry.EnvironmentRegistry["Service"]["run"] = (
      _environmentId,
      effect,
    ) => Effect.provideService(effect, EnvironmentSupervisor.EnvironmentSupervisor, supervisor);
    const followStream: EnvironmentRegistry.EnvironmentRegistry["Service"]["followStream"] = (
      _environmentId,
      stream,
    ) => Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, supervisor);
    return Atom.runtime(
      Layer.mergeAll(
        Layer.succeed(
          EnvironmentRegistry.EnvironmentRegistry,
          EnvironmentRegistry.EnvironmentRegistry.of({
            run,
            followStream,
            stateChanges: () => SubscriptionRef.changes(supervisor.state),
          } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]),
        ),
        Layer.succeed(
          SecureRandom.SecureRandom,
          SecureRandom.make((size) => new Uint8Array(size)),
        ),
      ),
    );
  });

it.effect("saving a file refreshes uncommitted diffs of the repositories that contain it", () =>
  Effect.gen(function* () {
    const reads = new Map<string, number>();
    const runtime = yield* makeRuntime({
      client: {
        [WS_METHODS.reviewGetDiffPreview]: (input: ReviewDiffPreviewInput) =>
          Effect.sync(() => {
            const key = `${input.cwd}@${input.commitSha ?? "working-tree"}`;
            reads.set(key, (reads.get(key) ?? 0) + 1);
            return { cwd: input.cwd, generatedAt: DateTime.makeUnsafe(0), sources: [] };
          }),
        [WS_METHODS.projectsWriteFile]: (input: ProjectWriteFileInput) =>
          Effect.succeed({ relativePath: input.relativePath }),
      },
    });
    const projects = createProjectEnvironmentAtoms(runtime, { projectAtom: () => Atom.make(null) });
    const review = createReviewEnvironmentAtoms(runtime);
    const registry = AtomRegistry.make();
    yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
    const previews = [
      { cwd: "/workspace/nested" },
      { cwd: "/workspace/nested", commitSha: "abc123" },
      { cwd: "/elsewhere" },
    ].map((input) => review.diffPreview({ environmentId: TARGET.environmentId, input }));
    const settle = Effect.forEach(previews, (preview) =>
      // getResult resumes inside the query's listener and only unsubscribes once this yields.
      AtomRegistry.getResult(registry, preview, { suspendOnWaiting: true }).pipe(
        Effect.tap(() => Effect.yieldNow),
      ),
    );
    for (const preview of previews) registry.mount(preview);
    yield* settle;

    yield* projects.writeFile.run(registry, {
      environmentId: TARGET.environmentId,
      input: { cwd: "/workspace", relativePath: "nested/src/a.ts", contents: "saved" },
    });
    yield* settle;

    expect(Object.fromEntries(reads)).toEqual({
      "/workspace/nested@working-tree": 2,
      "/workspace/nested@abc123": 1,
      "/elsewhere@working-tree": 1,
    });
  }),
);

it.effect("a server that would ignore createOnly gets the write only without it", () =>
  Effect.gen(function* () {
    let disk = "my notes";
    const runtime = yield* makeRuntime({
      initialConfig: Effect.succeed({ environment: { capabilities: {} } }),
      client: {
        [WS_METHODS.projectsWriteFile]: (input: ProjectWriteFileInput) =>
          Effect.sync(() => {
            disk = input.contents;
            return { relativePath: input.relativePath };
          }),
      },
    });
    const projects = createProjectEnvironmentAtoms(runtime, { projectAtom: () => Atom.make(null) });
    const registry = AtomRegistry.make();
    yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
    const save = (createOnly: boolean) =>
      projects.writeFile.run(registry, {
        environmentId: TARGET.environmentId,
        input: { cwd: "/workspace", relativePath: "plan.md", contents: "plan", createOnly },
      });

    const refused = yield* Effect.flip(save(true));
    expect(disk).toBe("my notes");
    expect(projectFileReplaceWarning(refused)).not.toBeNull();

    yield* save(false);
    expect(disk).toBe("plan");
  }),
);
