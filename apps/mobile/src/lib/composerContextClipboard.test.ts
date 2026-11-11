import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import {
  COMPOSER_CONTEXT_MAX_RECORDS,
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
  PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
  ChatAttachmentId,
  ComposerContextId,
  EnvironmentId,
  ThreadId,
} from "@t3tools/contracts";
import { encodeComposerContextFragment } from "@t3tools/shared/composerContextClipboard";
import {
  collectComposerContextReferences,
  formatComposerContextReference,
} from "@t3tools/shared/composerContextReferences";

const mocks = vi.hoisted(() => ({
  execute: vi.fn(),
  download: vi.fn(),
  persist: vi.fn(),
  remove: vi.fn(),
  local: vi.fn(),
  preview: vi.fn(),
  dispose: vi.fn(),
  sequence: 0,
}));
vi.mock("expo", () => ({ requireNativeModule: vi.fn() }));
vi.mock("expo-file-system", () => ({
  File: class {
    size = 42;
  },
}));
vi.mock("../state/atom-registry", () => ({
  appAtomRegistry: {
    get: (atom: unknown) =>
      atom === "environments"
        ? []
        : { _tag: "Some", value: { httpBaseUrl: "https://source.example" } },
  },
}));
vi.mock("../state/workspace", () => ({
  workspaceConnections: { environmentsAtom: "environments" },
}));
vi.mock("../state/session", () => ({
  environmentSession: { preparedConnectionValueAtom: vi.fn() },
}));
vi.mock("../state/assets", () => ({ assetEnvironment: { createUrl: (value: unknown) => value } }));
vi.mock("../state/threads", () => ({
  environmentThreadShells: { threadShellAtom: (value: unknown) => value },
}));
vi.mock("../state/use-composer-drafts", () => ({
  waitForComposerDraftsLoaded: async () => {},
  findLocalComposerClipboardAttachment: mocks.local,
}));
vi.mock("@t3tools/client-runtime/state/runtime", () => ({
  executeAtomQuery: mocks.execute,
  squashAtomCommandFailure: () => new Error("offline"),
}));
vi.mock("./attachmentDownload", () => ({ downloadAttachmentForPreview: mocks.download }));
vi.mock("./localAttachmentPreview", () => ({ loadLocalAttachmentPreview: mocks.preview }));
vi.mock("./composerImages", () => ({
  persistComposerAttachmentFile: mocks.persist,
  removePersistedComposerAttachmentFile: mocks.remove,
}));
vi.mock("./uuid", () => ({ uuidv4: () => `import-${++mocks.sequence}` }));

import {
  importComposerContextClipboard,
  prepareRewindComposerContent,
} from "./composerContextClipboard";
import { createComposerContextHistory } from "./composerContext";

const image = {
  version: 1 as const,
  kind: "image" as const,
  contextId: ComposerContextId.make("image-source"),
  label: "Checkout",
  name: "checkout.png",
  mimeType: "image/png",
  sizeBytes: 7,
  attachmentId: "source-file",
};
const terminal = {
  version: 1 as const,
  kind: "terminal" as const,
  contextId: ComposerContextId.make("terminal-source"),
  label: "Build",
  terminalId: "main",
  terminalLabel: "Terminal",
  lineStart: 1,
  lineEnd: 1,
  text: "Build failed",
};
const clipboard = {
  text: "![Checkout](t3-context://v1/image/image-source) [Build](t3-context://v1/terminal/terminal-source)",
  fragment: encodeComposerContextFragment({
    version: 1,
    source: { environmentId: EnvironmentId.make("source") },
    records: [image, terminal],
  })!,
  html: "",
};

const localThread = {
  version: 1 as const,
  kind: "thread" as const,
  contextId: ComposerContextId.make("thread_local-thread"),
  label: "Local discussion",
  environmentId: EnvironmentId.make("destination"),
  threadId: ThreadId.make("local-thread"),
  title: "Local discussion",
};
const foreignThread = {
  ...localThread,
  contextId: ComposerContextId.make("thread_foreign-thread"),
  label: "Remote discussion",
  environmentId: EnvironmentId.make("source"),
  threadId: ThreadId.make("foreign-thread"),
  title: "Remote discussion",
};
const mixedRecords = [foreignThread, localThread, terminal, image];
const mixedClipboard = {
  text: `Compare these findings: ${mixedRecords.map(formatComposerContextReference).join(" ")} before changing anything.`,
  fragment: encodeComposerContextFragment({
    version: 1,
    source: { environmentId: EnvironmentId.make("source") },
    records: [
      ...mixedRecords,
      {
        ...foreignThread,
        contextId: ComposerContextId.make("thread_uncopied-thread"),
        threadId: ThreadId.make("uncopied-thread"),
        title: "Not in the copied selection",
      },
    ],
  })!,
  html: "",
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.sequence = 0;
  mocks.local.mockReturnValue(undefined);
  mocks.execute.mockResolvedValue({ _tag: "Success", value: { relativeUrl: "/assets/source" } });
  mocks.download.mockResolvedValue({ uri: "file:///download.png", dispose: mocks.dispose });
  mocks.persist.mockResolvedValue("file:///owned.png");
  mocks.remove.mockResolvedValue(undefined);
});

describe("mobile context clipboard imports", () => {
  it("copies original bytes and rewrites file bindings using a signal without throwIfAborted", async () => {
    const signal = { aborted: false } as AbortSignal;
    const result = await importComposerContextClipboard(clipboard, 0, signal);
    expect(result?.failures).toEqual([]);
    expect(result?.attachments[0]).toMatchObject({ fileUri: "file:///owned.png", sizeBytes: 42 });
    expect(result?.context.records[0]).toMatchObject({
      contextId: "import-1",
      attachmentId: result?.attachments[0]?.id,
    });
    expect(result?.context.records[1]).toMatchObject({ text: "Build failed" });
    expect(result?.text).toContain("/image/import-1)");
    expect(mocks.dispose).toHaveBeenCalledOnce();
  });

  it("keeps failed attachment references visibly unavailable without dropping text context", async () => {
    mocks.download.mockRejectedValue(new Error("source disconnected"));
    const result = await importComposerContextClipboard(clipboard, 0, new AbortController().signal);
    expect(result?.attachments).toEqual([]);
    expect(result?.failures).toEqual(["checkout.png"]);
    expect(result?.text).toContain("/image/import-1)");
    expect(result?.context.records).toEqual([{ ...terminal, contextId: "import-2" }]);
  });

  it("releases a newly owned file if the destination closes during its copy", async () => {
    const controller = new AbortController();
    mocks.persist.mockImplementationOnce(async () => {
      controller.abort();
      return "file:///owned.png";
    });
    await expect(importComposerContextClipboard(clipboard, 0, controller.signal)).rejects.toThrow(
      "cancelled",
    );
    expect(mocks.remove).toHaveBeenCalledWith("file:///owned.png");
    expect(mocks.dispose).toHaveBeenCalledOnce();
  });

  it("releases its files if cancelled after the last copy finishes", async () => {
    const controller = new AbortController();
    mocks.dispose.mockImplementationOnce(() => controller.abort());
    const imageOnly = {
      text: "![Checkout](t3-context://v1/image/image-source)",
      fragment: encodeComposerContextFragment({
        version: 1,
        source: { environmentId: EnvironmentId.make("source") },
        records: [image],
      })!,
      html: "",
    };
    await expect(importComposerContextClipboard(imageOnly, 0, controller.signal)).rejects.toThrow(
      "cancelled",
    );
    expect(mocks.remove).toHaveBeenCalledWith("file:///owned.png");
  });

  it("can copy an image before its source upload completes", async () => {
    mocks.local.mockReturnValue({
      id: "source-file",
      type: "image",
      dataUrl: "data:image/png;base64,YWJj",
      previewUri: "data:image/png;base64,YWJj",
      name: "checkout.png",
      mimeType: "image/png",
      sizeBytes: 3,
    });
    const result = await importComposerContextClipboard(clipboard, 0, new AbortController().signal);
    expect(result?.attachments[0]).toMatchObject({
      dataUrl: "data:image/png;base64,YWJj",
      uploadedAttachmentId: undefined,
    });
    expect(mocks.execute).not.toHaveBeenCalled();
    expect(mocks.download).not.toHaveBeenCalled();
  });

  it("pastes local threads, text context and files at the cap after excluding foreign threads", async () => {
    const result = await importComposerContextClipboard(
      mixedClipboard,
      0,
      new AbortController().signal,
      COMPOSER_CONTEXT_MAX_RECORDS - 3,
      EnvironmentId.make("destination"),
    );
    expect(result).not.toBeNull();
    expect(result!.context.records).toEqual([
      { ...localThread, contextId: expect.any(String) },
      { ...terminal, contextId: expect.any(String) },
      { ...image, contextId: expect.any(String), attachmentId: result!.attachments[0]!.id },
    ]);
    expect(result!.attachments).toEqual([
      expect.objectContaining({ name: image.name, fileUri: "file:///owned.png" }),
    ]);
    expect(result!.failures).toEqual([]);
    expect(result!.skippedThreads).toEqual([foreignThread.title]);
    const references = collectComposerContextReferences(result!.text);
    expect(references.map((reference) => reference.label)).toEqual(
      mixedRecords.map((record) => record.label),
    );
    expect(result!.context.records.map((record) => record.contextId)).toEqual(
      references.slice(1).map((reference) => reference.contextId),
    );
    expect(
      references.every(
        (reference) => !mixedRecords.some((record) => record.contextId === reference.contextId),
      ),
    ).toBe(true);
    expect(
      result!.context.records.some((record) => record.contextId === references[0]!.contextId),
    ).toBe(false);
    expect(result!.text).toMatch(/^Compare these findings: .* before changing anything\.$/);

    const restoreHistory = createComposerContextHistory();
    restoreHistory(formatComposerContextReference(foreignThread), {
      version: 1,
      records: [foreignThread],
    });
    expect(restoreHistory(`${result!.text} Next step`, result!.context)).toEqual(result!.context);

    mocks.download.mockClear();
    await expect(
      importComposerContextClipboard(
        mixedClipboard,
        0,
        new AbortController().signal,
        COMPOSER_CONTEXT_MAX_RECORDS - 2,
        EnvironmentId.make("destination"),
      ),
    ).rejects.toThrow("Remove some context");
    expect(mocks.download).not.toHaveBeenCalled();
  });

  // regression: #18322 don't send or paste attached threads a machine can't read
  it("reports foreign threads and failed files together while keeping the rest of a paste", async () => {
    mocks.download.mockRejectedValueOnce(new Error("source disconnected"));
    const result = await importComposerContextClipboard(
      mixedClipboard,
      0,
      new AbortController().signal,
      0,
      EnvironmentId.make("destination"),
    );
    expect(result).not.toBeNull();
    expect(result!.context.records).toEqual([
      { ...localThread, contextId: expect.any(String) },
      { ...terminal, contextId: expect.any(String) },
    ]);
    expect(result!.attachments).toEqual([]);
    expect(result!.failures).toEqual([image.name]);
    expect(result!.skippedThreads).toEqual([foreignThread.title]);
    const references = collectComposerContextReferences(result!.text);
    expect(references.map((reference) => reference.label)).toEqual(
      mixedRecords.map((record) => record.label),
    );
    expect(
      references
        .filter(
          (reference) =>
            !result!.context.records.some((record) => record.contextId === reference.contextId),
        )
        .map((reference) => reference.label),
    ).toEqual([foreignThread.label, image.label]);
    expect(result!.text).toMatch(/^Compare these findings: .* before changing anything\.$/);
  });

  it("keeps a thread from a machine the destination links to", async () => {
    const result = await importComposerContextClipboard(
      mixedClipboard,
      0,
      new AbortController().signal,
      0,
      EnvironmentId.make("destination"),
      new Map([[foreignThread.environmentId, "Source"]]),
    );
    expect(result!.skippedThreads).toEqual([]);
    expect(result!.context.records.filter((record) => record.kind === "thread")).toEqual([
      { ...foreignThread, contextId: expect.any(String) },
      { ...localThread, contextId: expect.any(String) },
    ]);
  });

  it("preserves both machines' thread references when pasting without a destination", async () => {
    const result = await importComposerContextClipboard(
      mixedClipboard,
      0,
      new AbortController().signal,
    );
    expect(result).not.toBeNull();
    expect(result!.context.records).toEqual([
      { ...foreignThread, contextId: expect.any(String) },
      { ...localThread, contextId: expect.any(String) },
      { ...terminal, contextId: expect.any(String) },
      { ...image, contextId: expect.any(String), attachmentId: result!.attachments[0]!.id },
    ]);
    expect(result!.attachments).toHaveLength(1);
    expect(result!.failures).toEqual([]);
    expect(
      collectComposerContextReferences(result!.text).map((reference) => reference.contextId),
    ).toEqual(result!.context.records.map((record) => record.contextId));
  });

  it("pastes a thread link as a chip only where the destination's agent reads its machine", async () => {
    const text = [
      "https://app.t3.codes/threads/destination/local-thread",
      "<t3-thread://v2/source/foreign-thread>",
    ].join(" ");
    const result = await importComposerContextClipboard(
      { text, fragment: "", html: "" },
      0,
      new AbortController().signal,
      0,
      EnvironmentId.make("destination"),
    );
    const [record] = result!.context.records;
    expect(record).toMatchObject({
      kind: "thread",
      environmentId: "destination",
      threadId: "local-thread",
    });
    expect(result!.text).toBe(
      `[Thread](t3-context://v1/thread/${record!.contextId}) <t3-thread://v2/source/foreign-thread>`,
    );
    expect(
      await importComposerContextClipboard(
        { text: "plain text", fragment: "", html: "" },
        0,
        new AbortController().signal,
      ),
    ).toBeNull();
  });
});

describe("rewind content preparation", () => {
  const message = {
    text: clipboard.text,
    context: { version: 1 as const, records: [image, terminal] },
    attachments: [],
  };
  it("restores context with durable files and new identities", async () => {
    const result = await prepareRewindComposerContent(
      message,
      EnvironmentId.make("source"),
      { attachments: [], context: undefined },
      new AbortController().signal,
    );
    expect(result.text).toContain("/image/import-1)");
    expect(result.context?.records[0]).toMatchObject({ attachmentId: result.attachments[0]!.id });
    expect(result.attachments[0]).toMatchObject({ fileUri: "file:///owned.png" });
    expect(result.context?.records[1]).toMatchObject({ text: "Build failed" });
  });
  it("rejects missing context and any failed attachment instead of restoring partially", async () => {
    await expect(
      prepareRewindComposerContent(
        { ...message, context: undefined },
        EnvironmentId.make("source"),
        { attachments: [] },
        new AbortController().signal,
      ),
    ).rejects.toThrow("context");
    mocks.download.mockRejectedValueOnce(new Error("missing bytes"));
    await expect(
      prepareRewindComposerContent(
        message,
        EnvironmentId.make("source"),
        { attachments: [] },
        new AbortController().signal,
      ),
    ).rejects.toThrow("missing bytes");
  });
  it("preflights context limits before downloading", async () => {
    await expect(
      prepareRewindComposerContent(
        message,
        EnvironmentId.make("source"),
        {
          attachments: [],
          context: {
            version: 1,
            records: Array.from({ length: COMPOSER_CONTEXT_MAX_RECORDS }, () => terminal),
          },
        },
        new AbortController().signal,
      ),
    ).rejects.toThrow("context");
    expect(mocks.download).not.toHaveBeenCalled();
  });
});

it("preserves pasted-text attachment handling when restoring a prompt", async () => {
  const restored = await prepareRewindComposerContent(
    {
      text: "Use this text",
      attachments: [
        {
          id: ChatAttachmentId.make("pasted-file"),
          type: "file",
          name: "pasted.txt",
          mimeType: "text/plain",
          sizeBytes: 3,
          source: { _tag: "pasted-text" },
        },
      ],
    },
    EnvironmentId.make("source"),
    { attachments: [] },
    new AbortController().signal,
  );
  expect(restored.attachments[0]).toMatchObject({ source: { _tag: "pasted-text" } });
});

it("restores files without context as visible chips and deduplicates repeated file bindings", async () => {
  const record = { ...image, kind: "file" as const, name: "notes.txt", mimeType: "text/plain" };
  const secondRecord = { ...record, contextId: ComposerContextId.make("file-second") };
  const text = [record, secondRecord].map(formatComposerContextReference).join(" ");
  const restored = await prepareRewindComposerContent(
    {
      text,
      context: { version: 1, records: [record, secondRecord] },
      attachments: [
        {
          id: ChatAttachmentId.make("extra-file"),
          type: "file",
          name: "extra.txt",
          mimeType: "text/plain",
          sizeBytes: 3,
        },
      ],
    },
    EnvironmentId.make("source"),
    { attachments: [] },
    new AbortController().signal,
  );
  expect(restored.attachments).toHaveLength(2);
  expect(restored.context?.records[0]).toMatchObject({ attachmentId: restored.attachments[0]!.id });
  expect(restored.context?.records[1]).toMatchObject({ attachmentId: restored.attachments[0]!.id });
  expect(restored.context?.records[2]).toMatchObject({ attachmentId: restored.attachments[1]!.id });
  expect(restored.text).toContain("extra.txt");
  expect(mocks.download).toHaveBeenCalledTimes(2);
});

it("cleans earlier prepared files when a later attachment cannot be restored", async () => {
  const secondImage = {
    ...image,
    contextId: ComposerContextId.make("image-second"),
    attachmentId: "second-file",
  };
  mocks.persist
    .mockResolvedValueOnce("file:///first-owned.png")
    .mockRejectedValueOnce(new Error("disk full"));
  await expect(
    prepareRewindComposerContent(
      {
        text: [image, secondImage].map(formatComposerContextReference).join(" "),
        context: { version: 1, records: [image, secondImage] },
        attachments: [],
      },
      EnvironmentId.make("source"),
      { attachments: [] },
      new AbortController().signal,
    ),
  ).rejects.toThrow("disk full");
  expect(mocks.remove).toHaveBeenCalledWith("file:///first-owned.png");
});

it("rejects attachment and text overflow before downloading rewind content", async () => {
  const message = {
    text: clipboard.text,
    context: { version: 1 as const, records: [image, terminal] },
    attachments: [],
  };
  for (const existing of [
    { attachments: Array.from({ length: PROVIDER_SEND_TURN_MAX_ATTACHMENTS }, () => ({})) },
    { attachments: [], text: "x".repeat(PROVIDER_SEND_TURN_MAX_INPUT_CHARS) },
  ])
    await expect(
      prepareRewindComposerContent(
        message,
        EnvironmentId.make("source"),
        existing,
        new AbortController().signal,
      ),
    ).rejects.toThrow("Make room");
  expect(mocks.download).not.toHaveBeenCalled();
});

it("refuses foreign thread context instead of dropping it during rewind", async () => {
  await expect(
    prepareRewindComposerContent(
      {
        text: formatComposerContextReference(foreignThread),
        context: { version: 1, records: [foreignThread] },
        attachments: [],
      },
      EnvironmentId.make("destination"),
      { attachments: [] },
      new AbortController().signal,
    ),
  ).rejects.toThrow("another environment");
});
