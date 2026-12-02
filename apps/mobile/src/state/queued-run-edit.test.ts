import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { Atom } from "effect/reactivity";
import {
  ATTACHMENT_ONLY_BOOTSTRAP_PROMPT,
  formatComposerContextReference,
} from "@t3tools/shared/composerContextReferences";
import {
  ChatAttachmentId,
  ComposerContextId,
  EnvironmentId,
  MessageId,
  ProviderInstanceId,
  type ComposerContextRecord,
} from "@t3tools/contracts";

const importClipboard = vi.hoisted(() => vi.fn());
vi.mock("../lib/composerContextClipboard", () => ({
  importComposerContextClipboard: importClipboard,
}));
vi.mock("./session", () => ({ readEnvironmentScope: () => false }));
vi.mock("./threads", () => ({
  environmentThreadShells: { threadShellAtom: () => Atom.make(null) },
  threadEnvironment: { setModelSelection: {} },
}));
vi.mock("expo-file-system", () => ({
  Directory: class {
    create() {}
  },
  File: class {
    exists = false;
    create() {}
    write() {}
    moveSync() {}
  },
  Paths: { document: { uri: "file:///documents" } },
}));

import { restoreQueuedMessageToDraft } from "./queued-run-edit";
import {
  clearComposerDraft,
  getComposerDraftSnapshot,
  setComposerDraftText,
  waitForComposerDraftsLoaded,
} from "./use-composer-drafts";

const environmentId = EnvironmentId.make("environment-1");
const threadKey = "environment-1:thread-1";
const messageId = MessageId.make("message-1");

const fileRecord: ComposerContextRecord = {
  version: 1,
  kind: "file",
  contextId: ComposerContextId.make("ctx-1"),
  label: "notes.txt",
  attachmentId: ChatAttachmentId.make("server-file"),
  name: "notes.txt",
  mimeType: "text/plain",
  sizeBytes: 10,
};
const chip = formatComposerContextReference(fileRecord);

beforeEach(async () => {
  await waitForComposerDraftsLoaded();
  clearComposerDraft(threadKey);
  importClipboard.mockReset();
});

describe("restoreQueuedMessageToDraft", () => {
  it("puts the message in an empty draft", async () => {
    await restoreQueuedMessageToDraft({
      threadKey,
      environmentId,
      messageId,
      text: "Queued message",
      context: undefined,
      attachments: [],
      modelSelection: undefined,
      linkedEnvironments: new Map(),
    });

    expect(getComposerDraftSnapshot(threadKey).text).toBe("Queued message");
  });

  it("keeps what the user already drafted and adds the message after it", async () => {
    setComposerDraftText(threadKey, "Draft in progress");

    await restoreQueuedMessageToDraft({
      threadKey,
      environmentId,
      messageId,
      text: "Queued message",
      context: undefined,
      attachments: [],
      modelSelection: undefined,
      linkedEnvironments: new Map(),
    });

    expect(getComposerDraftSnapshot(threadKey).text).toBe("Draft in progress\n\nQueued message");
  });

  it.each(["polish it $ui-taste", "ask model:codex/gpt-5"])(
    "keeps a trailing chip a chip (%j)",
    async (text) => {
      await restoreQueuedMessageToDraft({
        threadKey,
        environmentId,
        messageId,
        text,
        context: undefined,
        attachments: [],
        modelSelection: undefined,
        linkedEnvironments: new Map(),
      });

      expect(getComposerDraftSnapshot(threadKey).text).toBe(`${text} `);
    },
  );

  it("uses the queued message's own model", async () => {
    const modelSelection = {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-5.5",
    };

    await restoreQueuedMessageToDraft({
      threadKey,
      environmentId,
      messageId,
      text: "Queued message",
      context: undefined,
      attachments: [],
      modelSelection,
      linkedEnvironments: new Map(),
    });

    expect(getComposerDraftSnapshot(threadKey).modelSelection).toEqual(modelSelection);
  });

  it("restores the message's context chips and their attachments", async () => {
    const copied = { ...fileRecord, attachmentId: ChatAttachmentId.make("draft-file") };
    importClipboard.mockImplementation(async (clipboard: { text: string }) => ({
      text: clipboard.text,
      context: { version: 1, records: [copied] },
      attachments: [
        {
          id: "draft-file",
          type: "file",
          name: "notes.txt",
          mimeType: "text/plain",
          sizeBytes: 10,
        },
      ],
      failures: [],
      skippedThreads: [],
    }));

    await restoreQueuedMessageToDraft({
      threadKey,
      environmentId,
      messageId,
      text: `Read ${chip}`,
      context: { version: 1, records: [fileRecord] },
      attachments: [],
      modelSelection: undefined,
      linkedEnvironments: new Map(),
    });

    const draft = getComposerDraftSnapshot(threadKey);
    expect(draft.text.trim()).toBe(`Read ${chip}`);
    expect(draft.context?.records).toEqual([copied]);
    expect(draft.attachments.map((attachment) => attachment.id)).toEqual(["draft-file"]);
  });

  it("restores the images of a message that had only images", async () => {
    const imageRecord: ComposerContextRecord = {
      version: 1,
      kind: "image",
      contextId: ComposerContextId.make("ctx-image"),
      label: "photo.png",
      attachmentId: ChatAttachmentId.make("server-image"),
      name: "photo.png",
      mimeType: "image/png",
      sizeBytes: 10,
    };
    importClipboard.mockResolvedValue(null);

    await restoreQueuedMessageToDraft({
      threadKey,
      environmentId,
      messageId,
      text: ATTACHMENT_ONLY_BOOTSTRAP_PROMPT,
      context: { version: 1, records: [imageRecord] },
      attachments: [],
      modelSelection: undefined,
      linkedEnvironments: new Map(),
    });

    expect(importClipboard.mock.calls[0]![0].text).toBe(
      formatComposerContextReference(imageRecord),
    );
  });

  it("restores attachments that were sent without context", async () => {
    importClipboard.mockResolvedValue(null);

    await restoreQueuedMessageToDraft({
      threadKey,
      environmentId,
      messageId,
      text: "Here is the report",
      context: undefined,
      attachments: [
        {
          type: "file",
          id: ChatAttachmentId.make("agent-file"),
          name: "report.md",
          mimeType: "text/markdown",
          sizeBytes: 20,
        },
      ],
      modelSelection: undefined,
      linkedEnvironments: new Map(),
    });

    expect(importClipboard).toHaveBeenCalledOnce();
    expect(importClipboard.mock.calls[0]![0].text).toContain("](t3-context://v1/file/");
  });

  it("keeps thread context from machines the thread's environment links to", async () => {
    const linkedEnvironments = new Map([[EnvironmentId.make("environment-2"), "Laptop"]]);
    importClipboard.mockResolvedValue(null);

    await restoreQueuedMessageToDraft({
      threadKey,
      environmentId,
      messageId,
      text: `Read ${chip}`,
      context: { version: 1, records: [fileRecord] },
      attachments: [],
      modelSelection: undefined,
      linkedEnvironments,
    });

    expect(importClipboard.mock.calls[0]![5]).toBe(linkedEnvironments);
  });

  it("still restores the text, with chip labels, when its context cannot be copied", async () => {
    importClipboard.mockRejectedValue(new Error("offline"));

    const result = await restoreQueuedMessageToDraft({
      threadKey,
      environmentId,
      messageId,
      text: `Read ${chip}`,
      context: { version: 1, records: [fileRecord] },
      attachments: [],
      modelSelection: undefined,
      linkedEnvironments: new Map(),
    });

    expect(getComposerDraftSnapshot(threadKey).text).toBe("Read notes.txt");
    expect(result.contextLost).toBe(true);
  });
});
