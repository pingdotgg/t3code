import { assert, describe, it } from "@effect/vitest";
import type { ContextAgentAccountsUpdate } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import { makeContextAgentAccountsFeeds } from "./accountsFeed.ts";
import recorded from "./fixtures/accounts.json" with { type: "json" };

const APP_URL = "http://127.0.0.1:5173/";
const OPENAI_ACCOUNTS = "/api/accounts?provider=openai";

interface EventStream {
  readonly send: (frame: string) => void;
}

const READY = "event: ready\n\n";
const ACCOUNTS_CHANGED = 'event: changed\ndata: {"scope":"global","topic":"models"}\n\n';

/** The app as the fixture recorded it, with its ChatGPT account's label and its running state. */
const makeApp = Effect.gen(function* () {
  const state = { running: true, label: "ChatGPT 1" };
  const reads = yield* Ref.make(0);
  const streams = yield* Queue.unbounded<EventStream>();
  const encoder = new TextEncoder();
  const client = HttpClient.make((request) =>
    Effect.gen(function* () {
      const url = new URL(request.url);
      const path = `${url.pathname}${url.search}`;
      if (!state.running)
        return HttpClientResponse.fromWeb(request, new Response(null, { status: 503 }));
      if (path === "/api/events") {
        let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
        const body = new ReadableStream<Uint8Array>({
          start: (opened) => {
            controller = opened;
          },
        });
        yield* Queue.offer(streams, {
          send: (frame) => controller?.enqueue(encoder.encode(frame)),
        });
        return HttpClientResponse.fromWeb(request, new Response(body, { status: 200 }));
      }
      if (path === OPENAI_ACCOUNTS) yield* Ref.update(reads, (count) => count + 1);
      const answer: { readonly status: number; readonly body: object } | undefined =
        path === OPENAI_ACCOUNTS
          ? {
              status: 200,
              body: {
                _tag: "subscription",
                profiles: [{ id: "openai-profile-1", label: state.label, selected: true }],
              },
            }
          : Object.hasOwn(recorded, path)
            ? recorded[path as keyof typeof recorded]
            : undefined;
      return HttpClientResponse.fromWeb(
        request,
        Response.json(answer?.body ?? { error: "not_found" }, { status: answer?.status ?? 404 }),
      );
    }),
  );
  return { client, state, reads: Ref.get(reads), streams };
});

/** A view whose updates arrive on a queue until its scope closes. */
const watch = (subscribe: Stream.Stream<ContextAgentAccountsUpdate>, scope: Scope.Scope) =>
  Effect.gen(function* () {
    const seen = yield* Queue.unbounded<ContextAgentAccountsUpdate>();
    yield* subscribe.pipe(
      Stream.runForEach((update) => Queue.offer(seen, update)),
      Effect.forkIn(scope),
    );
    return seen;
  });

const openaiLabel = (update: ContextAgentAccountsUpdate) =>
  update._tag === "Available"
    ? update.accounts.subscriptions.find(({ provider }) => provider === "openai")?.accounts[0]
        ?.label
    : update._tag;

const options = { debounce: 0, idleTimeToLive: 0 };

describe("context-agent accounts feed", () => {
  it.effect("shares one read and one event stream, and reads again on each announced change", () =>
    Effect.gen(function* () {
      const app = yield* makeApp;
      const feeds = yield* makeContextAgentAccountsFeeds(app.client, options);
      const scope = yield* Scope.make();
      const first = yield* watch(feeds.subscribe(APP_URL), scope);
      const second = yield* watch(feeds.subscribe("http://127.0.0.1:5173"), scope);
      assert.strictEqual(openaiLabel(yield* Queue.take(first)), "ChatGPT 1");
      assert.strictEqual(openaiLabel(yield* Queue.take(second)), "ChatGPT 1");
      const stream = yield* Queue.take(app.streams);

      // The stream's `ready` reads the same accounts, which no view is sent again: the next
      // update either view gets is the renamed account.
      stream.send(READY);
      yield* Effect.andThen(Effect.yieldNow, app.reads).pipe(
        Effect.repeat({ until: (reads) => reads === 2 }),
      );
      app.state.label = "Work";
      stream.send(ACCOUNTS_CHANGED);
      assert.strictEqual(openaiLabel(yield* Queue.take(first)), "Work");
      assert.strictEqual(openaiLabel(yield* Queue.take(second)), "Work");
      assert.strictEqual(yield* app.reads, 3);
      assert.strictEqual(yield* Queue.size(app.streams), 0);
      yield* Scope.close(scope, Exit.void);
    }),
  );

  it.effect("says the app is not answering, and reads again once it comes back", () =>
    Effect.gen(function* () {
      const app = yield* makeApp;
      app.state.running = false;
      const feeds = yield* makeContextAgentAccountsFeeds(app.client, options);
      const scope = yield* Scope.make();
      const view = yield* watch(feeds.subscribe(APP_URL), scope);
      assert.strictEqual((yield* Queue.take(view))._tag, "Unreachable");
      app.state.running = true;
      // The event stream connects again after its wait and opens with `ready`.
      yield* TestClock.adjust("5 seconds");
      const stream = yield* Queue.take(app.streams);
      stream.send(READY);
      assert.strictEqual(openaiLabel(yield* Queue.take(view)), "ChatGPT 1");
      yield* Scope.close(scope, Exit.void);
    }),
  );

  it.effect("a refresh reads again for the open views and does nothing with none open", () =>
    Effect.gen(function* () {
      const app = yield* makeApp;
      const feeds = yield* makeContextAgentAccountsFeeds(app.client, options);
      yield* feeds.refresh(APP_URL);
      assert.strictEqual(yield* app.reads, 0);
      const scope = yield* Scope.make();
      const view = yield* watch(feeds.subscribe(APP_URL), scope);
      yield* Queue.take(view);
      app.state.label = "Renamed";
      yield* feeds.refresh(APP_URL);
      assert.strictEqual(openaiLabel(yield* Queue.take(view)), "Renamed");
      yield* Scope.close(scope, Exit.void);
    }),
  );
});
