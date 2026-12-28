import { afterAll, beforeAll, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Option from "effect/Option";
import type { IssueTrackerCredential } from "@t3tools/source-control-core/server/IssueTracker";
import * as IssueTrackerHost from "@t3tools/source-control-core/server/IssueTrackerHost";

import {
  type Cloud,
  type CloudUser,
  makeMachine,
  startCloud,
} from "../../../../apps/cloud/src/testkit/cloudServer.ts";
import * as Driver from "./driver.ts";

/** The address the machine knows; requests to it are carried to the cloud under test. */
const SERVER = "https://cloud.test";

let cloud: Cloud;
let ada: CloudUser;
let viewer: CloudUser;
beforeAll(async () => {
  cloud = await startCloud({ allowPublicSignup: true });
  ada = await cloud.signUp("Ada");
  viewer = await cloud.signUp("Vera");
  await cloud.join(ada, viewer, "viewer");
  await ada.api("POST", `/v1/orgs/${ada.orgId}/issue-scopes`, { key: "WEB", name: "Web" });
});
afterAll(() => cloud.stop());

const credential = (token: string): IssueTrackerCredential => ({
  token,
  fields: { server: SERVER },
});
const target = { cwd: "/w/web", host: "cabricode", scope: "WEB" };
const listing = { ...target, state: "open", involvement: "all", sort: "created" } as const;

const trackerWith = (
  stored: IssueTrackerCredential | null,
  transform: (client: HttpClient.HttpClient) => HttpClient.HttpClient = (client) =>
    HttpClient.make((request) =>
      client.execute(
        HttpClientRequest.setUrl(
          request,
          request.url.replace(SERVER, `http://127.0.0.1:${cloud.port}`),
        ),
      ),
    ),
) =>
  Driver.make.pipe(
    Effect.provideServiceEffect(
      HttpClient.HttpClient,
      Effect.map(HttpClient.HttpClient, transform),
    ),
    Effect.provide(FetchHttpClient.layer),
    Effect.provideService(IssueTrackerHost.IssueTrackerHost, {
      credentials: { get: () => Effect.succeed(Option.fromNullishOr(stored)) },
    }),
  );

it.live("runs an issue's whole life through a linked machine's credential", () =>
  Effect.gen(function* () {
    const linked = yield* Effect.promise(() => cloud.link(ada, makeMachine()));
    const tracker = yield* trackerWith(credential(linked.environmentCredential));
    expect(yield* tracker.getViewer()).toBe(ada.email);

    const created = yield* tracker.create({
      ...target,
      title: "Login fails",
      body: "Steps",
      labels: ["bug"],
      assignees: [ada.email],
    });
    expect(created).toMatchObject({ key: "WEB-1", displayKey: "WEB-1" });
    // Threads may hold a scope and key in any letter case.
    const issue = { cwd: target.cwd, host: target.host, scope: "web", key: "web-1" };
    expect(yield* tracker.getIssueLink(issue)).toEqual({
      title: "Login fails",
      url: created.url,
      displayKey: "WEB-1",
    });

    yield* tracker.update({ ...issue, title: "Login fails on Safari", labels: ["bug", "web"] });
    yield* tracker.setReaction({ ...issue, content: "heart", reacted: true });
    yield* Effect.forEach(
      Array.from({ length: 51 }, (_, index) => `Comment ${index}`),
      (body) => tracker.comment({ ...issue, body }),
    );
    const detail = yield* tracker.getIssue(issue);
    expect(detail).toMatchObject({
      title: "Login fails on Safari",
      body: "Steps",
      viewer: ada.email,
      author: { login: ada.email },
      state: { category: "open" },
      assignees: [{ login: ada.email }],
      labels: [{ name: "bug" }, { name: "web" }],
      reactions: [{ content: "heart", count: 1, viewerHasReacted: true }],
      viewerPermissions: { comment: true, setState: true },
      commentCount: 51,
    });
    expect(detail.events.map((event) => event.kind).toSorted()).toEqual(["labeled", "renamed"]);
    expect(detail.comments).toHaveLength(50);
    const older = yield* tracker.getComments({ ...issue, cursor: detail.commentsCursor! });
    expect(older.comments.map((comment) => comment.body)).toEqual(["Comment 0"]);
    expect(older.nextCursor).toBeNull();

    const closed = detail.states.find((state) => state.category === "closed")!;
    yield* tracker.setState({ ...issue, state: closed.name });
    const unknown = yield* Effect.flip(tracker.setState({ ...issue, state: "Nope" }));
    expect(unknown).toMatchObject({ reason: "failed", detail: 'WEB has no state "Nope".' });
    const [summary, ...others] = yield* tracker.getIssueSummaries({
      ...target,
      keys: ["WEB-1", "WEB-404", "not-a-key"],
    });
    expect(others).toEqual([]);
    expect(summary).toMatchObject({ key: "WEB-1", state: { category: "closed" } });
    expect(summary).not.toHaveProperty("body");

    expect(yield* tracker.listCandidates({ ...target, query: "ada" })).toMatchObject({
      labels: [{ name: "bug" }, { name: "web" }],
      assignees: [{ login: ada.email }],
    });
  }),
);

it.live("lists by search, label, assignee and page", () =>
  Effect.gen(function* () {
    yield* Effect.promise(() =>
      ada.api("POST", `/v1/orgs/${ada.orgId}/issue-scopes`, { key: "LIST", name: "List" }),
    );
    const tracker = yield* trackerWith(credential(ada.jwt));
    const scoped = { ...listing, scope: "LIST" };
    for (const title of ["one", "two", "three"]) {
      yield* tracker.create({
        ...scoped,
        title,
        body: "",
        labels: title === "two" ? ["bug", "p1"] : ["bug"],
        assignees: title === "one" ? [ada.email] : [],
      });
    }
    const titles = (input: Partial<Parameters<typeof tracker.listIssues>[0]>) =>
      tracker
        .listIssues({ ...scoped, limit: 50, ...input } as Parameters<typeof tracker.listIssues>[0])
        .pipe(Effect.map(({ items }) => items.map((item) => item.title)));
    expect(yield* titles({ query: "LIST-2" })).toEqual(["two"]);
    expect(yield* titles({ labels: ["bug", "p1"] })).toEqual(["two"]);
    expect(yield* titles({ assignee: ada.email })).toEqual(["one"]);
    expect(yield* titles({ involvement: "assigned", viewer: ada.email })).toEqual(["one"]);
    expect(yield* titles({ state: "closed" })).toEqual([]);

    const first = yield* tracker.listIssues({ ...scoped, limit: 2 });
    expect(first.items.map((item) => item.title)).toEqual(["three", "two"]);
    expect(yield* titles({ limit: 2, cursor: first.nextCursor! })).toEqual(["one"]);
    // The service may ask for more than the cloud serves in one page.
    expect(yield* titles({ limit: 1_000 })).toHaveLength(3);
  }),
);

it.live("checks a key before it is saved, and explains refusals", () =>
  Effect.gen(function* () {
    const disconnected = yield* trackerWith(null);
    expect(yield* disconnected.probeCredential(credential(ada.jwt))).toMatchObject({
      account: ada.email,
      workspace: "cloud.test",
      scopes: expect.arrayContaining([{ key: "WEB", name: "Web" }]),
    });
    expect(yield* Effect.flip(disconnected.getViewer())).toMatchObject({
      reason: "unauthenticated",
    });
    // The key would travel in the clear.
    const insecure = { token: ada.jwt, fields: { server: "http://cloud.test" } };
    expect(yield* Effect.flip(disconnected.probeCredential(insecure))).toMatchObject({
      reason: "unauthenticated",
      detail: expect.stringContaining("https://"),
    });
    expect(yield* Effect.flip(disconnected.probeCredential(credential("wrong")))).toMatchObject({
      reason: "unauthenticated",
      detail: "CabriCode Cloud rejected this credential.",
    });

    const reader = yield* trackerWith(credential(viewer.jwt));
    const refused = yield* Effect.flip(
      reader.create({ ...target, title: "x", body: "", labels: [], assignees: [] }),
    );
    expect(refused).toMatchObject({ reason: "failed", detail: expect.stringContaining("role") });
    const missing = yield* Effect.flip(reader.getIssue({ ...target, key: "WEB-9999" }));
    expect(missing).toMatchObject({ reason: "not-found", detail: "WEB-9999 was not found." });
  }),
);

it.effect("tells a rate limit and an unreachable cloud apart", () =>
  Effect.gen(function* () {
    const answering = (answer: () => Response) =>
      trackerWith(credential("key"), () =>
        HttpClient.make((request) =>
          Effect.sync(() => HttpClientResponse.fromWeb(request, answer())),
        ),
      ).pipe(Effect.flatMap((tracker) => Effect.flip(tracker.getViewer())));
    expect(
      yield* answering(() => new Response("", { status: 429, headers: { "retry-after": "30" } })),
    ).toMatchObject({ reason: "rate-limited", retryAt: 30_000 });
    expect(yield* answering(() => new Response("<html>", { status: 401 }))).toMatchObject({
      reason: "unauthenticated",
    });
    expect(yield* answering(() => new Response("bad gateway", { status: 502 }))).toMatchObject({
      reason: "failed",
      detail: "CabriCode Cloud returned HTTP 502.",
    });
    expect(yield* answering(() => new Response("<html>"))).toMatchObject({ reason: "failed" });

    const offline = yield* trackerWith(credential("key"), (client) =>
      HttpClient.make(() => client.get("http://127.0.0.1:1/")),
    );
    expect(yield* Effect.flip(offline.getViewer())).toMatchObject({
      reason: "failed",
      detail: "CabriCode Cloud could not be reached.",
    });
  }),
);

it.effect("reads a scope's templates, and explains why it could not", () =>
  Effect.gen(function* () {
    const urls: Array<string> = [];
    const answering = (answer: () => Response) =>
      trackerWith(credential("key"), () =>
        HttpClient.make((request) => {
          urls.push(request.url);
          return Effect.sync(() => HttpClientResponse.fromWeb(request, answer()));
        }),
      );
    const list = {
      templates: [
        {
          key: "t1",
          name: "Bug",
          about: "Something is broken",
          title: "Bug: ",
          body: "Steps",
          labels: ["bug"],
          assignees: [],
        },
      ],
      blankIssuesEnabled: true,
    };
    const tracker = yield* answering(() => Response.json(list));
    expect(tracker.capabilities.templates).toBe(true);
    expect(yield* tracker.listTemplates({ ...target, scope: "web" })).toEqual(list);
    expect(urls).toEqual([`${SERVER}/v1/issue-scopes/WEB/templates`]);

    // Refused here: a scope that cannot exist is never put into a URL.
    expect(
      yield* Effect.flip(tracker.listTemplates({ ...target, scope: "not/a scope" })),
    ).toMatchObject({ reason: "not-found" });
    expect(urls).toHaveLength(1);

    const failing = (answer: () => Response) =>
      answering(answer).pipe(Effect.flatMap((api) => Effect.flip(api.listTemplates(target))));
    expect(
      yield* failing(() =>
        Response.json(
          { _tag: "CabriCodeNotFoundError", detail: "Issue scope not found." },
          { status: 404 },
        ),
      ),
    ).toMatchObject({ reason: "not-found", detail: "Issue scope not found." });
    // A cloud from before templates.
    expect(yield* failing(() => new Response("", { status: 404 }))).toMatchObject({
      reason: "failed",
      detail: "CabriCode Cloud returned HTTP 404.",
    });
  }),
);
