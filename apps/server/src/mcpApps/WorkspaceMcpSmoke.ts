/**
 * Whether an Executor endpoint, with a token, serves MCP Apps the way the workspace MCP routes
 * consume them. Every request is read-only, so it is safe against a production workspace.
 */
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import * as WorkspaceMcpClient from "./WorkspaceMcpClient.ts";
import { parseWorkspaceMcpResources, readWorkspaceMcpAppHtml } from "./workspaceMcpAppsHttp.ts";

export const WorkspaceMcpSmokePhase = Schema.Literals([
  "configuration",
  "connect",
  "authorize",
  "discover",
  "render",
  "tools",
]);
export type WorkspaceMcpSmokePhase = typeof WorkspaceMcpSmokePhase.Type;

export class WorkspaceMcpSmokeFailed extends Schema.TaggedError<WorkspaceMcpSmokeFailed>()(
  "WorkspaceMcpSmokeFailed",
  { phase: WorkspaceMcpSmokePhase, message: Schema.String },
) {}

export interface WorkspaceMcpSmokeReport {
  readonly host: string;
  readonly apps: ReadonlyArray<{
    readonly slug: string;
    readonly name: string;
    readonly version?: string;
    /** Size of the document T3 puts in the frame. */
    readonly htmlBytes: number;
  }>;
  /** How many tools the endpoint lists; one of them is `call`. */
  readonly tools: number;
}

export interface WorkspaceMcpSmokeInput {
  readonly url: string;
  readonly token: Redacted.Redacted<string>;
  /** App slugs that must be present. */
  readonly expect?: ReadonlyArray<string>;
  /** The command that runs this check again. Default: `t3 workspace-mcp check --url <url>`. */
  readonly rerun?: string;
}

const DEADLINE = Duration.seconds(30);
// mcpCallWorkspaceTool runs every app tool through this one Executor tool.
const CALL_TOOL = "call";
const utf8Encoder = new TextEncoder();

/** What a failure in each phase means, and its fix, when the phase has no more specific one. */
const PHASE_GUIDANCE: Record<
  Exclude<WorkspaceMcpSmokePhase, "configuration">,
  { readonly means: string; readonly fix: string }
> = {
  connect: {
    means: "T3 cannot load any workspace app from this endpoint.",
    fix: "check that the URL names the Executor MCP endpoint and that this machine can reach it.",
  },
  authorize: {
    means: "The token is wrong, expired, or not allowed on this workspace.",
    fix: "create an API token in Executor for the account that should see the apps, and set T3CODE_WORKSPACE_MCP_TOKEN or the workspaceMcp.token setting.",
  },
  discover: {
    means: "T3 cannot list the workspace apps.",
    fix: "check the Executor server's logs for the failed resources/list.",
  },
  render: {
    means: "T3 shows an error in place of that app.",
    fix: "republish the app in Executor so its ui:// resource returns its HTML document.",
  },
  tools: {
    means: "App buttons and forms cannot run their tools.",
    fix: "check the Executor server's logs for the failed tools/list.",
  },
};

export const smokeWorkspaceMcp = Effect.fn("WorkspaceMcpSmoke.run")(function* (
  input: WorkspaceMcpSmokeInput,
) {
  const expected = input.expect ?? [];
  const endpoint = WorkspaceMcpClient.parseWorkspaceMcpUrl(input.url);
  const parsed = endpoint === null ? null : new URL(input.url);
  const rerun =
    input.rerun ??
    [
      "t3 workspace-mcp check --url",
      parsed === null ? "<executor-url>" : `${parsed.origin}${parsed.pathname}`,
      ...expected.map((slug) => `--expect ${slug}`),
    ].join(" ");
  const token = Redacted.value(input.token).trim();
  const fail = (phase: WorkspaceMcpSmokePhase, what: string, means: string, fix: string) =>
    new WorkspaceMcpSmokeFailed({
      phase,
      message: `${what} ${means} Fix: ${fix} Run again: ${rerun}`,
    });

  if (parsed === null || endpoint === null) {
    return yield* fail(
      "configuration",
      input.url.trim() === ""
        ? "No workspace MCP URL is set."
        : "The workspace MCP URL is not an http(s) URL.",
      "The check has no endpoint to reach.",
      "pass --url with the Executor URL, or set the workspaceMcp.url setting.",
    );
  }
  if (parsed.username !== "" || parsed.password !== "") {
    return yield* fail(
      "configuration",
      "The workspace MCP URL carries a username or password.",
      "T3 sends the token as a bearer header, never in the URL.",
      "remove the credentials from the URL and set T3CODE_WORKSPACE_MCP_TOKEN.",
    );
  }
  if (token === "") {
    return yield* fail(
      "configuration",
      "No workspace MCP token.",
      "Executor refuses every request without one.",
      "set T3CODE_WORKSPACE_MCP_TOKEN or the workspaceMcp.token setting to an Executor API token.",
    );
  }

  const host = endpoint.hostLabel;
  const cfg: WorkspaceMcpClient.McpEndpointConfig = { ...endpoint, token };
  // Error text can quote a request; the token and the URL's query string stay out of messages.
  // A transport error quotes the URL as typed, which can differ from the normalized `search`.
  const queryAt = input.url.indexOf("?");
  const queries = [
    queryAt === -1 ? "" : input.url.slice(queryAt).replace(/\/+$/, ""),
    parsed.search,
  ].filter((query) => query !== "");
  // Queries go first: masking the token first would change a query that repeats it.
  const scrub = (text: string) =>
    queries
      .reduce((scrubbed, query) => scrubbed.replaceAll(query, ""), text)
      .replaceAll(token, "<token>");
  let reached: Exclude<WorkspaceMcpSmokePhase, "configuration"> = "connect";
  const failed = (
    what: string,
    means = PHASE_GUIDANCE[reached].means,
    fix = PHASE_GUIDANCE[reached].fix,
  ) => fail(reached, what, means, fix);
  const step = <A>(
    phase: typeof reached,
    effect: Effect.Effect<A, WorkspaceMcpClient.WorkspaceMcpRequestError>,
    subject = `The ${phase} step on ${host} failed`,
  ) =>
    Effect.suspend(() => {
      reached = phase;
      return effect;
    }).pipe(
      Effect.mapError((error) =>
        error.status === 401 || error.status === 403
          ? fail(
              "authorize",
              `${host} refused the token with HTTP ${error.status}.`,
              PHASE_GUIDANCE.authorize.means,
              PHASE_GUIDANCE.authorize.fix,
            )
          : failed(`${subject}: ${scrub(error.message)}.`),
      ),
    );

  const client = yield* WorkspaceMcpClient.make;
  const run = Effect.gen(function* () {
    yield* step("connect", client.ensureSession(cfg));
    const listed = yield* step("discover", client.request(cfg, "resources/list", {}));
    const { apps } = parseWorkspaceMcpResources(
      Array.isArray(listed.resources) ? listed.resources : [],
    );
    const slugs = apps.map((app) => app.slug);
    if (apps.length === 0) {
      return yield* failed(
        `${host} lists no MCP Apps for this token.`,
        "The token's account cannot see any app, so T3 shows no workspace apps.",
        "share the apps with that account's group in Executor.",
      );
    }
    const missing = expected.filter((slug) => !slugs.includes(slug));
    if (missing.length > 0) {
      return yield* failed(
        `${host} does not list ${missing.join(", ")}; it lists ${slugs.join(", ")}.`,
        "The token's account cannot see that app.",
        `share ${missing.join(", ")} with that account's group in Executor.`,
      );
    }

    const rendered: Array<WorkspaceMcpSmokeReport["apps"][number]> = [];
    for (const app of apps) {
      const { html } = yield* step(
        "render",
        readWorkspaceMcpAppHtml(client.request, cfg, app.uri),
        `The UI of ${app.name} (${app.slug}) is not HTML T3 can show`,
      );
      rendered.push({
        slug: app.slug,
        name: app.name,
        ...(app.version === undefined ? {} : { version: app.version }),
        htmlBytes: utf8Encoder.encode(html).byteLength,
      });
    }

    const tools: Array<string> = [];
    let cursor: string | undefined;
    do {
      const page = yield* step(
        "tools",
        client.request(cfg, "tools/list", cursor === undefined ? {} : { cursor }),
      );
      for (const tool of Array.isArray(page.tools) ? page.tools : []) {
        if (Predicate.isObject(tool) && typeof tool.name === "string") tools.push(tool.name);
      }
      cursor =
        typeof page.nextCursor === "string" && page.nextCursor !== "" ? page.nextCursor : undefined;
    } while (cursor !== undefined);
    if (!tools.includes(CALL_TOOL)) {
      return yield* failed(
        `${host} lists ${tools.length} tool(s), but not "${CALL_TOOL}".`,
        `T3 runs every app tool through "${CALL_TOOL}", so app buttons and forms fail.`,
        "point the URL at the Executor MCP endpoint, which serves that tool.",
      );
    }
    return { host, apps: rendered, tools: tools.length } satisfies WorkspaceMcpSmokeReport;
  });

  return yield* run.pipe(
    Effect.timeoutOrElse({
      duration: DEADLINE,
      orElse: () =>
        Effect.fail(
          failed(
            `The check did not finish within ${Duration.format(DEADLINE)}, in the ${reached} phase.`,
            `${host} is too slow, or a request to it hangs.`,
            `check that ${host} answers, then run the check again.`,
          ),
        ),
    }),
    Effect.catchDefect((defect) =>
      Effect.fail(failed(`The ${reached} step on ${host} failed: ${scrub(String(defect))}.`)),
    ),
  );
});
