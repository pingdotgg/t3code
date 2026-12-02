import {
  ASSISTANT_CITATION_MAX_COMMENT_LENGTH,
  type AssistantCitation,
  EnvironmentId,
  MessageId,
  ThreadId,
} from "@t3tools/contracts";
import { useRef, useState, type ReactNode } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type { AssistantCitationSourceAnchor } from "~/lib/assistantTextSelection";
import "~/index.css";
import { act, render } from "../../../test/render";
import { chooseAudioDestination, chooseTranscriptCleanup } from "../../speech/voiceConsent";

const mocks = vi.hoisted(() => ({
  observeSource: vi.fn(),
  dispose: vi.fn(),
  transcribeCalls: 0,
  transcript: null as Promise<string> | null,
}));
const environment = vi.hoisted(() => ({
  environmentId: "environment",
  serverConfig: {
    environment: { capabilities: { voiceTranscription: true, cloudVoiceTranscription: false } },
  },
}));
const preparedConnection = vi.hoisted(() => ({
  environmentId: "environment",
  label: "environment",
}));
vi.mock(import("../../state/session"), async (importOriginal) => ({
  ...(await importOriginal()),
  useEnvironmentScope: () => true,
  usePreparedConnection: ((environmentId: string | null) =>
    environmentId === preparedConnection.environmentId
      ? Option.some(preparedConnection)
      : Option.none()) as never,
}));
vi.mock(import("../../state/environments"), async (importOriginal) => ({
  ...(await importOriginal()),
  useEnvironment: ((environmentId: string | null) =>
    environmentId === environment.environmentId ? environment : null) as never,
}));
vi.mock(import("../../speech/runEnvironmentSpeech"), () => ({
  runEnvironmentSpeech: Effect.runPromise as never,
}));
vi.mock(import("@t3tools/client-runtime/voice-input"), async (importOriginal) => ({
  ...(await importOriginal()),
  getEnvironmentSpeechStatus: (() =>
    Effect.succeed({
      supported: true,
      state: "ready",
      modelId: "test-model",
      model: "Test",
      size: 1,
      supportsStreaming: false,
      supportsTranslation: false,
      acceleration: "auto",
      benchmarkTier: "accelerated",
      modelUnloadTimeout: "min_15",
      gpuDevices: [],
    })) as never,
}));
vi.mock(import("../../speech/browserVoiceInput"), () => ({
  createAppleSpeechVoiceInputPlatform: vi.fn() as never,
  createBrowserVoiceInputPlatform: (() => ({
    recorder: {
      uri: "blob:recording",
      prepareToRecordAsync: async () => {},
      record() {},
      stop: async () => {},
    },
    transcriber: {
      prepare: async () => ({
        locale: "en",
        transcribe: async () => {
          mocks.transcribeCalls += 1;
          return mocks.transcript ?? "dictated comment";
        },
      }),
    },
    cancelRecording() {},
    deleteRecording() {},
  })) as never,
}));
vi.mock(import("./AssistantCitationSource"), async (importOriginal) => ({
  ...(await importOriginal()),
  observeAssistantCitationCommentSource: mocks.observeSource,
}));
vi.mock(import("@tanstack/react-router"), async (importOriginal) => ({
  ...(await importOriginal()),
  useNavigate: () => vi.fn(),
  Link: (({ children }: { children: ReactNode }) => <a>{children}</a>) as never,
}));

import { AssistantCitationChip } from "./AssistantCitationChip";
import { ignoresComposerDrag } from "./composerEventScope";
import { COMPOSER_MENTION_DRAG_TYPE, makeComposerMentionDragHandlers } from "./composerMentionDrag";
import {
  dropThreadContext,
  threadContextDropTargetProps,
  useThreadContextDrop,
} from "./threadContextDrag";
import { workspaceFileDropTargetProps } from "./workspaceFileDrop";

const citation = {
  version: 1 as const,
  environmentId: EnvironmentId.make("environment"),
  threadId: ThreadId.make("thread"),
  messageId: MessageId.make("source"),
  text: "hello",
  start: 0,
  end: 5,
  prefix: "",
  suffix: "",
};

// The mocked source observer is shared, so every test starts by resetting it.
function setup() {
  mocks.observeSource.mockReset().mockReturnValue(mocks.dispose);
  mocks.dispose.mockClear();
  const source = document.createElement("p");
  source.textContent = "hello";
  document.body.append(source);
  const range = document.createRange();
  range.selectNodeContents(source);
  const sourceAnchor = { source, range, viewport: document.body } as AssistantCitationSourceAnchor;
  return { sourceAnchor, [Symbol.dispose]: () => source.remove() };
}

function useDictation() {
  chooseAudioDestination({ kind: "environment", environmentId: citation.environmentId });
  chooseTranscriptCleanup(false);
  mocks.transcribeCalls = 0;
  mocks.transcript = null;
}

function mount(
  sourceAnchor: AssistantCitationSourceAnchor | undefined,
  onSave: () => boolean,
  chipCitation: AssistantCitation = citation,
) {
  function Composer() {
    const [open, setOpen] = useState(true);
    return (
      <AssistantCitationChip
        citation={chipCitation}
        commentEditor={{ open, sourceAnchor, onOpenChange: setOpen, onSave }}
      />
    );
  }
  return render(
    <>
      <Composer />
      <button type="button">Outside</button>
    </>,
  );
}

const textarea = () =>
  document.querySelector<HTMLTextAreaElement>('textarea[aria-label="Comment on selected text"]');

async function typeComment(value: string) {
  const input = textarea()!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
      input,
      value,
    );
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function removeSource() {
  const { onUnavailable } = mocks.observeSource.mock.lastCall![0];
  await act(async () => onUnavailable());
}

async function clickButton(label: string) {
  const button = [...document.querySelectorAll("button")].find(
    (element) => element.textContent?.trim() === label,
  );
  expect(button, `button ${label}`).toBeDefined();
  await act(async () => button!.click());
}

describe("citation comment source disappearance", () => {
  it("preserves an over-length draft at the composer until it can be shortened and saved", async () => {
    using source = setup();
    const onSave = vi.fn(() => true);
    await using _screen = await mount(source.sourceAnchor, onSave);
    const draft = "x".repeat(ASSISTANT_CITATION_MAX_COMMENT_LENGTH + 1);
    await typeComment(draft);
    await removeSource();

    expect(textarea()?.value).toBe(draft);
    expect(textarea()?.getAttribute("aria-invalid")).toBe("true");
    expect(onSave).not.toHaveBeenCalled();
    expect(mocks.dispose).toHaveBeenCalled();
    expect(mocks.observeSource).toHaveBeenCalledTimes(1);

    await typeComment("shortened comment");
    await clickButton("Save");
    expect(onSave).toHaveBeenCalledWith("shortened comment");
    expect(textarea()).toBeNull();
  });

  it("keeps a draft open and unsaved when the cited row unmounts mid-typing", async () => {
    using source = setup();
    const onSave = vi.fn(() => true);
    await using _screen = await mount(source.sourceAnchor, onSave);
    await typeComment("if it's a good bug rep");
    await removeSource();

    expect(onSave).not.toHaveBeenCalled();
    expect(textarea()?.value).toBe("if it's a good bug rep");

    await typeComment("if it's a good bug report");
    await clickButton("Save");
    expect(onSave).toHaveBeenCalledExactlyOnceWith("if it's a good bug report");
  });

  it("preserves a rejected save and allows a later retry", async () => {
    using source = setup();
    const onSave = vi.fn(() => false);
    await using _screen = await mount(source.sourceAnchor, onSave);
    await typeComment("keep this draft");
    await removeSource();
    await clickButton("Save");

    expect(onSave).toHaveBeenCalledWith("keep this draft");
    expect(textarea()?.value).toBe("keep this draft");
    onSave.mockReturnValue(true);
    await clickButton("Save");
    expect(onSave).toHaveBeenLastCalledWith("keep this draft");
    expect(textarea()).toBeNull();
  });
});

describe("citation comment caret", () => {
  it("opens a saved comment with the caret after its end, scrolled into view", async () => {
    using _source = setup();
    const comment = `${"line\n".repeat(40)}end`;
    await using _screen = await mount(
      undefined,
      vi.fn(() => true),
      { ...citation, comment },
    );
    await vi.waitFor(() => expect(document.activeElement).toBe(textarea()));
    const input = textarea()!;

    expect(input.scrollHeight).toBeGreaterThan(input.clientHeight);
    expect(input.scrollTop).toBe(input.scrollHeight - input.clientHeight);
    await userEvent.keyboard("!");
    expect(input.value).toBe(`${comment}!`);
  });

  it("saves with Tab then Enter after typing a comment", async () => {
    using _source = setup();
    const onSave = vi.fn(() => true);
    await using _screen = await mount(undefined, onSave);
    await vi.waitFor(() => expect(document.activeElement).toBe(textarea()));

    await userEvent.keyboard("agreed");
    await userEvent.keyboard("{Tab}");
    await userEvent.keyboard("{Enter}");

    expect(onSave).toHaveBeenCalledWith("agreed");
  });
});

describe("citation comment popup position", () => {
  it("opens at its anchor instead of sliding in from the window corner", async () => {
    using source = setup();
    await using _screen = await mount(
      source.sourceAnchor,
      vi.fn(() => true),
    );
    const positioner = () =>
      document.querySelector<HTMLElement>('[data-slot="popover-positioner"]');
    await vi.waitFor(() => expect(positioner()?.style.opacity).not.toBe("0"));

    const moves = positioner()!
      .getAnimations()
      .filter(
        (animation) =>
          animation instanceof CSSTransition &&
          ["transform", "top", "left"].includes(animation.transitionProperty),
      );
    expect(moves).toEqual([]);
  });

  it("stays on screen when the cited text ends in a code block's hidden overflow", async () => {
    using _source = setup();
    const message = document.createElement("div");
    message.className = "chat-markdown";
    message.style.width = "240px";
    const pre = document.createElement("pre");
    const code = document.createElement("code");
    // Highlighted code is split into token spans, so the range's last client rect
    // covers only the final token, wholly inside the hidden overflow.
    for (let index = 0; index < 40; index += 1) {
      const token = document.createElement("span");
      token.textContent = `token${index} `;
      code.append(token);
    }
    pre.append(code);
    message.append(pre);
    document.body.prepend(message);
    using _message = { [Symbol.dispose]: () => message.remove() };
    const range = document.createRange();
    range.selectNodeContents(code);
    const rects = range.getClientRects();
    expect(rects.item(rects.length - 1)!.left).toBeGreaterThan(window.innerWidth);
    const sourceAnchor = {
      source: message,
      range,
      viewport: document.body,
    } as AssistantCitationSourceAnchor;

    await using _screen = await mount(
      sourceAnchor,
      vi.fn(() => true),
    );
    const popup = () => document.querySelector<HTMLElement>('[data-slot="popover-popup"]');
    await vi.waitFor(() => expect(popup()?.getBoundingClientRect().width).toBeGreaterThan(0));
    // Typing scrolls ancestors to reveal the caret, which shifts the whole app
    // sideways when the box is off screen.
    await userEvent.keyboard("note");

    expect(textarea()?.value).toBe("note");
    expect(document.scrollingElement?.scrollLeft).toBe(0);
    expect(document.body.scrollLeft).toBe(0);
    const rect = popup()!.getBoundingClientRect();
    expect(rect.left).toBeGreaterThanOrEqual(0);
    expect(rect.right).toBeLessThanOrEqual(window.innerWidth);
  });
});

describe("citation comment drops", () => {
  // Pressing a sidebar row to drag it moves focus there before any pointer movement.
  async function pressOutside() {
    const outside = page.getByRole("button", { name: "Outside" }).element() as HTMLButtonElement;
    await act(async () => {
      outside.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, isPrimary: true }));
      outside.focus();
    });
  }

  async function mountThreadComposer() {
    const events: Array<string> = [];
    const onSave = vi.fn((comment: string) => {
      events.push(`save ${comment}`);
      return true;
    });
    function Composer() {
      const [open, setOpen] = useState(true);
      const formRef = useRef<HTMLFormElement>(null);
      useThreadContextDrop(formRef, citation.environmentId, "draft", (refs) => {
        events.push(...refs.map((ref) => `thread ${ref.threadId}`));
      });
      return (
        <form ref={formRef} {...threadContextDropTargetProps()}>
          <AssistantCitationChip
            citation={citation}
            commentEditor={{
              open,
              onOpenChange: setOpen,
              onSave,
              onRestoreFocus: () => events.push("restore focus"),
            }}
          />
          <span>Composer text</span>
        </form>
      );
    }
    const screen = await render(
      <>
        <Composer />
        <button type="button">Outside</button>
      </>,
    );
    return { screen, events };
  }

  async function dropThreadOn(element: Element) {
    const bounds = element.getBoundingClientRect();
    let dropped = false;
    await act(async () => {
      dropped = dropThreadContext(
        { x: bounds.left + bounds.width / 2, y: bounds.top + bounds.height / 2 },
        [{ environmentId: citation.environmentId, threadId: ThreadId.make("dropped") }],
      );
    });
    return dropped;
  }

  it("keeps the box open through a held press and hands a dropped thread to its composer", async () => {
    using _source = setup();
    const { screen, events } = await mountThreadComposer();
    await using _screen = screen;
    await typeComment("compare with");

    await pressOutside();
    const box = textarea();
    expect(box, "comment box during the press").not.toBeNull();

    expect(await dropThreadOn(box!)).toBe(true);
    await act(async () => {
      window.dispatchEvent(new PointerEvent("pointerup", { isPrimary: true }));
    });
    expect(events).toEqual(["save compare with", "restore focus", "thread dropped"]);
    await vi.waitFor(() => expect(textarea()).toBeNull());
  });

  it("saves the comment before a thread dropped beside the box reaches the composer", async () => {
    using _source = setup();
    const { screen, events } = await mountThreadComposer();
    await using _screen = screen;
    await typeComment("compare with");

    await pressOutside();
    expect(textarea(), "comment box during the press").not.toBeNull();
    expect(await dropThreadOn(page.getByText("Composer text").element())).toBe(true);

    expect(events).toEqual(["save compare with", "thread dropped"]);
    await vi.waitFor(() => expect(textarea()).toBeNull());
  });

  it("leaves a text drop to the comment box", async () => {
    using _source = setup();
    const onSave = vi.fn(() => true);
    await using _screen = await mount(undefined, onSave);
    await typeComment("compare with");

    const dataTransfer = new DataTransfer();
    dataTransfer.setData("text/plain", "quoted words");
    const drop = new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer });
    await act(async () => {
      textarea()!.dispatchEvent(drop);
    });

    expect(drop.defaultPrevented).toBe(false);
    expect(onSave).not.toHaveBeenCalled();
    expect(textarea()).not.toBeNull();
  });

  async function mountDropComposer() {
    const events: Array<string> = [];
    const onSave = vi.fn((comment: string) => {
      events.push(`save ${comment}`);
      return true;
    });
    function Composer() {
      const [open, setOpen] = useState(true);
      return (
        <div
          {...threadContextDropTargetProps()}
          onDrop={(event) => {
            const dropped =
              event.dataTransfer.files[0]?.name ??
              event.dataTransfer.getData(COMPOSER_MENTION_DRAG_TYPE);
            if (!dropped) return;
            event.preventDefault();
            events.push(`drop ${dropped}`);
          }}
        >
          <AssistantCitationChip
            citation={citation}
            commentEditor={{ open, onOpenChange: setOpen, onSave }}
          />
        </div>
      );
    }
    const screen = await render(
      <>
        <Composer />
        <button type="button">Outside</button>
      </>,
    );
    return { screen, events };
  }

  function dropOnBox(fill: (dataTransfer: DataTransfer) => void) {
    const dataTransfer = new DataTransfer();
    fill(dataTransfer);
    const drop = new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer });
    textarea()!.dispatchEvent(drop);
    return drop;
  }

  // A native drag cancels the press's pointer stream and ends with dragend instead of pointerup.
  async function startNativeDrag() {
    await pressOutside();
    await act(async () => {
      window.dispatchEvent(new PointerEvent("pointercancel", { isPrimary: true }));
    });
  }

  async function endNativeDrag() {
    await act(async () => {
      window.dispatchEvent(new DragEvent("dragend"));
    });
  }

  it("saves the comment before handing a dropped file to its composer", async () => {
    using _source = setup();
    const { screen, events } = await mountDropComposer();
    await using _screen = screen;
    await typeComment("compare with");

    await act(async () => {
      dropOnBox((data) => data.items.add(new File(["notes"], "notes.txt", { type: "text/plain" })));
    });

    expect(events).toEqual(["save compare with", "drop notes.txt"]);
    await vi.waitFor(() => expect(textarea()).toBeNull());
  });

  it("hands a file-tree drag dropped on the box to its composer once", async () => {
    using _source = setup();
    const { screen, events } = await mountDropComposer();
    await using _screen = screen;
    await typeComment("compare with");

    await startNativeDrag();
    expect(textarea(), "comment box during the drag").not.toBeNull();
    await act(async () => {
      dropOnBox((data) => data.setData(COMPOSER_MENTION_DRAG_TYPE, "README.md"));
    });
    await endNativeDrag();

    expect(events).toEqual(["save compare with", "drop README.md"]);
    await vi.waitFor(() => expect(textarea()).toBeNull());
  });

  it("saves and closes when a held drag ends without a drop", async () => {
    using _source = setup();
    const { screen, events } = await mountDropComposer();
    await using _screen = screen;
    await typeComment("compare with");

    await startNativeDrag();
    expect(textarea(), "comment box during the drag").not.toBeNull();
    await endNativeDrag();

    expect(events).toEqual(["save compare with"]);
    await vi.waitFor(() => expect(textarea()).toBeNull());
  });

  it("keeps the box open for text dragged into it from the page", async () => {
    using _source = setup();
    const { screen, events } = await mountDropComposer();
    await using _screen = screen;
    await typeComment("compare with");

    await startNativeDrag();
    let drop: DragEvent | undefined;
    await act(async () => {
      drop = dropOnBox((data) => data.setData("text/plain", "quoted words"));
    });
    await endNativeDrag();

    expect(drop?.defaultPrevented).toBe(false);
    expect(events).toEqual([]);
    expect(textarea()).not.toBeNull();
  });

  it("stays open when a press returns to the box after a cancelled press", async () => {
    using _source = setup();
    const { screen, events } = await mountDropComposer();
    await using _screen = screen;
    await typeComment("compare with");

    await startNativeDrag();
    const box = textarea()!;
    await act(async () => {
      box.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, isPrimary: true }));
      box.focus();
      box.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, isPrimary: true }));
    });

    expect(events).toEqual([]);
    expect(textarea()).not.toBeNull();
  });

  it("saves on release when Escape cancels a held drag", async () => {
    using _source = setup();
    const onSave = vi.fn(() => true);
    await using _screen = await mount(undefined, onSave);
    await typeComment("compare with");

    await pressOutside();
    await userEvent.keyboard("{Escape}");
    expect(textarea(), "comment box after Escape").not.toBeNull();
    await act(async () => {
      window.dispatchEvent(new PointerEvent("pointerup", { isPrimary: true }));
    });

    expect(onSave).toHaveBeenCalledWith("compare with");
    await vi.waitFor(() => expect(textarea()).toBeNull());
  });

  it("holds a drop in the chat pane while the box cannot close and lets other drops pass", async () => {
    using _source = setup();
    function Pane() {
      const [open, setOpen] = useState(true);
      return (
        <div {...workspaceFileDropTargetProps}>
          <p>Timeline</p>
          <form {...threadContextDropTargetProps()}>
            <AssistantCitationChip
              citation={citation}
              commentEditor={{ open, onOpenChange: setOpen, onSave: () => false }}
            />
          </form>
        </div>
      );
    }
    await using _screen = await render(
      <>
        <Pane />
        <button type="button">Outside</button>
      </>,
    );
    await typeComment("compare with");

    const fileDrop = (target: Element) => {
      const dataTransfer = new DataTransfer();
      dataTransfer.items.add(new File(["notes"], "notes.txt", { type: "text/plain" }));
      const drop = new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer });
      target.dispatchEvent(drop);
      return drop;
    };
    const outside = page.getByRole("button", { name: "Outside" }).element();
    let onBox: DragEvent | undefined;
    let onTimeline: DragEvent | undefined;
    let elsewhere: DragEvent | undefined;
    await act(async () => {
      onBox = fileDrop(textarea()!);
      onTimeline = fileDrop(page.getByText("Timeline").element());
      elsewhere = fileDrop(outside);
    });

    expect(onBox?.defaultPrevented).toBe(true);
    expect(onTimeline?.defaultPrevented).toBe(true);
    expect(elsewhere?.defaultPrevented).toBe(false);
    expect(textarea()).not.toBeNull();
  });

  it("lets a file-tree drag over the box reach the composer's drag handlers", async () => {
    using _source = setup();
    const highlights: Array<boolean> = [];
    // Wired like ChatComposer's form, whose capture handlers skip its floating layers.
    const handlers = makeComposerMentionDragHandlers({
      insertMentionAtEnd: () => true,
      insertPullRequestAtEnd: () => true,
      setDragActive: (active) => highlights.push(active),
      onInsertRejected: () => {},
    });
    function Composer() {
      const [open, setOpen] = useState(true);
      return (
        <form
          onDragOverCapture={(event) => {
            if (ignoresComposerDrag(event.target)) return;
            handlers.onDragOver(event);
          }}
        >
          <AssistantCitationChip
            citation={citation}
            commentEditor={{ open, onOpenChange: setOpen, onSave: () => true }}
          />
        </form>
      );
    }
    await using _screen = await render(<Composer />);
    const box = page.getByRole("dialog", { name: "Edit citation comment" }).element();

    const dataTransfer = new DataTransfer();
    dataTransfer.setData(COMPOSER_MENTION_DRAG_TYPE, "README.md");
    const dragOver = new DragEvent("dragover", { bubbles: true, cancelable: true, dataTransfer });
    await act(async () => {
      box.dispatchEvent(dragOver);
    });

    expect(dragOver.defaultPrevented, "drop allowed over the box's padding").toBe(true);
    expect(highlights).toEqual([true]);
  });

  it("saves and closes at once when Tab leaves the box without a press", async () => {
    using _source = setup();
    const onSave = vi.fn(() => true);
    await using _screen = await mount(undefined, onSave);
    await typeComment("compare with");

    await userEvent.keyboard("{Tab}");
    await expect.element(page.getByRole("button", { name: "Save" })).toHaveFocus();
    await userEvent.keyboard("{Tab}");

    await vi.waitFor(() => expect(textarea()).toBeNull());
    expect(onSave).toHaveBeenCalledWith("compare with");
  });

  it("saves and closes at once when a right-click moves focus out", async () => {
    using _source = setup();
    const onSave = vi.fn(() => true);
    await using _screen = await mount(undefined, onSave);
    await typeComment("compare with");

    const outside = page.getByRole("button", { name: "Outside" }).element() as HTMLButtonElement;
    await act(async () => {
      outside.dispatchEvent(
        new PointerEvent("pointerdown", { bubbles: true, isPrimary: true, button: 2 }),
      );
      outside.focus();
    });

    await vi.waitFor(() => expect(textarea()).toBeNull());
    expect(onSave).toHaveBeenCalledWith("compare with");
  });

  it("discards and closes at once on Escape without a press", async () => {
    using _source = setup();
    const onSave = vi.fn(() => true);
    await using _screen = await mount(undefined, onSave);
    await typeComment("compare with");

    await userEvent.keyboard("{Escape}");

    expect(onSave).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(textarea()).toBeNull());
  });

  it("saves and closes when a held press outside is released", async () => {
    using _source = setup();
    const onSave = vi.fn(() => true);
    await using _screen = await mount(undefined, onSave);
    await typeComment("compare with");

    await pressOutside();
    expect(textarea()).not.toBeNull();
    await act(async () => {
      window.dispatchEvent(new PointerEvent("pointerup", { isPrimary: true }));
    });

    expect(onSave).toHaveBeenCalledWith("compare with");
    await vi.waitFor(() => expect(textarea()).toBeNull());
  });
});

describe("citation comment dictation", () => {
  async function startDictation(onSave: () => boolean) {
    using _source = setup();
    useDictation();
    const screen = await mount(undefined, onSave);
    await page.getByRole("button", { name: "Start voice input" }).click();
    await expect.element(page.getByRole("button", { name: "Finish voice input" })).toBeVisible();
    return screen;
  }

  it("keeps the dictation when the box is clicked away while recording", async () => {
    const onSave = vi.fn(() => true);
    await using _screen = await startDictation(onSave);

    await page.getByRole("button", { name: "Outside" }).click();

    await vi.waitFor(() => expect(onSave).toHaveBeenCalledWith("dictated comment"));
  });

  it("keeps the dictation when the box is clicked away while transcribing", async () => {
    const onSave = vi.fn(() => true);
    await using _screen = await startDictation(onSave);
    let finish!: (text: string) => void;
    mocks.transcript = new Promise((resolve) => (finish = resolve));
    await page.getByRole("button", { name: "Finish voice input" }).click();
    await vi.waitFor(() => expect(mocks.transcribeCalls).toBe(1));

    await page.getByRole("button", { name: "Outside" }).click();
    finish("dictated comment");

    await vi.waitFor(() => expect(onSave).toHaveBeenCalledWith("dictated comment"));
  });
});
