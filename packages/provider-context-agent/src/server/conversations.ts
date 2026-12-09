/**
 * The app's open conversations T3's project import can bring in. Left out: ones the app imported
 * from Claude Code or Codex (T3 imports those transcripts itself), untitled ones (nothing said
 * yet), and those of a project whose folder is gone. T3 changes none of them.
 * @module provider-context-agent/server/conversations
 */
import type { RuntimeMode } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

import type { ContextAgentPermissionMode } from "./acpSupport.ts";
import { normalizeAppUrl } from "./status.ts";
import { type EngineFailures, readEngineAnswer, sendToEngine } from "./settings/engineHttp.ts";

export class ContextAgentConversationsError extends Schema.TaggedError<ContextAgentConversationsError>()(
  "ContextAgentConversationsError",
  {
    reason: Schema.Literals(["unreachable", "refused"]),
    message: Schema.String,
  },
) {}

const failures: EngineFailures<ContextAgentConversationsError> = {
  unreachable: () =>
    new ContextAgentConversationsError({
      reason: "unreachable",
      message: "The context-agent app did not answer.",
    }),
  refused: (message) => new ContextAgentConversationsError({ reason: "refused", message }),
};

const PermissionMode = Schema.Literals(["supervised", "ask", "auto", "full"]);

/** `GET /api/projects`: the app's projects, each saying whether its folder is gone. */
const EngineProjects = Schema.Array(
  Schema.Struct({
    id: Schema.String,
    root: Schema.String,
    folderMissing: Schema.Boolean,
    permissionMode: PermissionMode,
  }),
);

/** `GET /api/sessions?project=`: the project's open conversations, newest first. */
const EngineSessions = Schema.Array(
  Schema.Struct({
    id: Schema.String,
    /** The saved title, or the first message's; null while nothing was said. */
    title: Schema.NullOr(Schema.String),
    createdAt: Schema.String,
    /** `claude-code` or `codex` for a conversation the app imported from a transcript. */
    importedFrom: Schema.NullOr(Schema.String),
    worktreePath: Schema.NullOr(Schema.String),
    branch: Schema.NullOr(Schema.String),
    /** Null while the conversation follows its project's mode. */
    permissionMode: Schema.NullOr(PermissionMode),
  }),
);

/** T3's runtime mode for each of the engine's permission modes (`acpSupport.ts` maps back). */
const RUNTIME_MODE_FOR_CONTEXT_AGENT_MODE = {
  supervised: "approval-required",
  ask: "auto-accept-edits",
  auto: "auto",
  full: "full-access",
} as const satisfies Record<ContextAgentPermissionMode, RuntimeMode>;

/** One conversation T3 can import. */
export interface ContextAgentConversation {
  readonly sessionId: string;
  readonly title: string;
  /** The folder it runs in: its worktree, or else its project's root. */
  readonly folder: string;
  /** The worktree of its project's repository it runs in, if not the project's own folder. */
  readonly worktree: { readonly path: string; readonly branch: string | null } | null;
  readonly createdAt: string;
  /** The runtime mode for the permission mode it runs in, so importing it changes no mode. */
  readonly runtimeMode: RuntimeMode;
}

const getFromApp = <S extends Schema.Top & { readonly DecodingServices: never }>(
  httpClient: HttpClient.HttpClient,
  appUrl: string,
  path: string,
  schema: S,
): Effect.Effect<S["Type"], ContextAgentConversationsError> =>
  sendToEngine(
    httpClient,
    HttpClientRequest.get(`${normalizeAppUrl(appUrl)}${path}`),
    failures,
  ).pipe(Effect.flatMap(readEngineAnswer(schema, failures)));

/** The importable conversations of every project the app holds. */
export const listContextAgentConversations = Effect.fn("listContextAgentConversations")(function* (
  httpClient: HttpClient.HttpClient,
  appUrl: string,
) {
  const projects = yield* getFromApp(httpClient, appUrl, "/api/projects", EngineProjects);
  const listed = yield* Effect.forEach(
    projects.filter((project) => !project.folderMissing),
    (project) =>
      getFromApp(
        httpClient,
        appUrl,
        `/api/sessions?project=${encodeURIComponent(project.id)}`,
        EngineSessions,
      ).pipe(
        Effect.map((sessions) =>
          sessions.flatMap((session): ReadonlyArray<ContextAgentConversation> => {
            const title = session.title?.trim() ?? "";
            if (session.importedFrom !== null || title === "") return [];
            return [
              {
                sessionId: session.id,
                title,
                folder: session.worktreePath ?? project.root,
                worktree:
                  session.worktreePath === null
                    ? null
                    : { path: session.worktreePath, branch: session.branch },
                createdAt: session.createdAt,
                runtimeMode:
                  RUNTIME_MODE_FOR_CONTEXT_AGENT_MODE[
                    session.permissionMode ?? project.permissionMode
                  ],
              },
            ];
          }),
        ),
      ),
    { concurrency: 4 },
  );
  return listed.flat();
});
