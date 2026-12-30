import {
  AuthOrchestrationOperateScope,
  sessionGrantsScope,
  type AuthSessionState,
} from "@t3tools/contracts/auth";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ScopedProjectRef } from "@t3tools/contracts/environment";
import { readPrompt, type LinkedPrompt, type PromptLinkResult } from "@t3tools/shared/promptLinks";
import {
  promptLinkErrorMessage,
  type PromptLinkFormatOptions,
} from "@t3tools/shared/promptLinksCopy";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { mSource, msg, type M } from "gt-i18n";

import type { SupervisorConnectionState } from "./connection/model.ts";
import type { EnvironmentCatalogState } from "./state/connections.ts";
import type { EnvironmentShellState } from "./state/environmentShells.ts";

type ProjectDraftLink = { readonly target: ScopedProjectRef; readonly prompt: LinkedPrompt | null };

export function parseProjectDraftLink(
  search: string,
  resolve: M = mSource,
  options?: PromptLinkFormatOptions,
): PromptLinkResult<ProjectDraftLink> {
  const params = new URLSearchParams(search);
  const environments = params.getAll("environmentId");
  const projects = params.getAll("projectId");
  const environmentId = environments[0];
  const projectId = projects[0];
  if (
    environments.length !== 1 ||
    projects.length !== 1 ||
    !environmentId ||
    environmentId !== environmentId.trim() ||
    !projectId ||
    projectId !== projectId.trim() ||
    params.getAll("prompt").length > 1
  ) {
    return {
      ok: false,
      error: resolve(
        msg("Check the link. It must specify one machine, one project and at most one prompt."),
      ),
    };
  }
  const prompt = readPrompt(params);
  if (!prompt.ok)
    return { ok: false, error: promptLinkErrorMessage(prompt.error, resolve, options) };
  if (prompt.value === null && params.has("prompt")) {
    return { ok: false, error: promptLinkErrorMessage("missing-prompt", resolve, options) };
  }
  return {
    ok: true,
    value: {
      target: {
        environmentId: EnvironmentId.make(environmentId),
        projectId: ProjectId.make(projectId),
      },
      prompt: prompt.value,
    },
  };
}

interface DraftLinkSources {
  readonly environmentCatalog: {
    readonly catalogValueAtom: Atom.Atom<EnvironmentCatalogState>;
    readonly stateAtom: (
      id: EnvironmentId,
    ) => Atom.Atom<AsyncResult.AsyncResult<SupervisorConnectionState, unknown>>;
  };
  readonly environmentShell: {
    readonly stateValueAtom: (id: EnvironmentId) => Atom.Atom<EnvironmentShellState>;
  };
  readonly environmentSession: {
    readonly sessionStateValueAtom: (id: EnvironmentId) => Atom.Atom<AuthSessionState | null>;
  };
  readonly expectsPrimary?: boolean;
}

// A different machine may already be live, and even the right machine's cache may be stale.
function draftProjectAtom(
  { environmentId, projectId }: ScopedProjectRef,
  sources: DraftLinkSources,
) {
  return Atom.make((get) => {
    const catalog = get(sources.environmentCatalog.catalogValueAtom);
    if (!catalog.isReady) return "pending";
    const entry = catalog.entries.get(environmentId);
    if (
      !entry &&
      sources.expectsPrimary &&
      !Array.from(catalog.entries.values()).some(
        (candidate) => candidate.target._tag === "PrimaryConnectionTarget",
      )
    )
      return "pending";
    if (!entry?.enabled || entry.unsupportedReason !== undefined) return "unavailable";
    const connection = get(sources.environmentCatalog.stateAtom(environmentId));
    if (AsyncResult.isFailure(connection)) return "unavailable";
    if (!AsyncResult.isSuccess(connection)) return "pending";
    const { phase, attempt } = connection.value;
    if (phase === "offline" || phase === "blocked" || (phase === "backoff" && attempt > 2))
      return "unavailable";
    if (phase !== "connected") return "pending";
    const shell = get(sources.environmentShell.stateValueAtom(environmentId));
    if (Option.isSome(shell.error) || shell.status !== "live" || Option.isNone(shell.snapshot))
      return "pending";
    const project = shell.snapshot.value.projects.find((candidate) => candidate.id === projectId);
    if (!project || project.archivedAt != null) return "unavailable";
    const session = get(sources.environmentSession.sessionStateValueAtom(environmentId));
    if (session === null) return "pending";
    if (!sessionGrantsScope(session, AuthOrchestrationOperateScope)) return "unavailable";
    return project;
  });
}

interface DraftLinkRequest extends DraftLinkSources {
  readonly search: string;
  readonly registry: AtomRegistry.AtomRegistry;
  readonly resolve: M;
  readonly locale?: string | undefined;
  readonly waitForDrafts?: () => Promise<void>;
}

export const resolveProjectDraftLink = Effect.fn("ProjectDraftLink.resolve")(function* (
  input: DraftLinkRequest,
) {
  const parsed = parseProjectDraftLink(input.search, input.resolve, { locale: input.locale });
  if (!parsed.ok) return parsed;
  if (input.waitForDrafts) {
    const loaded = yield* Effect.tryPromise({
      try: input.waitForDrafts,
      catch: () => input.resolve(msg("Drafts could not be loaded, so the prompt was not added.")),
    }).pipe(Effect.result);
    if (loaded._tag === "Failure") return { ok: false, error: loaded.failure } as const;
  }
  const project = draftProjectAtom(parsed.value.target, input);
  const settled = yield* AtomRegistry.toStream(input.registry, project).pipe(
    Stream.filter((value) => value !== "pending"),
    Stream.runHead,
    Effect.timeoutOption("30 seconds"),
    Effect.map(Option.flatten),
  );
  // The target may have disconnected between the snapshot and the navigation callback.
  const current = input.registry.get(project);
  if (Option.isNone(settled) || settled.value === "unavailable" || typeof current === "string") {
    return {
      ok: false,
      error: input.resolve(
        msg(
          "The selected project is unavailable. Check the machine and project, reconnect and open the link again.",
        ),
      ),
    } as const;
  }
  return { ok: true, value: { link: parsed.value, title: current.title } } as const;
});

/** The mobile navigation handlers own cancellation until their route is replaced. */
export function openProjectDraftLink(
  input: DraftLinkRequest & {
    readonly open: (link: ProjectDraftLink, title: string) => void;
    readonly fail: (message: string) => void;
  },
): () => void {
  return Effect.runCallback(
    Effect.map(resolveProjectDraftLink(input), (result) => {
      if (!result.ok) return input.fail(result.error);
      input.open(result.value.link, result.value.title);
    }),
  );
}
