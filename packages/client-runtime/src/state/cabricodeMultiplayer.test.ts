import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as TestClock from "effect/testing/TestClock";
import { mSource } from "gt-i18n";
import { vi } from "vite-plus/test";

import { managedRelaySessionAtom } from "../relay/managedRelayState.ts";
import {
  createMultiplayerAtoms,
  handoffActions,
  presenceStates,
  presenceSummary,
} from "./cabricodeMultiplayer.ts";

const thread = {
  environmentId: EnvironmentId.make("env_1"),
  threadId: ThreadId.make("thread-1"),
};

const makeApp = () => {
  const listeners = new Set<() => void>();
  const app = { visible: true, draft: "from yesterday" };
  const listen = (listener: () => void) => {
    listeners.add(listener);
    return () => void listeners.delete(listener);
  };
  return {
    listeners,
    change: (next: Partial<typeof app>) => {
      Object.assign(app, next);
      for (const listener of listeners) listener();
    },
    signals: {
      isVisible: () => app.visible,
      onVisibleChange: listen,
      draftText: () => app.draft,
      onDraftsChange: listen,
      deviceLabel: () => "Web",
    },
  };
};

const person = (userId: string, state: "viewing" | "typing" | "idle" = "viewing") => ({
  userId,
  displayName: userId,
  state,
  updatedAt: "2026-12-29T10:00:00.000Z",
});

describe("presenceStates", () => {
  it.effect("types only while the draft changes, and is away while out of view", () =>
    Effect.gen(function* () {
      const app = makeApp();
      const seen = yield* Queue.unbounded<string>();
      const fiber = yield* presenceStates(thread, app.signals).pipe(
        Stream.runForEach((state) => Queue.offer(seen, state)),
        Effect.forkChild,
      );
      expect(yield* Queue.take(seen)).toBe("viewing");

      app.change({ draft: "from yesterday, and today" });
      expect(yield* Queue.take(seen)).toBe("typing");
      yield* TestClock.adjust("5 seconds");
      expect(yield* Queue.take(seen)).toBe("viewing");

      // Sending the message empties the draft, which must not count as typing.
      app.change({ draft: "" });
      app.change({ visible: false });
      expect(yield* Queue.take(seen)).toBe("idle");
      app.change({ visible: true });
      expect(yield* Queue.take(seen)).toBe("viewing");

      yield* Fiber.interrupt(fiber);
      expect(app.listeners.size).toBe(0);
    }),
  );
});

describe("participantsAtom", () => {
  const start = (org: () => Response) => {
    const app = makeApp();
    const requests: Array<string> = [];
    const client = HttpClient.make((request) => {
      const { pathname } = new URL(request.url);
      requests.push(`${request.method} ${pathname}`);
      const answer = pathname.endsWith("/org")
        ? org()
        : request.method === "POST"
          ? Response.json({ participants: [person("me"), person("ada")] })
          : new Response(null, { status: 204 });
      return Effect.succeed(HttpClientResponse.fromWeb(request, answer));
    });
    const { participantsAtom } = createMultiplayerAtoms(
      Atom.runtime(Layer.succeed(HttpClient.HttpClient, client)),
      { label: "test", relayUrl: () => "https://cloud.example.test", presence: app.signals },
    );
    const registry = AtomRegistry.make();
    registry.set(managedRelaySessionAtom, {
      accountId: "me",
      readClerkToken: () => Effect.succeed("jwt"),
      signIn: Effect.succeedNone,
    });
    return { registry, requests, atom: participantsAtom(thread) };
  };

  it("shows the others while the thread is open, and leaves with it", async () => {
    const { registry, requests, atom } = start(() => Response.json({ orgId: "org_1" }));
    const close = registry.mount(atom);
    await vi.waitFor(() =>
      expect(AsyncResult.getOrElse(registry.get(atom), () => [])).toMatchObject([
        { userId: "ada" },
      ]),
    );
    close();
    await vi.waitFor(() =>
      expect(requests).toEqual([
        "GET /v1/environments/env_1/org",
        "POST /v1/orgs/org_1/presence",
        "DELETE /v1/orgs/org_1/presence",
      ]),
    );
  });

  it("says nothing about a machine that has no organization", async () => {
    const { registry, requests, atom } = start(() =>
      Response.json({ _tag: "CabriCodeNotFoundError", detail: "Not found." }, { status: 404 }),
    );
    registry.mount(atom);
    await vi.waitFor(() => expect(AsyncResult.isSuccess(registry.get(atom))).toBe(true));
    expect(AsyncResult.getOrThrow(registry.get(atom))).toEqual([]);
    expect(requests).toEqual(["GET /v1/environments/env_1/org"]);
  });
});

it("sums up who is there in one line", () => {
  const summary = (...people: Parameters<typeof presenceSummary>[0]) =>
    presenceSummary(people, mSource);
  expect(summary()).toBeNull();
  expect(summary({ ...person("ada"), deviceLabel: "iOS" })).toBe("ada is viewing · iOS");
  expect(summary(person("ada"), person("bob", "typing"))).toBe("bob is typing");
  expect(summary(person("ada", "typing"), person("bob", "typing"))).toBe(
    "Several people are typing",
  );
  expect(summary(person("ada"), person("bob"), person("cy"))).toBe("ada and 2 others are here");
});

it("offers what the cloud would accept", () => {
  const from = (fromUserId: string, status: "open" | "acknowledged" | "resolved") =>
    handoffActions({ fromUserId, status }, "me");
  expect(from("ada", "open")).toEqual(["acknowledge", "resolve"]);
  expect(from("ada", "acknowledged")).toEqual(["resolve"]);
  expect(from("me", "open")).toEqual(["resolve", "delete"]);
  expect(from("me", "resolved")).toEqual(["reopen", "delete"]);
});
