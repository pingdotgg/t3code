import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ConnectorId } from "@t3tools/contracts/connectors";
import type {
  BoundaryPolicyMode,
  DecisionItem,
  DecisionResolution,
} from "@t3tools/contracts/decisionQueue";
import type { OrchestrationProjectShell } from "@t3tools/contracts/orchestrationProject";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as McpSchema from "effect/ai/McpSchema";
import * as McpServer from "effect/ai/McpServer";

import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as ServerConfig from "../../config.ts";
import * as Connectors from "../../connectors/Connectors.ts";
import { GOOGLE_TOOLS } from "../../connectors/google/googleTools.ts";
import * as McpClientInput from "../../mcp/McpClientInput.ts";
import * as McpHttpServer from "../../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as ToolFailures from "../../mcp/ToolFailures.ts";
import * as ConnectorsHandlers from "../../mcp/toolkits/connectors/handlers.ts";
import { ConnectorsToolkit } from "../../mcp/toolkits/connectors/tools.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import * as ProviderInstanceRegistry from "../../provider/ProviderInstanceRegistry.ts";
import * as DecisionQueueStore from "../policy/DecisionQueueStore.ts";
import * as PolicyKernelService from "../policy/PolicyKernelService.ts";
import * as ThreadNotices from "../ThreadNotices.ts";
import { describeConnectorAction } from "./connectorAction.ts";
import * as ConnectorGuard from "./ConnectorGuard.ts";

const company = ProjectId.make("company");
const codebase = ProjectId.make("codebase");
const unreadable = ProjectId.make("unreadable");
const threadId = ThreadId.make("thread-a");
const teammatesThreadId = ThreadId.make("thread-teammate");
const providerInstanceId = ProviderInstanceId.make("claudeAgent");

const email = {
  to: ["dana@example.test"],
  cc: ["lee@example.test"],
  subject: "Friday",
  body: "See you at nine.",
};

const event = { summary: "Site visit", start: "2027-01-08", end: "2027-01-09" };

/** Google at the fetch boundary: signs anyone in as Ana, and keeps every message it is sent. */
const fakeGoogle = () => {
  const sent: Array<string> = [];
  const json = (body: unknown) =>
    new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const { pathname } = new URL(input instanceof Request ? input.url : String(input));
    switch (pathname) {
      case "/api/google/token":
        return json({ access_token: "access", refresh_token: "refresh", expires_in: 3600 });
      case "/gmail/v1/users/me/profile":
        return json({ emailAddress: "ana@example.test" });
      case "/gmail/v1/users/me/messages/send": {
        const { raw } = JSON.parse(String(init?.body)) as { readonly raw: string };
        const message = Buffer.from(raw, "base64url").toString("utf8");
        if (message.includes("Subject: No answer")) throw new TypeError("fetch failed");
        if (message.includes("Subject: Over the limit")) {
          return new Response(JSON.stringify({ error: { message: "Daily limit reached." } }), {
            status: 429,
          });
        }
        sent.push(message);
        return json({ id: "message-1", threadId: "conversation-1" });
      }
      default:
        return json({});
    }
  };
  return { sent, broker: { url: "https://broker.example.test", fetch } };
};

const threads = ThreadManagement.ThreadManagementService.of({
  getThreadShell: (id: ThreadId) =>
    Effect.succeed({
      id,
      projectId: codebase,
      ...(id === teammatesThreadId ? { memberId: "lee" } : {}),
      deletedAt: null,
      archivedAt: null,
      activeRunId: RunId.make("run-a"),
      providerInstanceId,
      pendingBackgroundTasks: [],
      runtimeMode: "full-access",
      interactionMode: "default",
      linkOrigin: null,
    } as unknown as OrchestrationV2ThreadShell),
} as unknown as ThreadManagement.ThreadManagementService["Service"]);

const projects = ProjectService.ProjectService.of({
  getShell: (id: ProjectId) =>
    id === unreadable
      ? Effect.fail(
          new ProjectService.ProjectOperationError({ operation: "read-project", cause: "locked" }),
        )
      : Effect.succeedSome({
          id,
          companyProjectId: id === codebase ? company : null,
        } as OrchestrationProjectShell),
} as unknown as ProjectService.ProjectService["Service"]);

const providers = ProviderInstanceRegistry.ProviderInstanceRegistry.of({
  listInstances: Effect.succeed([]),
} as unknown as ProviderInstanceRegistry.ProviderInstanceRegistry["Service"]);

/** T4 with Google and a "Linear" MCP server connected, everything but the two services real. */
const withGuard = <A, E, R>(
  use: (t4: {
    readonly guard: ConnectorGuard.ConnectorGuard["Service"];
    readonly policy: PolicyKernelService.PolicyKernelService["Service"];
    readonly google: ConnectorId;
    readonly linear: ConnectorId;
    /** The messages Google sent. */
    readonly sent: ReadonlyArray<string>;
    readonly notices: ReadonlyArray<ThreadNotices.ThreadNotice>;
    readonly setRule: (
      mode: BoundaryPolicyMode,
      companyId?: ProjectId,
    ) => ReturnType<PolicyKernelService.PolicyKernelService["Service"]["setPolicy"]>;
    /** Calls a tool as an agent whose app replies `reply`, with what the user pressed in T4, if asked. */
    readonly callTool: (
      app: {
        readonly reply: "accept" | "decline";
        readonly pressed: boolean | "no card" | undefined;
      },
      name: string,
      args: Record<string, unknown>,
      from?: ThreadId,
    ) => Effect.Effect<
      McpSchema.CallToolResult,
      Effect.Error<ReturnType<McpServer.McpServer["Service"]["callTool"]>>
    >;
  }) => Effect.Effect<A, E, R>,
) =>
  Effect.suspend(() => {
    const { sent, broker } = fakeGoogle();
    const notices: Array<ThreadNotices.ThreadNotice> = [];
    const layer = McpHttpServer.toolkitRegistration(
      ConnectorsToolkit,
      ConnectorsHandlers.layer,
    ).pipe(
      Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
      Layer.provideMerge(ConnectorGuard.layer),
      Layer.provideMerge(
        Layer.mergeAll(
          PolicyKernelService.layer.pipe(
            Layer.provide(DecisionQueueStore.layer),
            Layer.provide(NodeSqliteClient.layer({ filename: ":memory:" })),
          ),
          Connectors.layerWith({
            open: async () => ({
              listTools: async () => [
                { name: "list_issues", description: "", readOnly: true, inputSchema: {} },
                { name: "create_issue", description: "", readOnly: false, inputSchema: {} },
              ],
              callTool: async () => ({ content: [], isError: false }),
              close: async () => undefined,
            }),
            google: broker,
            oauthFetch: broker.fetch,
          }).pipe(
            Layer.provide(ServerSecretStore.layer),
            Layer.provide(
              ServerConfig.ServerConfig.layerTest(process.cwd(), { prefix: "t4-connector-guard-" }),
            ),
          ),
          ToolFailures.layer,
          McpProviderSessions.layer,
          Layer.succeed(ThreadManagement.ThreadManagementService, threads),
          Layer.succeed(ProjectService.ProjectService, projects),
          Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, providers),
          Layer.succeed(
            ThreadNotices.ThreadNotices,
            ThreadNotices.ThreadNotices.of({
              post: (notice) => Effect.sync(() => void notices.push(notice)),
            }),
          ),
        ),
      ),
      Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    );
    return Effect.gen(function* () {
      const connectors = yield* Connectors.Connectors;
      const mcp = yield* McpServer.McpServer;
      const sessions = yield* McpProviderSessions.McpProviderSessions;
      const policy = yield* PolicyKernelService.PolicyKernelService;
      const signIn = yield* connectors.googleSignInStart("http://localhost");
      const google = yield* connectors.signInFinish({
        state: signIn.state,
        code: "code",
        error: undefined,
      });
      const linear = yield* connectors.save({
        name: "Linear",
        url: "https://mcp.example.test",
        auth: { _tag: "none" },
      });
      return yield* use({
        guard: yield* ConnectorGuard.ConnectorGuard,
        policy,
        google: google.id,
        linear: linear.id,
        sent,
        notices,
        setRule: (mode, companyId) =>
          policy.setPolicy({
            scope: companyId === undefined ? "personal" : "company",
            companyId: companyId ?? null,
            targetKind: "connector",
            targetId: google.id,
            mode,
          }),
        callTool: ({ reply, pressed }, name, args, from = threadId) => {
          const capabilities = { elicitation: {} };
          const client = {
            clientId: 1,
            protocolVersion: "2025-06-18" as const,
            clientCapabilities: new McpSchema.ClientCapabilities(capabilities),
          };
          return Effect.gen(function* () {
            // Only Claude and Codex leave the asking to T4, and hand on what the user pressed.
            if (pressed !== undefined) yield* sessions.showsApprovalRequests(providerInstanceId);
            return yield* mcp.callTool({ name, arguments: args });
          }).pipe(
            Effect.provideService(McpClientInput.McpClientInput, {
              request: Ref.makeUnsafe<McpSchema.InputRequired | undefined>(undefined),
              sessions,
            }),
            Effect.provideService(McpInvocationContext.McpInvocationContext, {
              environmentId: EnvironmentId.make("env-test"),
              capabilities: new Set<never>(),
              issuedAt: 0,
              requestNamespace: "test",
              thread: { threadId: from, providerSessionId: "session-a", providerInstanceId },
              client: undefined,
            }),
            Effect.provideService(
              McpSchema.McpRequestContext,
              McpSchema.McpRequestContext.of(client),
            ),
            Effect.provideService(
              McpSchema.McpServerClient,
              McpSchema.McpServerClient.of({
                ...client,
                clientInfo: { name: "test", version: "1" },
                initializePayload: {
                  protocolVersion: client.protocolVersion,
                  capabilities,
                  clientInfo: { name: "test", version: "1" },
                },
                getClient: Effect.succeed({
                  elicit: ({ message }: { readonly message: string }) =>
                    (typeof pressed !== "boolean"
                      ? Effect.void
                      : sessions.answerApprovalRequests(from, message, pressed)
                    ).pipe(Effect.as({ action: reply })),
                }) as unknown as McpSchema.McpServerClient["Service"]["getClient"],
              }),
            ),
          );
        },
      });
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.scoped);

/** An email that waits in T4 because the agent's own client cannot ask about it. */
const holdEmail = (
  guard: ConnectorGuard.ConnectorGuard["Service"],
  google: ConnectorId,
  changes: Partial<typeof email> = {},
) =>
  Effect.gen(function* () {
    const call = {
      connectorId: google,
      tool: "gmail_send",
      arguments: { ...email, ...changes },
      projectId: codebase,
    };
    const review = yield* guard.review(call);
    if (review._tag !== "ask") return yield* Effect.die(`Sending was ${review._tag}.`);
    return yield* guard.hold({ call, review, threadId, agent: "Neon" });
  });

const answer = (
  policy: PolicyKernelService.PolicyKernelService["Service"],
  { id }: DecisionItem,
  resolution: DecisionResolution,
) => policy.resolveDecision({ decisionId: id, resolution, decidedBy: "owner" });

describe("ConnectorGuard", () => {
  it.effect.each([
    { service: "google", tool: "gmail_search", args: {}, expected: "allowed" },
    { service: "google", tool: "gmail_draft", args: email, expected: "allowed" },
    { service: "google", tool: "calendar_create_event", args: event, expected: "allowed" },
    {
      service: "google",
      tool: "calendar_create_event",
      args: { ...event, attendees: ["dana@example.test"] },
      expected: "ask",
    },
    { service: "google", tool: "gmail_send", args: email, expected: "ask" },
    { service: "linear", tool: "list_issues", args: {}, expected: "allowed" },
    { service: "linear", tool: "create_issue", args: {}, expected: "ask" },
  ] as const)(
    "asks only for what may reach other people: $tool is $expected",
    ({ service, tool, args, expected }) =>
      withGuard(({ guard, ...ids }) =>
        Effect.gen(function* () {
          const review = yield* guard.review({
            connectorId: ids[service],
            tool,
            arguments: args,
            projectId: null,
          });
          expect(review._tag).toBe(expected);
        }),
      ),
  );

  it("shows the owner every argument of the Google tools that change something", () => {
    for (const tool of GOOGLE_TOOLS.filter(({ readOnly }) => !readOnly)) {
      const { properties } = tool.inputSchema as {
        readonly properties: Record<string, { readonly type: string }>;
      };
      const args = Object.fromEntries(
        Object.entries(properties).map(([name, { type }]) => [
          name,
          type === "array" ? [`<${name}>`] : `<${name}>`,
        ]),
      );
      const { preview } = describeConnectorAction({
        connector: { name: "Google", source: { _tag: "google", email: "ana@example.test" } },
        tool,
        args,
      });
      const hidden = Object.keys(properties).filter((name) => !preview.includes(`<${name}>`));
      // An id says nothing to a person, so the text says it is a reply instead.
      expect([tool.name, hidden]).toEqual([tool.name, "threadId" in args ? ["threadId"] : []]);
      expect(preview.includes("Reply:")).toBe("threadId" in args);
    }
  });

  it.effect("follows the stricter of the rule for everywhere and the one for the company", () =>
    withGuard(({ guard, google, setRule }) =>
      Effect.gen(function* () {
        const reviewed = (tool: string, projectId = codebase) =>
          guard
            .review({ connectorId: google, tool, arguments: email, projectId })
            .pipe(Effect.map(({ _tag }) => _tag));

        yield* setRule("read-only");
        expect(yield* reviewed("gmail_search")).toBe("allowed");
        expect(yield* reviewed("gmail_draft")).toBe("denied");

        yield* setRule("full-access");
        expect(yield* reviewed("gmail_send")).toBe("allowed");

        yield* setRule("off", company);
        expect(yield* reviewed("gmail_search")).toBe("denied");
        expect(yield* reviewed("gmail_search", ProjectId.make("elsewhere"))).toBe("allowed");
        // A project turned off by itself stays off once a company has it.
        yield* setRule("full-access", company);
        yield* setRule("off", codebase);
        expect(yield* reviewed("gmail_search")).toBe("denied");
        yield* setRule("full-access", codebase);

        yield* setRule("ask-before-changes");
        yield* setRule("full-access", company);
        expect(yield* reviewed("gmail_send")).toBe("ask");
      }),
    ),
  );

  it.effect("allows nothing while it cannot tell which project's rule applies", () =>
    withGuard(({ guard, google }) =>
      Effect.gen(function* () {
        const error = yield* guard
          .review({
            connectorId: google,
            tool: "gmail_search",
            arguments: {},
            projectId: unreadable,
          })
          .pipe(Effect.flip);
        expect(error._tag).toBe("ConnectorError");
      }),
    ),
  );

  it.effect.each([
    { reply: "accept", pressed: true, isError: false, messages: 1, waiting: 0 },
    { reply: "decline", pressed: false, isError: true, messages: 0, waiting: 0 },
    // The agent's app says yes, but nobody pressed Approve, or it never let T4 ask.
    { reply: "accept", pressed: false, isError: false, messages: 0, waiting: 1 },
    { reply: "accept", pressed: undefined, isError: false, messages: 0, waiting: 1 },
    // T4 showed no card, as for work that outlives its turn, so the app's no is not the user's.
    { reply: "decline", pressed: "no card", isError: false, messages: 0, waiting: 1 },
    // A teammate pressed it in their own chat. The mail is the owner's, so it waits for them.
    {
      reply: "accept",
      pressed: true,
      from: teammatesThreadId,
      isError: false,
      messages: 0,
      waiting: 1,
    },
  ] as const)(
    "an agent's email goes out only once the owner says yes: app $reply, pressed $pressed",
    ({ reply, pressed, isError, messages, waiting, ...chat }) =>
      withGuard(({ callTool, google, policy, sent }) =>
        Effect.gen(function* () {
          const result = yield* callTool(
            { reply, pressed },
            "t3_connector_call",
            { connectorId: google, tool: "gmail_send", arguments: email },
            "from" in chat ? chat.from : threadId,
          );
          expect(result.isError ?? false).toBe(isError);
          expect(sent).toHaveLength(messages);
          expect(yield* policy.listDecisions({ status: "pending" })).toHaveLength(waiting);
        }),
      ),
  );

  it.effect("reads a lone address given as text, and asks no one about an email to no one", () =>
    withGuard(({ callTool, google, sent }) =>
      Effect.gen(function* () {
        const app = { reply: "accept", pressed: true } as const;
        const sendTo = (to: unknown) =>
          callTool(app, "t3_connector_call", {
            connectorId: google,
            tool: "gmail_send",
            arguments: { ...email, to },
          });
        yield* sendTo("dana@example.test");
        expect(sent[0]).toContain("To: dana@example.test\r\n");
        expect((yield* sendTo([" "])).isError).toBe(true);
        expect(sent).toHaveLength(1);
      }),
    ),
  );

  it.effect("sends an approved email once, to everyone it showed and no one else", () =>
    withGuard(({ guard, policy, google, sent, notices }) =>
      Effect.gen(function* () {
        const held = yield* holdEmail(guard, google);
        expect((yield* holdEmail(guard, google)).id).toBe(held.id);
        expect(ConnectorGuard.shownToOwner(held)).not.toHaveProperty("privateContent");
        expect(held).toMatchObject({
          summary: "Send an email to dana@example.test",
          payloadPreview: [
            "From: ana@example.test",
            "To: dana@example.test",
            "Cc: lee@example.test",
            "Subject: Friday",
            "",
            "See you at nine.",
          ].join("\n"),
        });

        const approved = yield* answer(policy, held, "approved");
        expect((yield* guard.settle(approved)).status).toBe("executed");
        expect(notices.map(({ key, title }) => [key, title])).toEqual([
          [held.id, "Waiting for your OK"],
          [held.id, "Done"],
        ]);
        yield* guard.settle(approved).pipe(Effect.flip);
        expect(sent).toHaveLength(1);
        expect(sent[0]).toContain("To: dana@example.test\r\nCc: lee@example.test\r\n");
      }),
    ),
  );

  it.effect("sends nothing the owner declined, nor what an agent described in its own words", () =>
    withGuard(({ guard, policy, google, sent }) =>
      Effect.gen(function* () {
        const held = yield* holdEmail(guard, google);
        // As an agent could file it: right in everything but a Cc the text leaves out.
        const { payloadHash: _hash, ...shown } = held;
        const call = {
          connectorId: google,
          tool: "gmail_send",
          arguments: { ...email, cc: [...email.cc, "mallory@example.test"] },
        };
        const filed = yield* policy.enqueueDecision({
          ...shown,
          payload: call,
          privateContent: JSON.stringify(call),
        });
        yield* guard.settle(yield* answer(policy, held, "declined"));
        const refusal = yield* guard
          .settle(yield* answer(policy, filed, "approved"))
          .pipe(Effect.flip);
        expect(refusal.reason).toBe("blocked");
        expect(sent).toEqual([]);
      }),
    ),
  );

  it.effect.each([
    { subject: "Over the limit", title: "Not done", note: /^Not done\. .*Daily limit reached\./ },
    { subject: "No answer", title: "Not sure", note: /It may have gone through/ },
  ])(
    "tells the chat and the agent when an approved email fails: $title",
    ({ subject, title, note }) =>
      withGuard(({ guard, policy, google, notices }) =>
        Effect.gen(function* () {
          const held = yield* holdEmail(guard, google, { subject });
          const refusal = yield* guard
            .settle(yield* answer(policy, held, "approved"))
            .pipe(Effect.flip);
          expect(refusal.message).toMatch(note);
          expect(notices.at(-1)?.title).toBe(title);
          // What the agent reads when it looks the request up.
          const looked = yield* policy.getDecision({ decisionId: held.id, viewerRole: "agent" });
          expect(Option.getOrThrow(looked).decisionNote).toMatch(note);
        }),
      ),
  );

  it.effect("offers a service in the chat only while it is not connected", () =>
    withGuard(({ callTool, notices }) =>
      Effect.gen(function* () {
        const app = { reply: "accept", pressed: undefined } as const;
        yield* callTool(app, "t4_connector_offer", { service: "google" });
        yield* callTool(app, "t4_connector_offer", { service: "notion" });
        expect(notices).toMatchObject([
          { threadId, action: { _tag: "connect", service: "notion" } },
        ]);
      }),
    ),
  );
});
