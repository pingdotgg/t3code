import { describe, expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  GuestMessageId,
  MessageId,
  ScheduledTaskId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { CabriCodeOrgId, SHARED_THREAD_MAX_BYTES } from "@t3tools/contracts/cabricodeCloud";
import {
  type OrchestrationV2ProjectedTurnItem,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as HttpClient from "effect/http/HttpClient";
import type * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { managedRelaySessionAtom } from "../relay/managedRelayState.ts";
import {
  buildSharedThreadContent,
  createSharedThreadAtoms,
  createSharedThreadSnapshot,
  SharedThreadTooLargeError,
} from "./cabricodeSharedThreads.ts";

const ITEM_TYPES = OrchestrationV2TurnItem.members.map((member) => member.fields.type.literal);
type ItemType = (typeof ITEM_TYPES)[number];

/** Every field an item can carry text in is set, so whatever leaks shows its name. */
const item = (type: ItemType, fields: object = {}) =>
  ({
    position: 0,
    visibility: "local",
    sourceThreadId: ThreadId.make("thread-1"),
    sourceItemId: TurnItemId.make("item-1"),
    item: {
      ...Object.fromEntries(
        Object.keys(
          Object.assign({}, ...OrchestrationV2TurnItem.members.map(({ fields: all }) => all)),
        ).map((name) => [name, `leaked ${name} of ${type}`]),
      ),
      createdBy: "user",
      creationSource: "web",
      messageId: MessageId.make("message-1"),
      scheduledTaskId: undefined,
      idleCompaction: undefined,
      workflowScript: undefined,
      context: undefined,
      text: "",
      markdown: "",
      streaming: false,
      ...fields,
      type,
    },
  }) as unknown as OrchestrationV2ProjectedTurnItem;

const build = (
  items: ReadonlyArray<OrchestrationV2ProjectedTurnItem>,
  options: Partial<Parameters<typeof buildSharedThreadContent>[1]> = {},
) =>
  Result.getOrThrow(
    buildSharedThreadContent(
      { items },
      { includeReasoning: true, repository: null, branch: null, ...options },
    ),
  );
const itemsOf = (...items: ReadonlyArray<OrchestrationV2ProjectedTurnItem>) => build(items).items;

const SHARED = new Set<ItemType>([
  "user_message",
  "assistant_message",
  "reasoning",
  "proposed_plan",
]);

describe("buildSharedThreadContent", () => {
  it.each(ITEM_TYPES.filter((type) => !SHARED.has(type)))("never shares a %s", (type) => {
    expect(itemsOf(item(type, { text: "leaked text", markdown: "leaked markdown" }))).toEqual([]);
  });

  it("shares messages, plans and reasoning in order, and nothing beside their text", () => {
    const shared = itemsOf(
      item("user_message", { text: "Fix it" }),
      item("reasoning", { text: "Hmm" }),
      item("command_execution"),
      item("proposed_plan", { markdown: "1. Look" }),
      item("assistant_message", { text: "Done" }),
    );
    expect(shared).toEqual([
      { kind: "user", text: "Fix it" },
      { kind: "reasoning", text: "Hmm" },
      { kind: "plan", text: "1. Look" },
      { kind: "assistant", text: "Done" },
    ]);
  });

  it("leaves reasoning out unless it is asked for", () => {
    const items = [item("reasoning", { text: "Hmm" }), item("assistant_message", { text: "Done" })];
    expect(build(items, { includeReasoning: false }).items).toEqual([
      { kind: "assistant", text: "Done" },
    ]);
  });

  it.each([
    ["a streaming answer", item("assistant_message", { text: "Do", streaming: true })],
    ["streaming reasoning", item("reasoning", { text: "Hm", streaming: true })],
    ["a streaming plan", item("proposed_plan", { markdown: "1.", streaming: true })],
    ["a workflow script", item("user_message", { text: "x", workflowScript: { name: "x" } })],
    ["our compaction", item("user_message", { text: "/compact", idleCompaction: "onReturn" })],
    ["a message of attachments only", item("user_message", { text: " " })],
  ])("skips %s", (_, skipped) => {
    expect(itemsOf(skipped)).toEqual([]);
  });

  it("tells who wrote a prompt, and keeps a guest's own words without their name", () => {
    const guest = {
      guestMessageId: GuestMessageId.make("guest-1"),
      name: "Gina",
      text: "Try again",
    };
    const shared = itemsOf(
      item("user_message", { text: "[Gina, a guest]: Try again", context: { records: [], guest } }),
      item("user_message", { text: "From an agent", createdBy: "agent" }),
      item("user_message", { text: "Nightly", scheduledTaskId: ScheduledTaskId.make("task-1") }),
    );
    expect(shared).toEqual([
      { kind: "guest", text: "Try again" },
      { kind: "agent", text: "From an agent" },
      { kind: "agent", text: "Nightly" },
    ]);
  });

  it("drops attached context and turns its links into their labels, in code blocks too", () => {
    const context = {
      records: [{ kind: "terminal", contextId: "c1", label: "zsh", text: "leaked output" }],
    };
    const text =
      "See [zsh](t3-context://v1/terminal/c1), ![](t3-context://v1/image/c2) and [docs](https://a.dev)\n" +
      "```\n[Other thread](t3-context://v1/thread/thread_secret)\n```";
    expect(itemsOf(item("user_message", { text, context }))).toEqual([
      { kind: "user", text: "See zsh, image and [docs](https://a.dev)\n```\nOther thread\n```" },
    ]);
  });

  it("cleans every text and the repository it came from", () => {
    const secret = "API_KEY=hunter2 in /home/jane/app\0";
    const clean = "API_KEY=[redacted] in ~/app";
    const content = build(
      [
        item("user_message", { text: secret }),
        item("assistant_message", { text: secret }),
        item("reasoning", { text: secret }),
        item("proposed_plan", { markdown: secret }),
      ],
      { repository: "/home/jane/app.git", branch: "main" },
    );
    expect(content.items.map(({ text }) => text)).toEqual([clean, clean, clean, clean]);
    expect(content).toMatchObject({ version: 1, repository: "~/app.git", branch: "main" });
  });

  it("refuses what the cloud would not accept, counted in bytes", () => {
    // Three bytes each, so the length alone would fit.
    const text = "語".repeat(SHARED_THREAD_MAX_BYTES / 3);
    const result = buildSharedThreadContent(
      { items: [item("assistant_message", { text })] },
      { includeReasoning: false, repository: null, branch: null },
    );
    expect(Result.isFailure(result) && result.failure).toBeInstanceOf(SharedThreadTooLargeError);
  });
});

describe("createSharedThreadSnapshot", () => {
  const input = {
    environmentId: EnvironmentId.make("env-1"),
    threadId: ThreadId.make("thread-1"),
    title: `Use ghp_abcdefghijklmnop ${"x ".repeat(300)}`,
    projectTitle: "/home/jane/app",
    visibility: "link",
    expiresInDays: 7,
    content: { version: 1, repository: null, branch: null, items: [] },
  } as const;
  const create = (relayUrl: string, requests: Array<HttpClientRequest.HttpClientRequest>) =>
    createSharedThreadSnapshot(
      { relayUrl, sessionJwt: "jwt-1", orgId: CabriCodeOrgId.make("org-1") },
      input,
    ).pipe(
      Effect.provideService(
        HttpClient.HttpClient,
        HttpClient.make((request) => {
          requests.push(request);
          return Effect.succeed(
            HttpClientResponse.fromWeb(request, Response.json({}, { status: 500 })),
          );
        }),
      ),
      Effect.exit,
    );

  it.effect("cleans the titles too, and signs the request as the person", () =>
    Effect.gen(function* () {
      const requests: Array<HttpClientRequest.HttpClientRequest> = [];
      yield* create("https://cloud.example.com", requests);
      const [request] = requests;
      expect(request?.url).toBe("https://cloud.example.com/v1/orgs/org-1/shared-threads");
      expect(request?.headers.authorization).toBe("Bearer jwt-1");
      const body = request?.body._tag === "Uint8Array" ? request.body.body : new Uint8Array();
      const sent = JSON.parse(new TextDecoder().decode(body));
      expect(sent.title).toBe(`Use [redacted] ${"x ".repeat(300)}`.slice(0, 512));
      expect(sent.projectTitle).toBe("~/app");
    }),
  );

  it.effect("never sends a session over plain HTTP", () =>
    Effect.gen(function* () {
      const requests: Array<HttpClientRequest.HttpClientRequest> = [];
      yield* create("http://cloud.example.com", requests);
      expect(requests).toEqual([]);
    }),
  );
});

it.effect("lists nothing for an organization that shares nothing, and reads on from there", () =>
  Effect.gen(function* () {
    const orgId = CabriCodeOrgId.make("org-1");
    const snapshot = {
      id: "snap-1",
      orgId,
      environmentId: "env-1",
      threadId: "thread-1",
      title: "Fix",
      projectTitle: "app",
      createdByUserId: "user-1",
      createdByName: "Mia",
      visibility: "org",
      expiresAt: null,
      revokedAt: null,
      viewCount: 0,
      createdAt: "2026-12-01T10:00:00.000Z",
    };
    let answers: Array<{ items: Array<unknown>; nextCursor: string | null }> = [];
    const client = HttpClient.make((request) =>
      Effect.sync(() => {
        const answer = answers.shift();
        const status = answer ? 200 : 500;
        return HttpClientResponse.fromWeb(request, Response.json(answer ?? {}, { status }));
      }),
    );
    const { snapshotsAtom } = createSharedThreadAtoms(
      Atom.runtime(Layer.succeed(HttpClient.HttpClient, client)),
      { label: "test", relayUrl: () => "https://cloud.example.com" },
    );
    const registry = AtomRegistry.make();
    yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
    registry.set(managedRelaySessionAtom, {
      accountId: "user-1",
      readClerkToken: () => Effect.succeed("jwt-1"),
      signIn: Effect.succeedNone,
    });
    const atom = snapshotsAtom(orgId);
    const read = AtomRegistry.getResult(registry, atom, { suspendOnWaiting: true });
    answers = [{ items: [], nextCursor: null }];
    registry.mount(atom);
    expect(yield* read).toEqual({ done: true, items: [] });

    answers = [
      { items: [snapshot], nextCursor: "next" },
      { items: [{ ...snapshot, id: "snap-2" }], nextCursor: null },
    ];
    registry.refresh(atom);
    expect((yield* read).items).toHaveLength(1);
    registry.set(atom, undefined);
    expect((yield* read).items.map(({ id }) => id)).toEqual(["snap-1", "snap-2"]);
    registry.refresh(atom);
    expect(yield* Effect.exit(read)).toMatchObject({ _tag: "Failure" });
  }),
);
