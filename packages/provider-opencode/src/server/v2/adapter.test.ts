import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  ProviderInstanceId,
  ProviderSessionId,
  ThreadId,
  type ModelSelection,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { describe } from "vite-plus/test";

import * as OpenCode2Client from "./OpenCode2Client.ts";
import * as OpenCode2Server from "./OpenCode2Server.ts";
import * as OpenCode2Adapter from "./adapter.ts";

const INSTANCE_ID = ProviderInstanceId.make("opencode");
const MODEL: ModelSelection = { instanceId: INSTANCE_ID, model: "opencode/big-pickle" };

const makeFakeConnection = (
  tag: string,
  sessionCreates: Array<{ readonly tag: string; readonly directory: string }>,
  sessionGets: Array<{ readonly tag: string; readonly sessionId: string }>,
) =>
  Effect.gen(function* () {
    let nextSession = 0;
    const httpClient = HttpClient.make((request) =>
      Effect.sync(() => {
        const url = new URL(request.url);
        const json = (body: unknown) =>
          HttpClientResponse.fromWeb(
            request,
            new Response(JSON.stringify(body), {
              status: 200,
              headers: { "content-type": "application/json" },
            }),
          );
        if (request.method === "GET" && url.pathname === "/api/event") {
          return HttpClientResponse.fromWeb(
            request,
            new Response(
              new ReadableStream({
                start() {},
              }),
              {
                status: 200,
                headers: { "content-type": "text/event-stream" },
              },
            ),
          );
        }
        if (request.method === "GET" && url.pathname === "/api/model") {
          return json({
            location: { directory: url.searchParams.get("directory") ?? "/work" },
            data: [],
          });
        }
        if (request.method === "GET" && url.pathname === "/api/agent") {
          return json({
            location: { directory: url.searchParams.get("directory") ?? "/work" },
            data: [],
          });
        }
        if (request.method === "GET" && url.pathname === "/api/session/active") {
          return json({ data: {} });
        }
        const makeSession = (id: string, directory: string) => ({
          id,
          title: "",
          permissions: [{ action: "*", resource: "*", effect: "allow" }],
          projectID: "global",
          model: { id: "big-pickle", providerID: "opencode", variant: "default" },
          cost: 0,
          tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
          time: { created: 1, updated: 1 },
          location: { directory },
        });
        if (request.method === "POST" && url.pathname === "/api/session") {
          const body =
            request.body._tag === "Uint8Array"
              ? (JSON.parse(new TextDecoder().decode(request.body.body)) as {
                  location?: { directory?: string };
                })
              : {};
          const directory = body.location?.directory ?? "/work";
          sessionCreates.push({ tag, directory });
          const id = `ses_${tag}_${++nextSession}`;
          return json({ data: makeSession(id, directory) });
        }
        const sessionGetMatch = /^\/api\/session\/([^/]+)$/.exec(url.pathname);
        if (request.method === "GET" && sessionGetMatch !== null) {
          const sessionId = sessionGetMatch[1]!;
          sessionGets.push({ tag, sessionId });
          return json({ data: makeSession(sessionId, "/work/repo-a") });
        }
        if (
          request.method === "GET" &&
          (url.pathname.endsWith("/permission") || url.pathname.endsWith("/form"))
        ) {
          return json({ data: [] });
        }
        if (request.method === "PATCH" || request.method === "PUT") {
          return HttpClientResponse.fromWeb(request, new Response(null, { status: 204 }));
        }
        return json({ data: {} });
      }),
    );
    const opencode = yield* OpenCode2Client.OpenCode2Client.pipe(
      Effect.provide(
        OpenCode2Client.layer.pipe(Layer.provide(Layer.succeed(HttpClient.HttpClient, httpClient))),
      ),
    );
    const api = yield* opencode.connect({
      baseUrl: `http://opencode2.${tag}.test`,
      password: "secret",
    });
    return {
      ...api,
      url: `http://opencode2.${tag}.test`,
      version: "2.0.18",
      external: false,
    } satisfies OpenCode2Server.OpenCode2Connection;
  });

describe("OpenCode2Adapter environment partitioning", () => {
  it.effect(
    "isolates GH_TOKEN across repositories sharing one OpenCode 2 session and migrates on account switch",
    () =>
      Effect.gen(function* () {
        const borrowedEnvs: Array<Readonly<Record<string, string>>> = [];
        const sessionCreates: Array<{ readonly tag: string; readonly directory: string }> = [];
        const sessionGets: Array<{ readonly tag: string; readonly sessionId: string }> = [];

        const mockServer = OpenCode2Server.OpenCode2Server.of({
          withConnection: (use, options) =>
            Effect.gen(function* () {
              const env = options?.extraEnvironment ?? {};
              borrowedEnvs.push({ ...env });
              const tag = env.GH_TOKEN ?? "none";
              const connection = yield* makeFakeConnection(tag, sessionCreates, sessionGets);
              return yield* use(connection);
            }),
          forget: Effect.void,
          closeIdle: Effect.void,
          connections: Stream.empty,
        });

        const adapter = yield* OpenCode2Adapter.make(INSTANCE_ID).pipe(
          Effect.provideService(OpenCode2Server.OpenCode2Server, mockServer),
        );

        const workPolicy = {
          runtimeMode: "full-access" as const,
          interactionMode: "default" as const,
          cwd: "/work/repo-a",
          environment: { GH_TOKEN: Redacted.make("ghp_work") },
        };
        const personalPolicy = {
          runtimeMode: "full-access" as const,
          interactionMode: "default" as const,
          cwd: "/work/repo-b",
          environment: { GH_TOKEN: Redacted.make("ghp_personal") },
        };
        const noAccountPolicy = {
          runtimeMode: "full-access" as const,
          interactionMode: "default" as const,
          cwd: "/work/repo-c",
        };

        const runtime = yield* adapter.openSession({
          threadId: ThreadId.make("thread-repo-a"),
          providerSessionId: ProviderSessionId.make("provider-session:opencode"),
          modelSelection: MODEL,
          runtimePolicy: workPolicy,
        });

        const threadA = yield* runtime.ensureThread({
          threadId: ThreadId.make("thread-repo-a"),
          modelSelection: MODEL,
          runtimePolicy: workPolicy,
        });
        const threadB = yield* runtime.ensureThread({
          threadId: ThreadId.make("thread-repo-b"),
          modelSelection: MODEL,
          runtimePolicy: personalPolicy,
        });
        const threadC = yield* runtime.ensureThread({
          threadId: ThreadId.make("thread-repo-c"),
          modelSelection: MODEL,
          runtimePolicy: noAccountPolicy,
        });

        assert.deepStrictEqual(borrowedEnvs, [
          { GH_TOKEN: "ghp_work" },
          { GH_TOKEN: "ghp_personal" },
          {},
        ]);
        assert.deepStrictEqual(sessionCreates, [
          { tag: "ghp_work", directory: "/work/repo-a" },
          { tag: "ghp_personal", directory: "/work/repo-b" },
          { tag: "none", directory: "/work/repo-c" },
        ]);
        assert.strictEqual(threadA.nativeThreadRef?.nativeId, "ses_ghp_work_1");
        assert.strictEqual(threadB.nativeThreadRef?.nativeId, "ses_ghp_personal_1");
        assert.strictEqual(threadC.nativeThreadRef?.nativeId, "ses_none_1");

        // Switching repo A's account to personal reuses the personal server partition without re-borrowing.
        yield* runtime.resumeThread({
          providerThread: threadA,
          threadId: ThreadId.make("thread-repo-a"),
          modelSelection: MODEL,
          runtimePolicy: {
            ...workPolicy,
            environment: { GH_TOKEN: Redacted.make("ghp_personal") },
          },
        });
        assert.strictEqual(borrowedEnvs.length, 3);
        assert.deepStrictEqual(sessionGets, [{ tag: "ghp_personal", sessionId: "ses_ghp_work_1" }]);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            TestProviderHost.layer().pipe(Layer.provide(NodeServices.layer)),
            IdAllocator.layer,
            McpProviderSessions.layer,
            ProviderContinuationRequests.layer,
            NodeServices.layer,
            NodeCrypto.layer,
          ),
        ),
      ),
  );
});
