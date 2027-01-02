import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { assert, it } from "@effect/vitest";
import { userEvent } from "vite-plus/test/browser";

import { createPromptEditor, type PromptEditorEvent, type PromptEditorState } from "./core.ts";

const stateFor = (draftKey: string, value: string): PromptEditorState => ({
  draftKey,
  value,
  cursor: value.length,
  editSeq: 0,
  disabled: false,
  richText: true,
  skills: [],
  models: [],
  records: [],
  openCitationStart: null,
  locale: undefined,
  attributes: { "aria-label": "Message" },
  pasteAttachLimit: null,
  copyContext: { environmentId: EnvironmentId.make("env"), threadId: null, records: [] },
  appFormattingChords: [],
  secretPaste: { store: false, requestScope: null },
  codeLanguage: null,
});

const undoKeys = navigator.platform.includes("Mac") ? "{Meta>}z{/Meta}" : "{Control>}z{/Control}";

const mounted = (draftKey: string, value: string) => {
  const host = document.createElement("div");
  document.body.append(host);
  let lastReport = 0;
  let lastEdited: Extract<PromptEditorEvent, { _tag: "Edited" }> | null = null;
  const controller = createPromptEditor(
    host,
    stateFor(draftKey, value),
    (event: PromptEditorEvent) => {
      if (event._tag !== "Edited") return;
      lastReport = event.seq;
      lastEdited = event;
    },
  );
  return {
    controller,
    /** The number of the editor's last edit report, which a composer render carries back. */
    lastReport: () => lastReport,
    lastEdited: () => lastEdited,
    type: async (text: string) => {
      controller.focusAt(null);
      await userEvent.keyboard(text);
    },
    // Typing groups into undo steps by time, so a slow keystroke can split a word across steps.
    undoAll: async () => {
      controller.focusAt(null);
      for (let previous = null as string | null; previous !== controller.current().value;) {
        previous = controller.current().value;
        await userEvent.keyboard(undoKeys);
      }
    },
    remove: () => {
      controller.destroy();
      host.remove();
    },
  };
};

it("undo survives switching to another thread's draft and back, as apps/web (#54197)", async () => {
  const editor = mounted("thread-a-54197", "");
  try {
    await editor.type("first");
    editor.controller.update(stateFor("thread-b-54197", ""));
    await editor.type("other");
    editor.controller.update(stateFor("thread-a-54197", "first"));
    await editor.undoAll();
    assert.strictEqual(editor.controller.current().value, "");
    // The other thread's typing stayed in its own history.
    editor.controller.update(stateFor("thread-b-54197", "other"));
    await editor.undoAll();
    assert.strictEqual(editor.controller.current().value, "");
  } finally {
    editor.remove();
  }
});

it("undo survives the composer remounting for the same draft, as apps/web (#54197)", async () => {
  const first = mounted("thread-c-54197", "");
  await first.type("kept");
  first.remove();
  const second = mounted("thread-c-54197", "kept");
  try {
    await second.undoAll();
    assert.strictEqual(second.controller.current().value, "");
  } finally {
    second.remove();
  }
});

it("a draft changed while away starts a fresh history", async () => {
  const first = mounted("thread-d-54197", "");
  await first.type("draft");
  first.remove();
  const second = mounted("thread-d-54197", "sent elsewhere");
  try {
    await second.undoAll();
    assert.strictEqual(second.controller.current().value, "sent elsewhere");
  } finally {
    second.remove();
  }
});

it("an unfocused composer ignores the page's shared undo, as apps/web", async () => {
  const editor = mounted("thread-d-undo", "");
  const other = document.createElement("input");
  document.body.append(other);
  try {
    await editor.type("draft");
    other.focus();
    const dom = document.querySelector("[contenteditable]");
    const undo = new InputEvent("beforeinput", {
      inputType: "historyUndo",
      bubbles: true,
      cancelable: true,
    });
    dom?.dispatchEvent(undo);
    assert.isTrue(undo.defaultPrevented);
    assert.strictEqual(editor.controller.current().value, "draft");
  } finally {
    other.remove();
    editor.remove();
  }
});

it("shows the composer's rewrite of the draft to a value the editor reported before", async () => {
  const editor = mounted("thread-e-rewrite", "");
  try {
    await editor.type("a");
    const first = editor.lastReport();
    await editor.type("b");
    // A late echo of the first key leaves the second one in place.
    editor.controller.update({ ...stateFor("thread-e-rewrite", "a"), editSeq: first });
    assert.strictEqual(editor.controller.current().value, "ab");
    // The composer took both keys, then put the draft back to "a", as an undo from elsewhere does.
    editor.controller.update({
      ...stateFor("thread-e-rewrite", "a"),
      editSeq: editor.lastReport(),
    });
    assert.strictEqual(editor.controller.current().value, "a");
  } finally {
    editor.remove();
  }
});

it("a draft opened again keeps its caret and selection, as apps/web (#69113)", async () => {
  const first = mounted("thread-f-69113", "");
  await first.type("hello world");
  await userEvent.keyboard("{ArrowLeft}{ArrowLeft}{Shift>}{ArrowLeft}{ArrowLeft}{/Shift}");
  assert.strictEqual(document.getSelection()?.toString(), "or");
  first.remove();
  // The composer opens the draft at its saved caret; the editor brings the selection back.
  const host = document.createElement("div");
  document.body.append(host);
  const second = createPromptEditor(
    host,
    { ...stateFor("thread-f-69113", "hello world"), cursor: 7 },
    () => {},
  );
  try {
    second.focusAt(7);
    assert.strictEqual(second.current().cursor, 7);
    assert.strictEqual(document.getSelection()?.toString(), "or");
  } finally {
    second.destroy();
    host.remove();
  }
});

it("redo with Caps Lock on and nothing to redo keeps the last edit, as apps/web (#69652)", async () => {
  const editor = mounted("thread-f-redo", "");
  const mac = navigator.platform.includes("Mac");
  try {
    await editor.type("kept");
    // Caps Lock turns Shift+Z into a lowercase z.
    document.querySelector("[contenteditable]")?.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "z",
        code: "KeyZ",
        shiftKey: true,
        metaKey: mac,
        ctrlKey: !mac,
        bubbles: true,
        cancelable: true,
      }),
    );
    assert.strictEqual(editor.controller.current().value, "kept");
  } finally {
    editor.remove();
  }
});

it("reports Select All over a draft led by a heading as the whole draft, as apps/web (#60865)", async () => {
  const editor = mounted("thread-g-select-all", "# Plan");
  const selectAll = navigator.platform.includes("Mac")
    ? "{Meta>}a{/Meta}"
    : "{Control>}a{/Control}";
  try {
    editor.controller.focusAt(null);
    await userEvent.keyboard(selectAll);
    assert.strictEqual(editor.lastEdited()?.selectsAll, true);
  } finally {
    editor.remove();
  }
});

it("Delete at the end keeps the draft's last blank line, as apps/web (#70435)", async () => {
  const editor = mounted("thread-delete-70435", "");
  try {
    await editor.type("hello{Enter}{Enter}");
    const before = editor.controller.current().value;
    await userEvent.keyboard("{Delete}");
    assert.strictEqual(editor.controller.current().value, before);
  } finally {
    editor.remove();
  }
});
