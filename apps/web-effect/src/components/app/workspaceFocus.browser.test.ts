import { expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { registerPopoutWindow } from "../../lib/ownerWindow.ts";
import { WorkspaceFocus, workspaceAreaAttrs } from "./workspaceFocus.ts";

const area = (parent: HTMLElement, name: string, order: number) => {
  const element = document.createElement("div");
  for (const [key, value] of Object.entries(workspaceAreaAttrs(name, order)))
    element.setAttribute(key, value);
  const button = document.createElement("button");
  button.textContent = name;
  element.append(button);
  parent.append(element);
  return { element, button };
};

/**
 * Settles once focus recovery has run: the browser drops focus from a disabled control when it
 * next renders, and recovery runs in the frame after that focusout, before a frame asked for later.
 */
const recovered = (doc: Document = document) =>
  new Promise<void>((resolve) =>
    doc.addEventListener("focusout", () => requestAnimationFrame(() => resolve()), {
      once: true,
    }),
  );

const chat = (parent: HTMLElement) => {
  const conversation = area(parent, "conversation", 1);
  const composer = area(parent, "composer", 2);
  const send = document.createElement("button");
  send.setAttribute("aria-label", "Send message");
  send.textContent = "Send";
  composer.element.append(send);
  return { conversation, composer, send };
};

it.effect.each([
  { source: "side chat prompt", change: "removed" },
  { source: "side chat Send button", change: "disabled" },
  { source: "main Send button", change: "disabled" },
])(
  "keeps recovery from a $source that is $change in its own chat, as apps/web (#53781)",
  ({ source, change }) =>
    Effect.gen(function* () {
      const root = yield* Effect.acquireRelease(
        Effect.sync(() => document.body.appendChild(document.createElement("div"))),
        (element) => Effect.sync(() => element.remove()),
      );
      yield* Layer.build(WorkspaceFocus.layer);
      // The main chat comes first in DOM order; a side chat reuses its area names and labels.
      const main = chat(root.appendChild(document.createElement("div")));
      const pane = root.appendChild(document.createElement("div"));
      pane.setAttribute("data-side-chat-pane", "side-1");
      const side = chat(pane);
      const own = source.startsWith("main") ? main : side;
      const control = source.endsWith("prompt")
        ? own.conversation.element.appendChild(document.createElement("button"))
        : own.send;
      control.focus();
      const lost = recovered();
      if (change === "disabled") control.disabled = true;
      else control.remove();
      yield* Effect.promise(() => lost);
      expect(document.activeElement).toBe(own.composer.button);
    }),
);

it.effect("keeps focus in a side chat whose chat was deleted, as apps/web (#64745)", () =>
  Effect.gen(function* () {
    const root = yield* Effect.acquireRelease(
      Effect.sync(() => document.body.appendChild(document.createElement("div"))),
      (element) => Effect.sync(() => element.remove()),
    );
    yield* Layer.build(WorkspaceFocus.layer);
    const main = chat(root.appendChild(document.createElement("div")));
    const pane = root.appendChild(document.createElement("div"));
    pane.setAttribute("data-side-chat-pane", "side-1");
    const side = chat(pane.appendChild(document.createElement("div")));
    side.composer.button.focus();
    const lost = recovered();
    // The pane shows "This side chat was deleted." in place of its chat.
    pane.setAttribute("tabindex", "-1");
    side.composer.element.parentElement?.remove();
    yield* Effect.promise(() => lost);
    expect(document.activeElement).toBe(pane);
    expect(main.composer.element.contains(document.activeElement)).toBe(false);
  }),
);

it.effect(
  "F6 visits a side chat's areas in the panel's place in the cycle, as apps/web (#54299)",
  () =>
    Effect.gen(function* () {
      const root = yield* Effect.acquireRelease(
        Effect.sync(() => document.body.appendChild(document.createElement("div"))),
        (element) => Effect.sync(() => element.remove()),
      );
      const focus = yield* Layer.build(WorkspaceFocus.layer).pipe(
        Effect.map((context) => Context.get(context, WorkspaceFocus)),
      );
      const sidebar = area(root, "sidebar", 0);
      const conversation = area(root, "conversation", 1);
      const composer = area(root, "composer", 2);
      const panel = area(root, "panel", 4);
      const pane = panel.element.appendChild(document.createElement("div"));
      const sideConversation = area(pane, "conversation", 1);
      const sideComposer = area(pane, "composer", 2);
      const terminal = area(root, "terminal", 5);
      const cycle = [
        sidebar,
        conversation,
        composer,
        sideConversation,
        sideComposer,
        panel,
        terminal,
      ].map((entry) => entry.element);
      const focusedArea = () => document.activeElement?.closest("[data-workspace-area]");
      sidebar.button.focus();
      for (const expected of [...cycle.slice(1), sidebar.element]) {
        yield* focus.move(1);
        expect(focusedArea()).toBe(expected);
      }
      for (const expected of cycle.toReversed()) {
        yield* focus.move(-1);
        expect(focusedArea()).toBe(expected);
      }
    }),
);

it.effect(
  "recovers focus when a focused code block parsed in a pop-out is removed, as apps/web (#65791)",
  () =>
    Effect.gen(function* () {
      const root = yield* Effect.acquireRelease(
        Effect.sync(() => document.body.appendChild(document.createElement("div"))),
        (element) => Effect.sync(() => element.remove()),
      );
      // Markup parsed from HTML in a pop-out is made by the pop-out's window.
      const frame = yield* Effect.acquireRelease(
        Effect.sync(() => document.body.appendChild(document.createElement("iframe"))),
        (element) => Effect.sync(() => element.remove()),
      );
      yield* Layer.build(WorkspaceFocus.layer);
      const { conversation, composer } = chat(root);
      conversation.element.insertAdjacentHTML("beforeend", '<pre tabindex="0">const a = 1;</pre>');
      const code = conversation.element.querySelector("pre")!;
      const view = frame.contentWindow as Window & typeof globalThis;
      Object.setPrototypeOf(code, view.HTMLPreElement.prototype);
      code.focus();
      const lost = recovered();
      code.remove();
      yield* Effect.promise(() => lost);
      expect(document.activeElement).toBe(composer.button);
    }),
);

it.effect("recovers focus lost inside a thread pop-out's window, as apps/web (#65791)", () =>
  Effect.gen(function* () {
    const frame = yield* Effect.acquireRelease(
      Effect.sync(() => document.body.appendChild(document.createElement("iframe"))),
      (element) => Effect.sync(() => element.remove()),
    );
    const popout = frame.contentWindow!;
    yield* Effect.acquireRelease(
      Effect.sync(() => registerPopoutWindow(popout, "env:thread-1")),
      (unregister) => Effect.sync(unregister),
    );
    yield* Layer.build(WorkspaceFocus.layer);
    const doc = popout.document;
    const conversation = doc.body.appendChild(doc.createElement("div"));
    for (const [key, value] of Object.entries(workspaceAreaAttrs("conversation", 1)))
      conversation.setAttribute(key, value);
    const composer = doc.body.appendChild(doc.createElement("div"));
    for (const [key, value] of Object.entries(workspaceAreaAttrs("composer", 2)))
      composer.setAttribute(key, value);
    const composerButton = composer.appendChild(doc.createElement("button"));
    composerButton.textContent = "composer";
    const prompt = conversation.appendChild(doc.createElement("button"));
    prompt.textContent = "Allow";
    prompt.focus();
    const lost = recovered(doc);
    prompt.remove();
    yield* Effect.promise(() => lost);
    expect(doc.activeElement).toBe(composerButton);
  }),
);
