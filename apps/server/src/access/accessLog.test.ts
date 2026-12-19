/**
 * Access log at the RPC chokepoint: the middleware logs every deny, allows of writes and their
 * failures, never plain reads, and never more than ids.
 */
import {
  AuthOrchestrationReadScope,
  AuthSourceControlWriteScope,
  IssueTrackerKind,
  ProjectId,
  WS_METHODS,
  WsRpcGroup,
} from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as RpcTest from "effect/rpc/RpcTest";

import * as RpcAuthorization from "../auth/RpcAuthorization.ts";
import { RPC_REQUIRED_SCOPES } from "../auth/RpcAuthorization.ts";
import * as AccessLog from "./accessLog.ts";

const tested = [WS_METHODS.issuesList, WS_METHODS.issuesComment] as const;
const group = WsRpcGroup.omit(
  ...[...WsRpcGroup.requests.keys()].filter(
    (tag): tag is Exclude<keyof typeof RPC_REQUIRED_SCOPES, (typeof tested)[number]> =>
      !(tested as ReadonlyArray<string>).includes(tag),
  ),
);

const comment = {
  projectId: ProjectId.make("web"),
  tracker: IssueTrackerKind.make("github"),
  scope: "acme/web",
  key: "42",
  body: "secret repro text",
};

const lines: Array<AccessLog.AccessLine> = [];
const capture = Logger.layer(
  [
    Logger.make(({ message }) => {
      for (const part of Array.isArray(message) ? message : [message]) {
        if (typeof part === "string" && part.includes('"evt":"access"')) {
          lines.push(JSON.parse(part) as AccessLog.AccessLine);
        }
      }
    }),
  ],
  { mergeWithExisting: false },
);

it.effect("logs denies, allowed writes and their failures, but no reads or content", () =>
  Effect.gen(function* () {
    let failNext = false;
    const handlers = Layer.mergeAll(
      group.toLayerHandler(WS_METHODS.issuesList, () =>
        Effect.succeed({ entries: [], trackers: [], errors: [], viewers: {}, nextCursors: {} }),
      ),
      group.toLayerHandler(WS_METHODS.issuesComment, () =>
        failNext ? Effect.die(new TypeError("boom: secret repro text")) : Effect.void,
      ),
    );
    const client = (sessionId: string, scopes: Parameters<typeof RpcAuthorization.layer>[0]) =>
      RpcTest.makeClient(group).pipe(
        Effect.provide(
          Layer.merge(
            handlers,
            RpcAuthorization.layer(scopes, undefined, AccessLog.rpcObserver(sessionId)),
          ),
        ),
      );

    const reader = yield* client("reader-session", [AuthOrchestrationReadScope]);
    yield* reader[WS_METHODS.issuesList]({ state: "open" });
    expect(lines).toEqual([]);
    yield* reader[WS_METHODS.issuesComment](comment).pipe(Effect.flip);

    const writer = yield* client("writer-session", [
      AuthOrchestrationReadScope,
      AuthSourceControlWriteScope,
    ]);
    yield* writer[WS_METHODS.issuesComment](comment);
    failNext = true;
    yield* writer[WS_METHODS.issuesComment](comment).pipe(Effect.exit);

    const base = {
      evt: "access",
      app: "t3code",
      entry: `rpc ${WS_METHODS.issuesComment}`,
      action: AuthSourceControlWriteScope,
      resource: "project:web",
    };
    expect(lines).toEqual([
      {
        ...base,
        decision: "deny",
        reason: `missing scope ${AuthSourceControlWriteScope}`,
        actor: "user:reader-session",
      },
      {
        ...base,
        decision: "allow",
        reason: `session holds ${AuthSourceControlWriteScope}`,
        actor: "user:writer-session",
      },
      {
        ...base,
        decision: "allow",
        reason: `session holds ${AuthSourceControlWriteScope}`,
        actor: "user:writer-session",
      },
      { ...base, decision: "deny", reason: "error: TypeError", actor: "user:writer-session" },
    ]);
    expect(JSON.stringify(lines)).not.toContain("secret");
  }).pipe(Effect.provide(capture), Effect.scoped),
);

it("names only ids as the resource", () => {
  expect(AccessLog.resourceOf({ threadId: "thread-1", body: "x" })).toBe("thread:thread-1");
  expect(AccessLog.resourceOf({ projectId: "has spaces and text" })).toBe("environment");
  expect(AccessLog.resourceOf("text")).toBe("environment");
});

it("never logs a token from a request path", () => {
  expect(AccessLog.pathPattern("/hooks/Qx7f9KpL2mN4vB8cZ1aS3dF6gH0jK5lW/run")).toBe(
    "/hooks/:param/run",
  );
  expect(AccessLog.pathPattern("/api/voice/v1/jobs/abc_123")).toBe("/api/voice/v1/jobs/:param");
});

it("logs HTTP requests turned away or failed, by path pattern only", () => {
  expect(AccessLog.httpLine("POST", "/hooks/Qx7f9KpL2mN4vB8c/run?sig=abc", 401)).toEqual({
    evt: "access",
    app: "t3code",
    entry: "http POST /hooks/:param/run",
    action: "http",
    decision: "deny",
    reason: "status 401",
    actor: "anon",
    resource: "environment",
  });
  expect(AccessLog.httpLine("GET", "/api/voice/x", 500)?.reason).toBe("error: status 500");
  expect(AccessLog.httpLine("GET", "/api/assets/x", 404)).toBeNull();
  expect(AccessLog.httpLine("GET", "/", 200)).toBeNull();
});
