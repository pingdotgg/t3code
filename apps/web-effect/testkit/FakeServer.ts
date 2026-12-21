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

import * as Access from "./server/Access.ts";
import * as AcpRegistry from "./server/AcpRegistry.ts";
import * as Attachments from "./server/Attachments.ts";
import * as Commands from "./server/Commands.ts";
import * as Connections from "./server/Connections.ts";
import * as Feedback from "./server/Feedback.ts";
import * as Guests from "./server/Guests.ts";
import type { RoutedRequest, RouteReply, ServerContext } from "./server/Context.ts";
import * as Devices from "./server/Devices.ts";
import * as Diagnostics from "./server/Diagnostics.ts";
import * as Issues from "./server/Issues.ts";
import * as ProviderAuth from "./server/ProviderAuth.ts";
import * as ProviderInstall from "./server/ProviderInstall.ts";
import * as Projects from "./server/Projects.ts";
import * as Workflows from "./server/Workflows.ts";
import * as Previews from "./server/Previews.ts";
import * as PullRequests from "./server/PullRequests.ts";
import * as Review from "./server/Review.ts";
import * as ScheduledTasks from "./server/ScheduledTasks.ts";
import * as ServerUpdates from "./server/ServerUpdates.ts";
import * as Secrets from "./server/Secrets.ts";
import * as Settings from "./server/Settings.ts";
import * as Shell from "./server/Shell.ts";
import * as SourceControl from "./server/SourceControl.ts";
import * as Tools from "./server/Tools.ts";
import * as Usage from "./server/Usage.ts";
import * as Threads from "./server/Threads.ts";
import * as Voice from "./server/Voice.ts";
import * as Workspace from "./server/Workspace.ts";

export * from "./fixtures/PullRequests.ts";
export * from "./fixtures/ServerData.ts";
export { refusal } from "./server/Commands.ts";
export { FakeUnavailable } from "./server/Voice.ts";

/**
 * Replies that replace the server's own, by RPC, typed by the contracts; a stream's can only fail it
 * as it opens. The replaced area no longer records that RPC or changes its state, so prefer an
 * area's options when they say what the story needs.
 */
export type FakeAnswers = {
  readonly [T in WsTag]?: [WsChunk<T>] extends [never]
    ? (payload: WsPayload<T>) => WsSuccess<T> | Effect.Effect<WsSuccess<T>, WsError<T>>
    : (payload: WsPayload<T>) => Effect.Effect<never, WsError<T>>;
};

/**
 * Replies that replace the server's own, by HTTP route template (`:name` matches one segment), such
 * as a 500 from `/api/voice/models`. The area's record of requests still grows; its reply does not
 * run.
 */
export type FakeHttpAnswers = Readonly<Record<string, RouteReply>>;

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
  readonly review?: Review.ReviewOptions;
  readonly pullRequests?: PullRequests.PullRequestsOptions;
  readonly issues?: Issues.IssuesOptions;
  readonly workflows?: Workflows.WorkflowsOptions;
  readonly projects?: Projects.ProjectsOptions;
  readonly access?: Access.AccessOptions;
  readonly tools?: Tools.ToolsOptions;
  readonly devices?: Devices.DevicesOptions;
  readonly acpRegistry?: AcpRegistry.AcpRegistryOptions;
  readonly providerAuth?: ProviderAuth.ProviderAuthOptions;
  readonly providerInstall?: ProviderInstall.ProviderInstallOptions;
  readonly diagnostics?: Diagnostics.DiagnosticsOptions;
  readonly connections?: Connections.ConnectionsOptions;
  readonly previews?: Previews.PreviewsOptions;
  readonly usage?: Usage.UsageOptions;
  readonly scheduledTasks?: ScheduledTasks.ScheduledTasksOptions;
  readonly serverUpdates?: ServerUpdates.ServerUpdatesOptions;
  readonly answers?: FakeAnswers;
  readonly httpAnswers?: FakeHttpAnswers;
}

const answerAll = (host: FakeHost, answers: FakeAnswers) => {
  for (const tag of Object.keys(answers) as Array<WsTag>) {
    const reply = answers[tag];
    if (reply === undefined) continue;
    // Each entry's reply is typed by its own key; the loop only forgets which key that was.
    answer(host, tag, reply as Parameters<typeof answer<typeof tag>>[2]);
  }
};

const closed = (what: string) => () => {
  throw new Error(
    `FakeServer already serves ${what}: change a reply with its \`answers\` or \`httpAnswers\` option, or what the server holds with its area's options.`,
  );
};

interface Route {
  readonly template: string;
  readonly segments: ReadonlyArray<string>;
  readonly reply: RouteReply;
  readonly received: Array<RoutedRequest>;
}

const paramsOf = (route: Route, pathname: string) => {
  const parts = pathname.split("/");
  if (parts.length !== route.segments.length) return undefined;
  const params: Record<string, string> = {};
  for (const [index, segment] of route.segments.entries()) {
    const part = parts[index] ?? "";
    if (segment.startsWith(":")) params[segment.slice(1)] = decodeURIComponent(part);
    else if (segment !== part) return undefined;
  }
  return params;
};

/**
 * The server's HTTP routes, each served by the area that registered it unless a story's
 * `httpAnswers` replaces its reply. A path no route serves stays unhandled, which fails the story.
 */
const makeRouter = (host: FakeHost, httpAnswers: FakeHttpAnswers) => {
  const routes: Array<Route> = [];
  const add = (template: string, reply: RouteReply) => {
    const received: Array<RoutedRequest> = [];
    routes.push({ template, segments: template.split("/"), reply, received });
    return received;
  };
  const shape = (segments: ReadonlyArray<string>) =>
    segments.map((segment) => (segment.startsWith(":") ? ":" : segment)).join("/");
  const find = (pathname: string) => {
    for (const route of routes) {
      const params = paramsOf(route, pathname);
      if (params !== undefined) return { route, params };
    }
    return undefined;
  };
  host.setHttpPatternHandler(
    "fake-server",
    (pathname) => find(pathname) !== undefined,
    ({ url, method, headers, body, bytes }) => {
      const { route, params } = find(url.pathname)!;
      const request = { method, url, headers, body, bytes, params };
      route.received.push(request);
      return (httpAnswers[route.template] ?? route.reply)(request);
    },
  );
  return {
    add,
    /** Routes a story answers that no area serves. */
    addAnswered: () => {
      const answered: Array<Route> = [];
      for (const template of Object.keys(httpAnswers)) {
        const reply = httpAnswers[template];
        if (reply === undefined || routes.some((route) => route.template === template)) continue;
        const segments = template.split("/");
        const twin = routes.find((route) => shape(route.segments) === shape(segments));
        if (twin !== undefined) {
          throw new Error(
            `httpAnswers "${template}" names the route "${twin.template}" with other parameter names; use that template.`,
          );
        }
        answered.push({ template, segments, reply, received: [] });
      }
      // A literal path a story answers wins over the area's parameterized route it falls under.
      routes.unshift(...answered);
    },
  };
};

/**
 * One environment's server at the wire, built area by area (`testkit/server/<Area>.ts`) over
 * client-runtime's `FakeHost`. Each area answers from its options and records what it was sent;
 * an area grows when a story needs more of it.
 */
export const makeFakeServer = (host: FakeHost, options: FakeServerOptions = {}) => {
  const misses: Array<string> = [];
  const router = makeRouter(host, options.httpAnswers ?? {});
  const ctx: ServerContext = {
    host,
    idPrefix: options.idPrefix ?? "a",
    miss: (what) => misses.push(`${host.environmentId}: ${what}`),
    route: router.add,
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
    feedback: Feedback.install(ctx, threads),
    workspace: Workspace.install(ctx, options.workspace),
    attachments: Attachments.install(ctx, options.attachments),
    voice: Voice.install(ctx, options.voice),
    settings: Settings.install(ctx, options.settings),
    sourceControl: SourceControl.install(ctx, options.sourceControl),
    review: Review.install(ctx, options.review),
    pullRequests: PullRequests.install(ctx, shell, options.pullRequests),
    issues: Issues.install(ctx, shell, options.issues),
    workflows: Workflows.install(ctx, options.workflows),
    diagnostics: Diagnostics.install(ctx, options.diagnostics),
    projects: Projects.install(ctx, shell, options.projects),
    access: Access.install(ctx, options.access),
    tools: Tools.install(ctx, options.tools),
    devices: Devices.install(ctx, options.devices),
    acpRegistry: AcpRegistry.install(ctx, options.acpRegistry),
    providerAuth: ProviderAuth.install(ctx, options.providerAuth),
    providerInstall: ProviderInstall.install(ctx, options.providerInstall),
    connections: Connections.install(ctx, options.connections),
    previews: Previews.install(ctx, options.previews),
    usage: Usage.install(ctx, options.usage),
    scheduledTasks: ScheduledTasks.install(ctx, options.scheduledTasks),
    serverUpdates: ServerUpdates.install(ctx, options.serverUpdates),
    guests: Guests.install(ctx, shell, threads),
  };
  router.addAnswered();
  answerAll(host, options.answers ?? {});
  host.setRpcHandler = closed("this RPC");
  host.setHttpHandler = closed("HTTP");
  host.setHttpPatternHandler = closed("HTTP");
  return server;
};

export type FakeServer = ReturnType<typeof makeFakeServer>;
