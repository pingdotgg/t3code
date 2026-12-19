import type { NodeViewRendererProps } from "@tiptap/core";
import { EnvironmentId, type EnvironmentMachineKind } from "@t3tools/contracts";
import { environmentContextRecord } from "@t3tools/shared/composerContextReferences";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { expect } from "vite-plus/test";
import { Laptop, Server, type IconNode } from "lucide";

import { LINUX_PATH } from "../../../lib/machineGlyphs.ts";
import "./promptEditor.css";
import { chipView, type ChipContext, type ChipEvent, type PromptEditorRecord } from "./chips.ts";

const record = environmentContextRecord(EnvironmentId.make("env-laptop"), "Laptop");

const drawn = (machine: EnvironmentMachineKind) => {
  const context: ChipContext = {
    state: () => ({
      skills: [],
      models: [],
      records: [{ contextId: record.contextId, title: null, previewUrl: null, machine }],
      locale: undefined,
    }),
    emit: () => undefined,
    citationStart: () => null,
    removeChip: () => undefined,
    isEditable: () => true,
    views: new Set(),
  };
  // A node view reads only the node's type name, attributes and size.
  const node = {
    type: { name: "composer-context-reference" },
    attrs: { kind: "environment", contextId: record.contextId, label: record.label },
    nodeSize: 1,
  };
  const props = { node, getPos: () => 0 } as unknown as NodeViewRendererProps;
  const dom = chipView(props, context).dom;
  if (!(dom instanceof HTMLElement)) throw new Error("chip view without an element");
  return dom.querySelector("svg");
};

it("a machine chip draws its machine kind's glyph, as apps/web's EnvironmentMachineIcon", () => {
  // Each lucide glyph is told apart by its shapes.
  const shapes = (svg: SVGElement | null) =>
    Array.from(svg?.children ?? [], (child) => child.getAttribute("d") ?? child.tagName);
  const lucideShapes = (node: IconNode) =>
    node.map(([tag, attrs]) => (typeof attrs.d === "string" ? attrs.d : tag));
  assert.deepStrictEqual(shapes(drawn("laptop")), lucideShapes(Laptop));
  assert.deepStrictEqual(shapes(drawn("server")), lucideShapes(Server));
  const linux = drawn("linux");
  assert.strictEqual(linux?.getAttribute("viewBox"), "-2 -2 28 28");
  assert.strictEqual(linux?.querySelector("path")?.getAttribute("d"), LINUX_PATH);
  assert.strictEqual(drawn("mac-mini")?.getAttribute("stroke-width"), "1.75");
});

const drawnFile = (
  file: Omit<PromptEditorRecord, "contextId" | "title" | "previewUrl">,
  kind = "file",
) => {
  const events: Array<ChipEvent> = [];
  const context: ChipContext = {
    state: () => ({
      skills: [],
      models: [],
      records: [{ contextId: "file-1", title: "logo.svg", previewUrl: null, ...file }],
      locale: undefined,
    }),
    emit: (event) => events.push(event),
    citationStart: () => null,
    removeChip: () => undefined,
    isEditable: () => true,
    views: new Set(),
  };
  const node = {
    type: { name: "composer-context-reference" },
    attrs: { kind, contextId: "file-1", label: "logo.svg" },
    nodeSize: 1,
  };
  const props = { node, getPos: () => 0 } as unknown as NodeViewRendererProps;
  const view = chipView(props, context);
  const dom = view.dom;
  const chip = dom instanceof HTMLElement ? dom.querySelector("button") : null;
  if (chip === null || !(dom instanceof HTMLElement)) throw new Error("file chip without a button");
  return { chip, events, dom, view };
};

it("a chip keeps the caret beside the text before it when it wraps, as apps/web (#56161)", () => {
  const { dom, view } = drawnFile({ size: "1 KB" });
  const editor = document.createElement("div");
  editor.className = "composer-tiptap";
  editor.append("Some words ", dom);
  document.body.append(editor);
  try {
    // An empty inline box ahead of the chip's own box holds the caret on the text's line.
    const spacer = () => getComputedStyle(dom, "::before");
    assert.strictEqual(getComputedStyle(dom).display, "inline");
    assert.strictEqual(spacer().display, "inline-block");
    assert.strictEqual(spacer().content, '""');
    // A selected chip keeps a single box for its highlight.
    view.selectNode?.();
    assert.strictEqual(spacer().content, "none");
  } finally {
    editor.remove();
  }
});

it("a file chip names the file where it sits in the text, without a thumbnail or its size", () => {
  const { chip, events } = drawnFile({ size: "1 KB" });
  assert.strictEqual(chip.textContent, "logo.svg");
  assert.strictEqual(chip.getAttribute("aria-label"), "File attachment, logo.svg, 1 KB");
  assert.isNull(chip.querySelector("img"));
  chip.click();
  assert.deepStrictEqual(events, [{ _tag: "PressedAttachment", contextId: "file-1" }]);
});

it("a failed file chip offers the retry and keeps its upload status", () => {
  const { chip } = drawnFile({ size: "1 KB", upload: "failed", uploadError: "offline" });
  assert.strictEqual(chip.getAttribute("aria-label"), "Retry upload for logo.svg, upload failed");
  assert.strictEqual(chip.dataset.state, "invalid");
});

it("a failed image chip keeps its upload status in its accessible label, as apps/web (#53713)", () => {
  const { chip } = drawnFile({ size: "1 KB", upload: "failed" }, "image");
  assert.strictEqual(
    chip.getAttribute("aria-label"),
    "Image attachment, logo.svg, 1 KB, upload failed",
  );
});

it.live("a pull request chip opens its pull request and asks for its card, as apps/web", () =>
  Effect.gen(function* () {
    const events: Array<string> = [];
    const pullRequest = {
      number: 142,
      title: "Port the web app",
      url: "https://github.com/pingdotgg/t3code/pull/142",
      headBranch: "t3code/port",
      baseBranch: "main",
      state: "merged" as const,
      isDraft: false,
    };
    const context: ChipContext = {
      state: () => ({
        skills: [],
        models: [],
        records: [{ contextId: "pr-142", title: null, previewUrl: null, pullRequest }],
        locale: undefined,
      }),
      emit: (event) => events.push(event._tag),
      citationStart: () => null,
      removeChip: () => undefined,
      isEditable: () => true,
      views: new Set(),
    };
    const node = {
      type: { name: "composer-context-reference" },
      attrs: { kind: "review-comment", contextId: "pr-142", label: "PR #142" },
      nodeSize: 1,
    };
    const props = { node, getPos: () => 0 } as unknown as NodeViewRendererProps;
    const dom = chipView(props, context).dom;
    if (!(dom instanceof HTMLElement)) throw new Error("chip view without an element");
    const chip = dom.querySelector("button");
    assert.strictEqual(
      chip?.getAttribute("aria-label"),
      "Open Merged pull request PR #142: Port the web app",
    );
    assert.include(chip?.className ?? "", "--context-chip-pr-merged");
    chip?.click();
    assert.deepStrictEqual(events, ["PressedPullRequest"]);
    chip?.dispatchEvent(new PointerEvent("pointerenter"));
    yield* Effect.promise(() =>
      expect.poll(() => events.at(-1), { timeout: 5_000 }).toBe("HoveredPullRequest"),
    );
    chip?.dispatchEvent(new PointerEvent("pointerleave"));
    assert.strictEqual(events.at(-1), "LeftPullRequest");
  }),
);

it.live(
  "a thread chip asks for its card instead of a title, and an unreadable one is invalid",
  () =>
    Effect.gen(function* () {
      const events: Array<string> = [];
      const context: ChipContext = {
        state: () => ({
          skills: [],
          models: [],
          records: [
            {
              contextId: "thread-ref",
              title: null,
              previewUrl: null,
              thread: {
                environmentId: "build-box",
                threadId: "thread-1",
                title: "Try Effect UI",
                unreadable: true,
              },
            },
          ],
          locale: undefined,
        }),
        emit: (event) => events.push(event._tag),
        citationStart: () => null,
        removeChip: () => undefined,
        isEditable: () => true,
        views: new Set(),
      };
      const node = {
        type: { name: "composer-context-reference" },
        attrs: { kind: "thread", contextId: "thread-ref", label: "Try Effect UI" },
        nodeSize: 1,
      };
      const props = { node, getPos: () => 0 } as unknown as NodeViewRendererProps;
      const dom = chipView(props, context).dom;
      const chip = dom instanceof HTMLElement ? dom.querySelector<HTMLElement>("[id]") : null;
      if (chip === null) throw new Error("thread chip without an anchor");
      assert.strictEqual(chip.title, "");
      assert.strictEqual(chip.dataset.state, "invalid");
      chip.dispatchEvent(new PointerEvent("pointerenter"));
      yield* Effect.promise(() =>
        expect.poll(() => events.at(-1), { timeout: 5_000 }).toBe("HoveredThread"),
      );
      chip.dispatchEvent(new PointerEvent("pointerleave"));
      assert.strictEqual(events.at(-1), "LeftThread");
    }),
);

it("a recording's chip is apps/web's voice note, which discards itself and keeps playing on redraw", () => {
  const events: Array<ChipEvent> = [];
  const removed: Array<number> = [];
  let previewUrl: string | null = null;
  let previewUnavailable = false;
  const context: ChipContext = {
    state: () => ({
      skills: [],
      models: [],
      records: [
        {
          contextId: "file-1",
          title: "Voice",
          previewUrl,
          previewUnavailable,
          size: "56 KB",
          voiceSeconds: 1.75,
        },
      ],
      locale: undefined,
    }),
    emit: (event) => events.push(event),
    citationStart: () => null,
    removeChip: (pos) => removed.push(pos),
    isEditable: () => true,
    views: new Set(),
  };
  const node = {
    type: { name: "composer-context-reference" },
    attrs: { kind: "file", contextId: "file-1", label: "Voice" },
    nodeSize: 1,
  };
  const props = { node, getPos: () => 4 } as unknown as NodeViewRendererProps;
  const dom = chipView(props, context).dom;
  if (!(dom instanceof HTMLElement)) throw new Error("chip view without an element");
  const note = dom.querySelector("t3-voice-note");
  if (note === null) throw new Error("no voice note");
  assert.strictEqual(note.getAttribute("seconds"), "1.75");
  assert.strictEqual(note.getAttribute("variant"), "draft");
  // An upload without a local copy asks for its URL once in view.
  note.dispatchEvent(new CustomEvent("requestedvoicesource"));
  assert.deepStrictEqual(events, [{ _tag: "RequestedVoiceSource", contextId: "file-1" }]);
  // A URL that can't be minted reads Unavailable at once, as apps/web's.
  previewUnavailable = true;
  for (const view of context.views) view.refresh();
  assert.strictEqual(note.getAttribute("unavailable"), "true");
  previewUnavailable = false;
  previewUrl = "blob:http://localhost/voice";
  for (const view of context.views) view.refresh();
  assert.strictEqual(dom.querySelector("t3-voice-note"), note);
  assert.strictEqual(note.getAttribute("src"), previewUrl);
  note.dispatchEvent(new CustomEvent("requestedvoiceopen"));
  assert.deepStrictEqual(events.at(-1), { _tag: "PressedAttachment", contextId: "file-1" });
  note.dispatchEvent(new CustomEvent("requestedvoiceremove"));
  assert.deepStrictEqual(removed, [4]);
});
