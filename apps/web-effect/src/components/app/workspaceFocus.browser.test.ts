import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { vi } from "vite-plus/test";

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
      if (change === "disabled") control.disabled = true;
      else control.remove();
      yield* Effect.promise(() =>
        vi.waitFor(() => expect(document.activeElement).toBe(own.composer.button)),
      );
    }),
);
