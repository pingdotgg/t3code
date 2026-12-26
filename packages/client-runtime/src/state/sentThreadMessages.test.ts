import { EnvironmentId, MessageId } from "@t3tools/contracts/baseSchemas";
import * as Option from "effect/Option";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { expect, it, vi } from "vite-plus/test";

import { v2Projection, v2ThreadId } from "./orchestrationV2TestFixtures.ts";
import { createSentThreadMessages } from "./sentThreadMessages.ts";
import { EMPTY_ENVIRONMENT_THREAD_STATE, type EnvironmentThreadState } from "./threadState.ts";

it("shows each sent message until its send fails or its thread synced past it, and never again", async () => {
  const registry = AtomRegistry.make();
  let followed = 0;
  const thread = (
    sequence: number,
    status: EnvironmentThreadState["status"] = "live",
  ): EnvironmentThreadState => ({
    ...EMPTY_ENVIRONMENT_THREAD_STATE,
    data: Option.some(v2Projection),
    sequence,
    status,
  });
  const latestAtom = Atom.make(thread(5)).pipe(Atom.keepAlive);
  const stateAtom = Atom.make((get) => {
    followed += 1;
    get.addFinalizer(() => {
      followed -= 1;
    });
    return get(latestAtom);
  });
  const ref = { environmentId: EnvironmentId.make("environment-1"), threadId: v2ThreadId };
  const sent = createSentThreadMessages({ registry, stateAtom: () => stateAtom });
  const leave = registry.mount(sent.messagesAtom(ref));
  const shown = () => registry.get(sent.messagesAtom(ref)).map((message) => message.text);
  const show = (text: string) =>
    sent.show(ref, {
      messageId: MessageId.make(text),
      text,
      createdAt: "2026-06-01T00:00:00.000Z",
    });

  const first = show("first");
  first.settle({ sequence: 8 });
  const second = show("second");
  expect(shown()).toEqual(["first", "second"]);
  second.settle(null);
  expect(shown()).toEqual(["first"]);
  registry.set(latestAtom, thread(8));
  expect(shown()).toEqual([]);
  registry.set(latestAtom, thread(3));
  expect(shown()).toEqual([]);

  // The server accepted it, then came back from a backup that lacks it.
  show("restored away").settle({ sequence: 100 });
  registry.set(latestAtom, thread(3, "synchronizing"));
  expect(shown()).toEqual(["restored away"]);
  registry.set(latestAtom, thread(4));
  expect(shown()).toEqual([]);

  const offline = show("offline");
  leave();
  await vi.waitFor(() => expect(followed).toBe(0));
  registry.mount(sent.messagesAtom(ref));
  expect(shown()).toEqual(["offline"]);
  offline.settle(null);
  expect(shown()).toEqual([]);
  expect(() => registry.dispose()).not.toThrow();
});
