import type { FakeHost } from "@t3tools/client-runtime/testkit/FakeHost";
import {
  answer,
  type WsChunk,
  type WsError,
  type WsPayload,
  type WsSuccess,
  type WsTag,
} from "@t3tools/client-runtime/testkit/Wire";
import type * as Effect from "effect/Effect";

import * as Attachments from "./server/Attachments.ts";
import * as Commands from "./server/Commands.ts";
import * as Connections from "./server/Connections.ts";
import type { ServerContext } from "./server/Context.ts";
import * as Issues from "./server/Issues.ts";
import * as PullRequests from "./server/PullRequests.ts";
import * as ScheduledTasks from "./server/ScheduledTasks.ts";
import * as Secrets from "./server/Secrets.ts";
import * as Settings from "./server/Settings.ts";
import * as Shell from "./server/Shell.ts";
import * as SourceControl from "./server/SourceControl.ts";
import * as Threads from "./server/Threads.ts";
import * as Usage from "./server/Usage.ts";
import * as Voice from "./server/Voice.ts";
import * as Workspace from "./server/Workspace.ts";

export * from "./fixtures/Issues.ts";
export * from "./fixtures/PullRequests.ts";
export * from "./fixtures/ScheduledTasks.ts";
export * from "./fixtures/ServerData.ts";
export * from "./fixtures/Usage.ts";
export { refusal } from "./server/Commands.ts";
export { GIT_AND_GITHUB } from "./server/SourceControl.ts";
export { FakeUnavailable } from "./server/Voice.ts";

type UnaryTag = { [T in WsTag]: [WsChunk<T>] extends [never] ? T : never }[WsTag];

/**
 * Replies that replace the server's own, by RPC, typed by the contracts. A reply that fails
 * answers with that error, as the server's declared failure. This is the one way to change how a
 * server answers: everything else about it is data in its area's options.
 */
export type FakeAnswers = {
  readonly [T in UnaryTag]?: (
    payload: WsPayload<T>,
  ) => WsSuccess<T> | Effect.Effect<WsSuccess<T>, WsError<T>>;
};

/** One environment's server: what it holds, area by area. Every area has defaults. */
export interface FakeServerOptions {
  /** Prefixes the ids this server mints, so pages a story reopens never see an id twice. */
  readonly idPrefix?: string;
  readonly shell?: Shell.ShellOptions;
  readonly threads?: Threads.ThreadsOptions;
  readonly commands?: Commands.CommandsOptions;
  readonly workspace?: Workspace.WorkspaceOptions;
  readonly attachments?: Attachments.AttachmentsOptions;
  readonly voice?: Voice.VoiceOptions;
  readonly settings?: Settings.SettingsOptions;
  readonly sourceControl?: SourceControl.SourceControlOptions;
  readonly pullRequests?: PullRequests.PullRequestsOptions;
  readonly issues?: Issues.IssuesOptions;
  readonly usage?: Usage.UsageOptions;
  readonly scheduledTasks?: ScheduledTasks.ScheduledTasksOptions;
  readonly connections?: Connections.ConnectionsOptions;
  readonly answers?: FakeAnswers;
}

const answerAll = (host: FakeHost, answers: FakeAnswers) => {
  for (const tag of Object.keys(answers) as Array<UnaryTag>) {
    // Each entry's reply is typed by its own key; the loop only forgets which key that was.
    answer(host, tag, answers[tag] as Parameters<typeof answer<typeof tag>>[2]);
  }
};

const closed = (what: string) => () => {
  throw new Error(
    `FakeServer already serves ${what}: change a reply with its \`answers\` option, or what the server holds with its area's options.`,
  );
};

/**
 * One environment's server at the wire, built area by area (`testkit/server/<Area>.ts`) over
 * client-runtime's `FakeHost`. Each area answers from its options and records what it was sent.
 */
export const makeFakeServer = (host: FakeHost, options: FakeServerOptions = {}) => {
  const misses: Array<string> = [];
  const ctx: ServerContext = {
    host,
    idPrefix: options.idPrefix ?? "a",
    miss: (what) => misses.push(`${host.environmentId}: ${what}`),
  };
  const shell = Shell.install(ctx, options.shell);
  const threads = Threads.install(ctx, shell, options.threads);
  const server = {
    host,
    /**
     * Defaults that refused for data the story never gave them. A story that means one asserts
     * it, draining the list (`misses.splice(0)`); any left over fail the story.
     */
    misses,
    shell,
    threads,
    commands: Commands.install(ctx, { shell, threads }, options.commands),
    secrets: Secrets.install(ctx, threads),
    workspace: Workspace.install(ctx, options.workspace),
    attachments: Attachments.install(ctx, options.attachments),
    voice: Voice.install(ctx, options.voice),
    settings: Settings.install(ctx, options.settings),
    sourceControl: SourceControl.install(ctx, options.sourceControl),
    pullRequests: PullRequests.install(ctx, options.pullRequests),
    issues: Issues.install(ctx, options.issues),
    usage: Usage.install(ctx, options.usage),
    scheduledTasks: ScheduledTasks.install(ctx, options.scheduledTasks),
    connections: Connections.install(ctx, options.connections),
  };
  answerAll(host, options.answers ?? {});
  host.setRpcHandler = closed("this RPC");
  host.setHttpHandler = closed("HTTP");
  host.setHttpPatternHandler = closed("HTTP");
  return server;
};

export type FakeServer = ReturnType<typeof makeFakeServer>;
