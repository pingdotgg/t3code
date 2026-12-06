import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  startPairOnAnotherMachine,
  type DispatchPairMoveClient,
  type DispatchPairMoveFailure,
  type DispatchPairMoveStep,
} from "@t3tools/client-runtime/state/dispatch-pair";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import { ThreadHandoffError } from "@t3tools/contracts";
import type {
  DispatchPair,
  DispatchPairDeclineInput,
  DispatchPairPackInput,
  DispatchPairPackResult,
  DispatchPairReleaseInput,
  DispatchPairSlugInput,
  DispatchPairStartInput,
  DispatchPairUnpackInput,
  DispatchPairUnpackResult,
  EnvironmentId,
  ThreadId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import type { Atom, AtomRegistry } from "effect/reactivity";
import { useContext } from "react";

import { environmentProjects } from "~/state/projects";
import { threadHandoffEnvironment } from "~/state/threadHandoff";
import { environmentThreadShells } from "~/state/threads";
import { useAtomCommand } from "~/state/use-atom-command";
import { dispatchPairAtoms } from "./pairState";

interface Target<Input> {
  readonly environmentId: EnvironmentId;
  readonly input: Input;
}

/** Every RPC failure is tagged, which is all a move needs to tell a refusal from the unknown. */
export interface PairMoveError {
  readonly _tag: string;
}

/** The calls a move makes, each addressed to the machine it runs on. */
export interface PairMoveCommands {
  readonly pack: (
    target: Target<DispatchPairPackInput>,
  ) => Effect.Effect<DispatchPairPackResult, PairMoveError>;
  readonly handoff: (input: {
    readonly source: EnvironmentId;
    readonly threadId: ThreadId;
    readonly target: EnvironmentId;
  }) => Effect.Effect<
    { readonly targetThreadId: ThreadId; readonly targetDir: string },
    PairMoveError
  >;
  readonly unpack: (
    target: Target<DispatchPairUnpackInput>,
  ) => Effect.Effect<DispatchPairUnpackResult, PairMoveError>;
  readonly decline: (
    target: Target<DispatchPairDeclineInput>,
  ) => Effect.Effect<unknown, PairMoveError>;
  readonly start: (target: Target<DispatchPairStartInput>) => Effect.Effect<unknown, PairMoveError>;
  readonly authorize: (
    target: Target<DispatchPairSlugInput>,
  ) => Effect.Effect<unknown, PairMoveError>;
  readonly release: (
    target: Target<DispatchPairReleaseInput>,
  ) => Effect.Effect<unknown, PairMoveError>;
}

interface PairMoveRoute {
  readonly source: EnvironmentId;
  readonly target: EnvironmentId;
  readonly plannerThreadId: ThreadId;
}

/**
 * `targetThreadId` is set once the chat has left this machine, so the caller knows the card here
 * is gone and where the planner lives now.
 */
type PairMoveOutcome =
  | { readonly kind: "started"; readonly targetThreadId: ThreadId }
  | { readonly kind: "not-cleaned-up"; readonly targetThreadId: ThreadId }
  | {
      readonly kind: "not-started-there";
      readonly targetThreadId: ThreadId;
      readonly message: string;
    }
  | {
      readonly kind: "moved-without-pair";
      readonly targetThreadId: ThreadId;
      readonly message: string;
    }
  | { readonly kind: "nothing-changed"; readonly message: string }
  | { readonly kind: "pack-failed"; readonly message: string }
  | { readonly kind: "unknown"; readonly targetThreadId: ThreadId | null };

type PairActionOutcome =
  | { readonly kind: "done" }
  | { readonly kind: "failed"; readonly message: string }
  | { readonly kind: "unknown" }
  | { readonly kind: "interrupted" };

const REFUSAL_TAGS = new Set([
  "DispatchPairError",
  "ThreadHandoffError",
  "EnvironmentAuthorizationError",
]);

/**
 * A refusal the server answered with means nothing happened; anything else (a dropped connection,
 * a defect, a reply that belongs to another move) leaves the outcome unknown.
 */
function refusalMessage(error: unknown): string | null {
  if (typeof error !== "object" || error === null || !("_tag" in error)) return null;
  const message = "message" in error ? error.message : null;
  return typeof error._tag === "string" &&
    REFUSAL_TAGS.has(error._tag) &&
    typeof message === "string"
    ? message
    : null;
}

export async function runPairMove(
  pair: DispatchPair,
  route: PairMoveRoute,
  commands: PairMoveCommands,
): Promise<PairMoveOutcome> {
  const moved: { threadId: ThreadId | null } = { threadId: null };
  const step =
    (name: DispatchPairMoveStep) =>
    <A>(effect: Effect.Effect<A, PairMoveError>): Effect.Effect<A, DispatchPairMoveFailure> =>
      effect.pipe(Effect.mapError((error) => ({ step: name, error })));
  const client: DispatchPairMoveClient = {
    pack: (slug, dir) =>
      commands.pack({ environmentId: route.source, input: { slug, dir } }).pipe(
        Effect.map(({ packId, archiveBase64 }) => ({ packId, archiveBase64 })),
        step("pack"),
      ),
    handoff: () =>
      commands
        .handoff({
          source: route.source,
          threadId: route.plannerThreadId,
          target: route.target,
        })
        .pipe(
          Effect.tap((result) =>
            Effect.sync(() => {
              moved.threadId = result.targetThreadId;
            }),
          ),
          Effect.map(({ targetThreadId, targetDir }) => ({ targetThreadId, targetDir })),
          step("handoff"),
        ),
    unpack: (archiveBase64, dir) =>
      commands.unpack({ environmentId: route.target, input: { archiveBase64, dir } }).pipe(
        Effect.map(({ slug, packId }) => ({ slug, packId })),
        step("unpack"),
      ),
    decline: (slug) =>
      commands
        .decline({ environmentId: route.source, input: { slug } })
        .pipe(Effect.asVoid, step("decline")),
    start: (input) =>
      commands.start({ environmentId: route.target, input }).pipe(Effect.asVoid, step("start")),
    authorize: (slug) =>
      commands
        .authorize({ environmentId: route.target, input: { slug } })
        .pipe(Effect.asVoid, step("authorize")),
    release: (slug, packId, dir) =>
      commands
        .release({ environmentId: route.source, input: { slug, packId, dir } })
        .pipe(Effect.asVoid, step("release")),
  };

  const exit = await Effect.runPromiseExit(startPairOnAnotherMachine(pair, client));
  if (Exit.isSuccess(exit)) return { kind: "started", targetThreadId: exit.value.targetThreadId };
  const failure = Option.getOrNull(Cause.findErrorOption(exit.cause));
  const targetThreadId = moved.threadId;
  if (failure?.step === "release" && targetThreadId !== null) {
    return { kind: "not-cleaned-up", targetThreadId };
  }
  const message = failure === null ? null : refusalMessage(failure.error);
  if (failure === null || message === null) return { kind: "unknown", targetThreadId };
  if (failure.step === "pack") return { kind: "pack-failed", message };
  if ((failure.step === "start" || failure.step === "authorize") && targetThreadId !== null) {
    return { kind: "not-started-there", targetThreadId, message };
  }
  if (targetThreadId !== null) return { kind: "moved-without-pair", targetThreadId, message };
  return { kind: "nothing-changed", message };
}

/** Settles with what `decide` returns for the atom's value, ignoring values it returns null for. */
export function awaitAtom<A, B, E>(
  registry: AtomRegistry.AtomRegistry,
  atom: Atom.Atom<A>,
  decide: (value: A) => Exit.Exit<B, E> | null,
): Effect.Effect<B, E> {
  return Effect.callback<B, E>((resume) => {
    let settled = false;
    let unsubscribe: (() => void) | null = null;
    // Effect.callback runs its cleanup only on interruption, so a settled wait releases here.
    const subscription = registry.subscribe(
      atom,
      (value) => {
        if (settled) return;
        const exit = decide(value);
        if (exit === null) return;
        settled = true;
        unsubscribe?.();
        resume(exit);
      },
      { immediate: true },
    );
    unsubscribe = subscription;
    if (settled) subscription();
    return Effect.sync(subscription);
  });
}

const handoffFailed = (message: string) => new ThreadHandoffError({ reason: "failed", message });

const moveChat = Effect.fn("DispatchPair.moveChat")(function* (
  registry: AtomRegistry.AtomRegistry,
  input: Parameters<PairMoveCommands["handoff"]>[0],
) {
  const started = yield* threadHandoffEnvironment.start.run(registry, {
    environmentId: input.source,
    input: { threadId: input.threadId, environmentId: input.target },
  });
  const departed =
    started.state === "departed"
      ? started
      : started.state === "failed"
        ? yield* handoffFailed(started.lastError)
        : yield* awaitAtom(
            registry,
            environmentThreadShells.threadShellAtom(scopeThreadRef(input.source, input.threadId)),
            (shell) => {
              const handoff = shell?.handoff;
              if (handoff?.handoffId !== started.handoffId) return null;
              if (handoff.state === "departed") return Exit.succeed(handoff);
              if (handoff.state === "failed") return Exit.fail(handoffFailed(handoff.lastError));
              return null;
            },
          );
  if (started.state !== "departed") {
    // Mirrors the start command, which adopts only a move that departed before it replied.
    yield* threadHandoffEnvironment.adopt
      .run(registry, {
        environmentId: departed.environmentId,
        input: { threadId: departed.threadId },
      })
      .pipe(Effect.ignore);
  }
  const shell = yield* awaitAtom(
    registry,
    environmentThreadShells.threadShellAtom(
      scopeThreadRef(departed.environmentId, departed.threadId),
    ),
    (value) => (value === null ? null : Exit.succeed(value)),
  );
  const targetDir =
    shell.worktreePath ??
    (yield* awaitAtom(
      registry,
      environmentProjects.projectAtom(scopeProjectRef(departed.environmentId, shell.projectId)),
      (project) => (project === null ? null : Exit.succeed(project.workspaceRoot)),
    ));
  return { targetThreadId: departed.threadId, targetDir };
});

function pairMoveCommands(registry: AtomRegistry.AtomRegistry): PairMoveCommands {
  return {
    pack: (target) => dispatchPairAtoms.packInitiative.run(registry, target),
    handoff: (input) => moveChat(registry, input),
    unpack: (target) => dispatchPairAtoms.unpackInitiative.run(registry, target),
    decline: (target) => dispatchPairAtoms.decline.run(registry, target),
    start: (target) => dispatchPairAtoms.start.run(registry, target),
    authorize: (target) => dispatchPairAtoms.authorize.run(registry, target),
    release: (target) => dispatchPairAtoms.releaseInitiative.run(registry, target),
  };
}

function actionOutcome(result: AtomCommandResult<unknown, unknown>): PairActionOutcome {
  if (result._tag !== "Failure") return { kind: "done" };
  if (isAtomCommandInterrupted(result)) return { kind: "interrupted" };
  const message = refusalMessage(squashAtomCommandFailure(result));
  return message === null ? { kind: "unknown" } : { kind: "failed", message };
}

/** Starting a proposed pair here, putting it off, or moving its chat and starting it elsewhere. */
export function useStartPair(environmentId: EnvironmentId, pair: DispatchPair) {
  const registry = useContext(RegistryContext);
  const authorize = useAtomCommand(dispatchPairAtoms.authorize, { reportFailure: false });
  const setNotNow = useAtomCommand(dispatchPairAtoms.setNotNow, { reportFailure: false });
  const slug = pair.initiative;
  const canAuthorize =
    useAtomValue(dispatchPairAtoms.authorize.permissionAtom(environmentId)) === true;
  const canSetNotNow =
    useAtomValue(dispatchPairAtoms.setNotNow.permissionAtom(environmentId)) === true;
  const canPack =
    useAtomValue(dispatchPairAtoms.packInitiative.permissionAtom(environmentId)) === true;
  const canDecline = useAtomValue(dispatchPairAtoms.decline.permissionAtom(environmentId)) === true;
  const canRelease =
    useAtomValue(dispatchPairAtoms.releaseInitiative.permissionAtom(environmentId)) === true;
  return {
    can: {
      start: canAuthorize,
      putOff: canSetNotNow,
      move: canPack && canDecline && canRelease,
    },
    authorize: async () => actionOutcome(await authorize({ environmentId, input: { slug } })),
    setNotNow: async (notNow: boolean) =>
      actionOutcome(
        await setNotNow({
          environmentId,
          input: { slug, generation: pair.generation, notNow },
        }),
      ),
    moveAndStart: (target: EnvironmentId, plannerThreadId: ThreadId) =>
      runPairMove(
        pair,
        { source: environmentId, target, plannerThreadId },
        pairMoveCommands(registry),
      ),
  };
}
