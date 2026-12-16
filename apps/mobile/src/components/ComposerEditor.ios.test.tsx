import { RegistryContext } from "@effect/atom-react";
import {
  act,
  createRef,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  type ReactNode,
  type Ref,
} from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { serializeAssistantCitation } from "@t3tools/shared/assistantCitations";
import { insertAssistantQuote } from "../state/insert-assistant-quote";
import { mobileResponseContext } from "../lib/assistantCitations";

interface NativeEvent {
  readonly value: string;
  readonly selection: { readonly start: number; readonly end: number };
  readonly eventCount: number;
  readonly resetGeneration: number;
}

interface NativeProps {
  readonly ref?: Ref<unknown>;
  readonly controlledDocumentJson: string;
  readonly onComposerChange: (event: { readonly nativeEvent: NativeEvent }) => void;
  readonly onComposerContextPress: (event: {
    readonly nativeEvent: { readonly source: string; readonly start: number; readonly end: number };
  }) => void;
}

// Mirrors the iOS editor's revision and reset bookkeeping (T3ComposerEditorView.setControlledDocumentJson).
const native = vi.hoisted(() => ({
  text: "",
  eventCount: 0,
  resetGeneration: 0,
  pasteEventCount: 0,
  mounts: 0,
  props: null as NativeProps | null,
  deliver: null as ((event: NativeEvent) => void) | null,
}));

function NativeView({ ref, ...props }: NativeProps) {
  const propsRef = useRef(props);
  useLayoutEffect(() => {
    Object.assign(native, { text: "", eventCount: 0, resetGeneration: 0, pasteEventCount: 0 });
    native.mounts += 1;
  }, []);
  useImperativeHandle(ref, () => ({
    readState: async () => ({
      value: native.text,
      selection: { start: native.text.length, end: native.text.length },
      eventCount: native.eventCount,
      resetGeneration: native.resetGeneration,
      pasteEventCount: native.pasteEventCount,
    }),
  }));
  useLayoutEffect(() => {
    propsRef.current = props;
    native.props = props;
    native.deliver = (event) => propsRef.current.onComposerChange({ nativeEvent: event });
  });
  const { controlledDocumentJson } = props;
  useLayoutEffect(() => {
    const document = JSON.parse(controlledDocumentJson) as {
      value: string;
      mostRecentEventCount: number;
      resetGeneration?: number;
    };
    const resetGeneration = document.resetGeneration ?? 0;
    const isReset = resetGeneration > native.resetGeneration;
    if (!isReset && document.mostRecentEventCount < native.eventCount) return;
    if (isReset) {
      native.resetGeneration = resetGeneration;
      native.eventCount = document.mostRecentEventCount;
    }
    native.text = document.value;
  }, [controlledDocumentJson]);
  return null;
}

// A native edit whose event has not reached JS yet.
function pend(value: string): NativeEvent {
  native.eventCount += 1;
  native.text = value;
  return {
    value,
    selection: { start: value.length, end: value.length },
    eventCount: native.eventCount,
    resetGeneration: native.resetGeneration,
  };
}

function emit(value: string, resetGeneration = native.resetGeneration) {
  native.eventCount += 1;
  native.text = value;
  native.props!.onComposerChange({
    nativeEvent: {
      value,
      selection: { start: value.length, end: value.length },
      eventCount: native.eventCount,
      resetGeneration,
    },
  });
}

vi.mock("expo", () => ({ requireNativeView: () => NativeView }));
// Vite resolves the platform-neutral module; the race lives in the iOS editor.
vi.mock("../native/T3ComposerEditor", () => import("../native/T3ComposerEditor.ios"));
vi.mock("react-native", () => ({ StyleSheet: { flatten: (style: unknown) => style } }));
vi.mock("expo-file-system", () => ({
  Directory: class {
    create() {}
  },
  File: class {
    exists = false;
    write() {}
  },
  Paths: { document: { uri: "file:///documents" } },
}));
vi.mock("./ui/Dialog", () => ({ alert: vi.fn() }));
vi.mock("./ui/AppText", () => ({ AppText: ({ children }: { children?: ReactNode }) => children }));
vi.mock("./ComposerContextSheet", () => ({
  ComposerContextSheet: () => <div role="dialog" aria-label="Context" />,
}));
vi.mock("./AssistantCitationSheet", () => ({
  AssistantCitationSheet: ({
    onCommentChange,
  }: {
    onCommentChange?: (comment: string) => void;
  }) => (
    <div role="dialog" aria-label="Quote">
      <button type="button" onClick={() => onCommentChange?.("Follow up")}>
        Comment
      </button>
    </div>
  ),
}));
vi.mock("../features/threads/useOpenThreadLink", () => ({ useOpenThreadLink: () => vi.fn() }));
vi.mock("../state/peerLinks", () => ({ useLinkedEnvironments: () => [] }));
vi.mock("../state/model-mentions", () => ({ useModelMentions: () => [] }));
vi.mock("../state/preferences", async () => {
  const { Atom } = await import("effect/reactivity");
  return { mobilePreferencesAtom: Atom.make({ _tag: "Initial" }) };
});
vi.mock("../lib/composerContextClipboard", () => ({ importComposerContextClipboard: vi.fn() }));
vi.mock("../lib/useUniwindTheme", () => ({
  useUniwindTheme: () => ({
    "--color-screen": "#ffffff",
    "--color-user-bubble": "#ffffff",
    "--color-user-bubble-foreground": "#171717",
    "--color-thread-canvas": "#ffffff",
    "--color-md-body": "#171717",
    "--color-composer-surface": "#ffffff",
    "--color-foreground": "#171717",
  }),
}));
vi.mock("../lib/nativeComposerTheme", () => ({
  createNativeComposerTheme: () => ({ text: "#171717" }),
}));
vi.mock("../lib/contextChipIconSource", () => ({ contextChipIconUri: () => "" }));
vi.mock("../features/settings/appearance/AppearancePreferencesProvider", () => ({
  useAppearancePreferences: () => ({ fontFamilies: { regular: "System" } }),
}));
vi.mock("../features/settings/appearance/useScaledTextRole", () => ({
  useComposerTextRole: () => ({ fontSize: 16, lineHeight: 22 }),
}));
vi.mock("../lib/uuid", () => ({ uuidv4: () => "uuid", randomHex: () => "0000" }));
vi.mock("../state/assets", () => ({ assetEnvironment: {} }));
vi.mock("../state/attachments", () => ({ attachmentEnvironment: {} }));
vi.mock("../state/session", () => ({ environmentSession: {} }));
vi.mock("@t3tools/client-runtime/state/runtime", () => ({
  createEnvironmentRpcCommand: () => Symbol("rpc-command"),
  settlePromise: vi.fn(),
  squashAtomCommandFailure: vi.fn(),
}));

import { GTProvider } from "gt-react-native";
import { initializeGT } from "gt-react-native/testing";
import zhTranslations from "../i18n/translations/zh.json";
import { appAtomRegistry } from "../state/atom-registry";
import {
  clearComposerDraftContent,
  getComposerDraftSnapshot,
  setComposerDraftText,
  useComposerDraft,
} from "../state/use-composer-drafts";
import { ComposerEditor } from "./ComposerEditor";
import type { ComposerEditorHandle, ComposerEditorProps } from "../native/T3ComposerEditor.types";

const DRAFT_KEY = "environment:thread";

function ThreadComposer({
  draftKey = DRAFT_KEY,
  editorRef,
  skills,
}: {
  draftKey?: string;
  editorRef?: Ref<ComposerEditorHandle>;
  skills?: ComposerEditorProps["skills"];
}) {
  const draft = useComposerDraft(draftKey);
  return (
    <ComposerEditor
      ref={editorRef}
      draftKey={draftKey}
      value={draft.text}
      skills={skills}
      onChangeText={(text) => setComposerDraftText(draftKey, text)}
    />
  );
}

it("keeps a sent draft cleared when an autocorrection lands in the same batch as the send", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  Object.assign(native, { text: "", eventCount: 0, resetGeneration: 0, props: null });
  const root = createRoot(document.createElement("div"));
  await using _root = { [Symbol.asyncDispose]: async () => act(() => root.unmount()) };
  await act(async () =>
    root.render(
      <RegistryContext.Provider value={appAtomRegistry}>
        <ThreadComposer />
      </RegistryContext.Provider>,
    ),
  );

  await act(async () => emit("Hello wrold"));
  expect(getComposerDraftSnapshot(DRAFT_KEY).text).toBe("Hello wrold");

  // Send clears the draft; iOS commits the pending autocorrection as the keyboard dismisses.
  await act(async () => {
    clearComposerDraftContent(DRAFT_KEY);
    emit("Hello world");
  });
  expect(getComposerDraftSnapshot(DRAFT_KEY).text).toBe("");
  expect(native.text).toBe("");

  await act(async () => emit("n"));
  expect(getComposerDraftSnapshot(DRAFT_KEY).text).toBe("n");
  expect(native.text).toBe("n");
});

it("keeps a pending event from the previous native editor out of the selected draft", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const first = "switch-draft:first";
  const second = "switch-draft:second";
  setComposerDraftText(first, "Draft A");
  setComposerDraftText(second, "Draft B");
  const root = createRoot(document.createElement("div"));
  await using _root = { [Symbol.asyncDispose]: async () => act(() => root.unmount()) };
  const renderDraft = (draftKey: string) =>
    root.render(
      <RegistryContext.Provider value={appAtomRegistry}>
        <ThreadComposer draftKey={draftKey} />
      </RegistryContext.Provider>,
    );
  await act(async () => renderDraft(first));
  const deliverPendingEvent = native.deliver!;
  const pending = { eventCount: native.eventCount + 1, resetGeneration: native.resetGeneration };
  const mounts = native.mounts;
  await act(async () => renderDraft(second));
  // Remounting the native view would drop the keyboard mid-edit.
  expect(native.mounts).toBe(mounts);
  await act(async () =>
    deliverPendingEvent({
      value: "Draft A corrected",
      selection: { start: 17, end: 17 },
      ...pending,
    }),
  );
  expect(getComposerDraftSnapshot(second).text).toBe("Draft B");
  expect(native.text).toBe("Draft B");
});

async function renderFlushableComposer(options?: {
  readonly skills?: ComposerEditorProps["skills"];
}) {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const editor = createRef<ComposerEditorHandle>();
  setComposerDraftText(DRAFT_KEY, "");
  const container = document.createElement("div");
  const root = createRoot(container);
  await act(async () =>
    root.render(
      <RegistryContext.Provider value={appAtomRegistry}>
        <ThreadComposer editorRef={editor} skills={options?.skills} />
      </RegistryContext.Provider>,
    ),
  );
  return {
    container,
    editor,
    [Symbol.asyncDispose]: async () => act(() => root.unmount()),
  };
}

it("confirms mixed-case leading /skill chips and opens their context sheet on tap", async () => {
  const skills = [
    { name: "ponytail-review", displayName: "Ponytail Review", enabled: true },
  ] satisfies NonNullable<ComposerEditorProps["skills"]>;
  await using screen = await renderFlushableComposer({ skills });
  await act(async () => setComposerDraftText(DRAFT_KEY, "/Ponytail-Review "));
  const document = JSON.parse(native.props!.controlledDocumentJson) as { tokensJson: string };
  expect(JSON.parse(document.tokensJson)).toEqual([
    expect.objectContaining({
      type: "skill",
      source: "/Ponytail-Review",
      label: "Ponytail Review",
    }),
  ]);

  await act(async () =>
    native.props!.onComposerContextPress({
      nativeEvent: { source: "/ponytail-review", start: 0, end: 16 },
    }),
  );
  const dialogs = screen.container.querySelectorAll('[role="dialog"]');
  expect(Array.from(dialogs, (dialog) => dialog.getAttribute("aria-label"))).toEqual(["Context"]);
});

it("sends the autocorrection the Send tap accepted, and its late event cannot refill the draft", async () => {
  await using screen = await renderFlushableComposer();
  await act(async () => emit("Hello wrold"));
  const lateCorrection = pend("Hello world");

  await act(async () => screen.editor.current!.flushPendingInput());
  expect(getComposerDraftSnapshot(DRAFT_KEY).text).toBe("Hello world");

  await act(async () => {
    clearComposerDraftContent(DRAFT_KEY);
    native.deliver!(lateCorrection);
  });
  expect(getComposerDraftSnapshot(DRAFT_KEY).text).toBe("");
});

it("preserves paths in an assistant citation chip's native label", async () => {
  await using _screen = await renderFlushableComposer();
  const text = "请检查 src/api/users.ts 和 /tmp/output";
  const value = serializeAssistantCitation({
    version: 1,
    environmentId: "environment" as never,
    threadId: "thread" as never,
    messageId: "message" as never,
    text,
    start: 0,
    end: text.length,
    prefix: "",
    suffix: "",
  });
  await act(async () => setComposerDraftText(DRAFT_KEY, value));
  const document = JSON.parse(native.props!.controlledDocumentJson);
  expect(JSON.parse(document.tokensJson)).toEqual([
    expect.objectContaining({ type: "context", source: value, label: text }),
  ]);
});

it.each(["selection", "response"] as const)(
  "retains an inserted %s quote when the tap commits a pending native autocorrection",
  async (kind) => {
    await using screen = await renderFlushableComposer();
    await act(async () => emit("Hello wrold"));
    const lateCorrection = pend("Hello world");
    const quote = {
      version: 1 as const,
      environmentId: "environment" as never,
      threadId: "thread" as never,
      messageId: "message" as never,
      text: "Earlier answer",
      start: 0,
      end: 14,
      prefix: "",
      suffix: "",
    };
    await act(async () => {
      await insertAssistantQuote({
        draftKey: DRAFT_KEY,
        quote:
          kind === "selection" ? quote : mobileResponseContext(quote, "item" as never, quote.text)!,
        flushPendingInput: () => screen.editor.current!.flushPendingInput(),
        signal: new AbortController().signal,
      });
      native.deliver!(lateCorrection);
    });
    const draft = getComposerDraftSnapshot(DRAFT_KEY);
    expect(draft.text).toMatch(/^Hello world /);
    if (kind === "selection")
      expect(draft.text).toBe(`Hello world ${serializeAssistantCitation(quote)} `);
    else
      expect(draft.context?.records).toEqual([
        expect.objectContaining({ kind: "response", itemId: "item" }),
      ]);
    const document = JSON.parse(native.props!.controlledDocumentJson);
    const token = JSON.parse(document.tokensJson).find(
      (token: { type: string }) => token.type === "context",
    );
    const start = draft.text.indexOf(token.source);
    await act(async () =>
      native.props!.onComposerContextPress({
        nativeEvent: { source: token.source, start, end: start + token.source.length },
      }),
    );
    const dialogs = screen.container.querySelectorAll('[role="dialog"]');
    expect(Array.from(dialogs, (dialog) => dialog.getAttribute("aria-label"))).toEqual([
      kind === "selection" ? "Quote" : "Context",
    ]);
    if (kind === "selection") {
      await act(async () => screen.container.querySelector("button")!.click());
      expect(getComposerDraftSnapshot(DRAFT_KEY).text).toBe(
        `Hello world ${serializeAssistantCitation({ ...quote, comment: "Follow up" })} `,
      );
    }
  },
);

it("cancels quote insertion if its thread closes while native input is being flushed", async () => {
  await using screen = await renderFlushableComposer();
  await act(async () => emit("Keep this draft"));
  const scope = new AbortController();
  const response = mobileResponseContext(
    {
      environmentId: "environment" as never,
      threadId: "thread" as never,
      messageId: "message" as never,
    },
    "item" as never,
    "Earlier answer",
  )!;
  await act(async () => {
    const inserting = insertAssistantQuote({
      draftKey: DRAFT_KEY,
      quote: response,
      flushPendingInput: () => screen.editor.current!.flushPendingInput(),
      signal: scope.signal,
    });
    scope.abort();
    expect(await inserting).toBe("cancelled");
  });
  expect(getComposerDraftSnapshot(DRAFT_KEY).text).toBe("Keep this draft");
});

it("does not flush past a paste whose event has not reached JS", async () => {
  await using screen = await renderFlushableComposer();
  await act(async () => emit("Before"));
  const paste = pend("Before pasted");
  native.pasteEventCount = paste.eventCount;
  const caretMove = pend("Before pasted");

  await act(async () => screen.editor.current!.flushPendingInput());
  expect(getComposerDraftSnapshot(DRAFT_KEY).text).toBe("Before");

  await act(async () => native.deliver!(paste));
  expect(getComposerDraftSnapshot(DRAFT_KEY).text).toBe("Before pasted");
  await act(async () => native.deliver!(caretMove));
  expect(getComposerDraftSnapshot(DRAFT_KEY).text).toBe("Before pasted");
});

it("holds submission when a native paste has not reached the draft", async () => {
  await using screen = await renderFlushableComposer();
  await act(async () => emit("draft"));
  native.pasteEventCount = pend("draft").eventCount;
  await act(async () => {
    expect(await screen.editor.current!.flushPendingInput()).toBe(false);
  });
  await act(async () => emit("draft with context"));
  await act(async () => {
    expect(await screen.editor.current!.flushPendingInput()).toBe(true);
  });
  expect(getComposerDraftSnapshot(DRAFT_KEY).text).toBe("draft with context");
  await act(async () => clearComposerDraftContent(DRAFT_KEY));
});

it("retains a sent draft's reset generation while its composer is off screen", async () => {
  let generation: number;
  {
    await using _screen = await renderFlushableComposer();
    await act(async () => clearComposerDraftContent(DRAFT_KEY));
    generation = native.resetGeneration;
    expect(generation).toBeGreaterThan(0);
  }
  await using _screen = await renderFlushableComposer();
  expect(native.resetGeneration).toBe(generation);
  await act(async () => clearComposerDraftContent(DRAFT_KEY));
  expect(native.resetGeneration).toBeGreaterThan(generation);
});

it("translates the unavailable suffix on a missing context chip in the active language", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  initializeGT({ defaultLocale: "en", locale: "zh", translations: { zh: zhTranslations } });
  using _gt = { [Symbol.dispose]: () => initializeGT({ defaultLocale: "en" }) };
  const draftKey = "missing-context-chip:zh";
  const root = createRoot(document.createElement("div"));
  await using _root = { [Symbol.asyncDispose]: async () => act(() => root.unmount()) };
  await act(async () =>
    root.render(
      <GTProvider locale="zh">
        <RegistryContext.Provider value={appAtomRegistry}>
          <ThreadComposer draftKey={draftKey} />
        </RegistryContext.Provider>
      </GTProvider>,
    ),
  );

  await act(async () => emit("[Notes](t3-context://v1/file/missing-id)"));
  const documentPayload = JSON.parse(native.props!.controlledDocumentJson) as {
    tokensJson: string;
  };
  const tokens = JSON.parse(documentPayload.tokensJson) as Array<{ label: string }>;
  expect(tokens).toEqual([expect.objectContaining({ label: "Notes · 不可用" })]);
});
