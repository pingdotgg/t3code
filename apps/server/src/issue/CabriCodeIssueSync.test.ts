/** A whole server's issue services against the real cloud: links, bindings, refreshes, MCP tools. */
import { CABRICODE_KIND } from "@cabricode/issue-tracker-cabricode/shared/issueUrl";
import { afterAll, beforeAll, expect, it } from "@effect/vitest";
import { CommandId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { type Cloud, type CloudUser, startCloud } from "../../../cloud/src/testkit/cloudServer.ts";
import {
  acmeProject,
  CLOUD_ADDRESS,
  linkIssueMachine,
  startIssueMachine,
} from "../../testkit/CabriCodeIssueMachine.ts";
import { endSilentStreams } from "./CabriCodeIssueSync.ts";

const WEB = ProjectId.make("project-web");
const API = ProjectId.make("project-api");
const THREAD = ThreadId.make("thread-1");

let cloud: Cloud;
let ada: CloudUser;
beforeAll(async () => {
  cloud = await startCloud({ allowPublicSignup: true, publicOrigin: CLOUD_ADDRESS });
  ada = await cloud.signUp("Ada");
  for (const key of ["WEB", "API"]) {
    await ada.api("POST", `/v1/orgs/${ada.orgId}/issue-scopes`, { key, name: key });
  }
  // Another of Ada's machines already chose where this repository's issues live.
  await ada.api("PUT", `/v1/orgs/${ada.orgId}/repo-bindings`, {
    canonicalRepoKey: "github.com/acme/web",
    scopeKey: "WEB",
  });
});
afterAll(() => cloud.stop());

it.live("keeps a linked machine's issues, threads and repositories in step with its cloud", () =>
  Effect.gen(function* () {
    const { call, connections, environmentId, notified, orchestrator, sync, writes } =
      yield* startIssueMachine({
        cloud,
        user: ada,
        projects: [acmeProject(WEB, "web"), acmeProject(API, "api")],
        threadId: THREAD,
      });
    const refreshes = yield* Queue.unbounded<number>();
    yield* sync.refreshes.pipe(
      Stream.runForEach((revision) => Queue.offer(refreshes, revision)),
      Effect.forkScoped,
    );

    // Connecting binds the repository the cloud knows, reads nothing twice, and signs in by itself.
    expect(yield* Queue.take(writes)).toBe("thread-links");
    const first = yield* Queue.take(refreshes);
    yield* Queue.take(notified);
    const connected = yield* connections.list;
    expect(connected.bindings).toEqual({ [WEB]: { tracker: CABRICODE_KIND, scope: "WEB" } });
    expect(connected.trackers.find(({ tracker }) => tracker === CABRICODE_KIND)).toMatchObject({
      connected: true,
      account: ada.email,
      scopes: [{ key: "ADA" }, { key: "API" }, { key: "WEB" }],
    });

    // Every issue tool, as an agent in the bound project calls it.
    const created = yield* call("create_issue", {
      title: "Login fails",
      body: "Steps",
      labels: ["bug"],
    });
    expect(created).toMatchObject({ tracker: CABRICODE_KIND, scope: "WEB", key: "WEB-1" });
    expect(yield* Queue.take(refreshes)).toBeGreaterThan(first);
    yield* call("comment_on_issue", { key: "web-1", body: "On it" });
    const read = yield* call("read_issue", { url: created.url });
    expect(read).toMatchObject({
      title: "Login fails",
      body: "Steps",
      writable: true,
      comments: [{ author: ada.email, body: "On it" }],
    });
    const closed = read.states.find(({ category }) => category === "closed")!;
    yield* call("set_issue_state", { key: "WEB-1", state: closed.name });
    expect(yield* call("list_issues", { state: "closed" })).toMatchObject({
      issues: [{ key: "WEB-1", title: "Login fails", labels: ["bug"] }],
      errors: [],
    });
    expect(yield* call("link_issue", { key: "WEB-1" })).toMatchObject({
      url: created.url,
      alreadyLinked: false,
    });
    expect(yield* call("list_thread_issues", {})).toMatchObject({ issues: [{ key: "WEB-1" }] });

    // The cloud learns of the link, and of nothing it does not hold.
    expect(yield* Queue.take(writes)).toBe("thread-links");
    yield* Queue.take(notified);
    const issuePath = `/v1/issue-scopes/WEB/issues/WEB-1/thread-links`;
    const linksOnCloud = Effect.promise(async () => (await ada.api("GET", issuePath)).json);
    expect(yield* linksOnCloud).toMatchObject({
      links: [{ environmentId, threadId: THREAD, canonicalRepoKey: "github.com/acme/web" }],
    });
    yield* orchestrator.dispatch({
      type: "thread.issue.link",
      commandId: CommandId.make("link-missing"),
      threadId: THREAD,
      tracker: CABRICODE_KIND,
      host: "cabricode",
      scope: "WEB",
      key: "WEB-404",
      projectId: WEB,
      url: created.url.replace("WEB-1", "WEB-404"),
      displayKey: "WEB-404",
      title: "Deleted",
      source: "manual",
    });
    expect(yield* Queue.take(writes)).toBe("thread-links");
    expect((yield* linksOnCloud).links).toHaveLength(1);

    // A second machine's thread shows up here, without this machine's own.
    const other = yield* linkIssueMachine(cloud, ada);
    const asOther = cloud.client({ authorization: `Bearer ${other.credential}` });
    yield* Effect.promise(() =>
      asOther("PUT", `/v1/orgs/${ada.orgId}/environments/${other.environmentId}/thread-links`, {
        links: [
          {
            scopeKey: "WEB",
            issueKey: "WEB-1",
            threadId: "their-thread",
            canonicalRepoKey: null,
            source: "manual",
          },
        ],
      }),
    );
    yield* Queue.take(notified);
    const key = { tracker: CABRICODE_KIND, host: "cabricode", scope: "WEB", key: "WEB-1" };
    expect(yield* sync.remoteThreads(key)).toMatchObject([
      {
        environmentId: other.environmentId,
        environmentLabel: other.descriptor.label,
        threadId: "their-thread",
      },
    ]);

    yield* call("unlink_issue", { key: "WEB-1" });
    expect(yield* Queue.take(writes)).toBe("thread-links");
    expect(yield* linksOnCloud).toMatchObject({ links: [{ threadId: "their-thread" }] });

    // A binding made here is offered to the other machines; an unbind here is not undone.
    yield* connections.bindProject({
      projectId: API,
      binding: { tracker: CABRICODE_KIND, scope: "API" },
    });
    expect(yield* Queue.take(writes)).toBe("repo-bindings");
    yield* connections.bindProject({ projectId: WEB, binding: null });
    yield* connections.bindDiscovered({ projectId: WEB, scope: "WEB" });
    expect((yield* connections.list).bindings).toEqual({
      [API]: { tracker: CABRICODE_KIND, scope: "API" },
    });
    expect(
      yield* Effect.flip(connections.connect({ tracker: CABRICODE_KIND, token: null })),
    ).toMatchObject({ detail: expect.stringContaining("Unlink the machine") });

    // An unreachable cloud leaves only this machine's threads.
    yield* Effect.promise(() => cloud.stop());
    expect(yield* sync.remoteThreads(key)).toEqual([]);
  }),
);

it.effect("ends an event stream only once its keepalives stop", () =>
  Effect.gen(function* () {
    let socket!: ReadableStreamDefaultController<Uint8Array>;
    const body = new ReadableStream<Uint8Array>({
      start: (controller) => void (socket = controller),
    });
    const client = endSilentStreams(
      HttpClient.make((request) =>
        Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            new Response(body, { headers: { "content-type": "text/event-stream" } }),
          ),
        ),
      ),
    );
    const response = yield* client.get("https://cloud.test/stream");
    const received = yield* Queue.unbounded<string>();
    const reader = yield* response.stream.pipe(
      Stream.decodeText(),
      Stream.runForEach((text) => Queue.offer(received, text)),
      Effect.forkChild,
    );
    for (let sent = 0; sent < 3; sent++) {
      socket.enqueue(new TextEncoder().encode(": keepalive\n\n"));
      expect(yield* Queue.take(received)).toBe(": keepalive\n\n");
      yield* TestClock.adjust("40 seconds");
    }
    expect(reader.pollUnsafe()).toBeUndefined();
    yield* TestClock.adjust("60 seconds");
    yield* Fiber.join(reader);
  }),
);
