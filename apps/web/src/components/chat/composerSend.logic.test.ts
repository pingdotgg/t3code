import {
  ComposerContextId,
  EnvironmentId,
  ProjectId,
  SlackChannelId,
  ThreadId,
  type IssueSnapshotResult,
} from "@t3tools/contracts";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { describe, expect, it } from "vite-plus/test";
<<<<<<< HEAD
import {
  addComposerDraftNoteContexts,
  useComposerDraftStore,
  type ComposerThreadDraftState,
} from "../../composerDraftStore";
import { formatInlineContextReference } from "../../lib/composerContextReferences";
import { buildMessageContext, threadContextReference } from "../../lib/composerContextRecords";
import { type NoteChipRef, noteContextReference } from "../../lib/noteContext";
||||||| 163c174803
import type { ComposerThreadDraftState } from "../../composerDraftStore";
import { formatInlineContextReference } from "../../lib/composerContextReferences";
import { threadContextReference } from "../../lib/composerContextRecords";
=======
import type { ComposerThreadDraftState } from "../../composerDraftStore";
>>>>>>> 48308f146c
import { threadContextRecord } from "@t3tools/shared/composerContextReferences";
<<<<<<< HEAD
import { snapshotComposerSend } from "../ChatView.logic";
import { restoreComposerDraft } from "./chatViewSend";
import {
  approvalRedirectNotice,
  composerDraftContentChanged,
  linkSentNotes,
  loadBalancingSendWarning,
  multipleModelSendBlock,
  type NoteSendPreparation,
  noteSendFailureCopy,
  prepareNoteSend,
  skippedNoteFilesCopy,
  referencedNoteContexts,
  referencedThreadContexts,
} from "./composerSend.logic";
||||||| 163c174803
import {
  approvalRedirectNotice,
  composerDraftContentChanged,
  loadBalancingSendWarning,
  multipleModelSendBlock,
  referencedThreadContexts,
} from "./composerSend.logic";
=======
import { composerDraftContentChanged, multipleModelSendBlock } from "./composerSend.logic";
>>>>>>> 48308f146c

const local = EnvironmentId.make("local");
const localThread = threadContextRecord(scopeThreadRef(local, ThreadId.make("a")), "Local");
<<<<<<< HEAD
const remoteThread = threadContextRecord(scopeThreadRef(remote, ThreadId.make("b")), "Remote");
const slack = {
  version: 1,
  kind: "slack",
  contextId: ComposerContextId.make("slack_C0000000001"),
  label: "#deploys",
  channelId: SlackChannelId.make("C0000000001"),
} as const;
||||||| 163c174803
const remoteThread = threadContextRecord(scopeThreadRef(remote, ThreadId.make("b")), "Remote");
=======
>>>>>>> 48308f146c

it("detects draft edits during upload preparation without treating upload metadata as an edit", () => {
  const image = {
    type: "image" as const,
    id: "image",
    name: "a.png",
    mimeType: "image/png",
    sizeBytes: 1,
    previewUrl: "blob:image",
    file: new File(["before"], "a.png", { type: "image/png" }),
  };
  const draft: ComposerThreadDraftState = {
    prompt: "before",
    images: [image],
    files: [
      {
        type: "file",
        id: "file",
        name: "a.pdf",
        mimeType: "application/pdf",
        sizeBytes: 1,
        file: null,
      },
    ],
    nonPersistedImageIds: [],
    persistedAttachments: [],
    terminalContexts: [],
    previewAnnotations: [],
    reviewComments: [],
    threadContexts: [],
    environmentContexts: [],
    slackContexts: [],
    noteContexts: [],
    replyTo: null,
    modelSelectionByProvider: {},
    activeProvider: null,
    runtimeMode: null,
    interactionMode: null,
  };
  expect(
    composerDraftContentChanged(draft, {
      ...draft,
      files: [{ ...draft.files[0]!, uploadedAttachmentId: "upload", uploadEnvironmentId: local }],
    }),
  ).toBe(false);
  expect(composerDraftContentChanged(draft, { ...draft, prompt: "after" })).toBe(true);
  expect(composerDraftContentChanged(draft, { ...draft, files: [] })).toBe(true);
  expect(composerDraftContentChanged(draft, { ...draft, threadContexts: [localThread] })).toBe(
    true,
  );
<<<<<<< HEAD
  expect(composerDraftContentChanged(draft, { ...draft, slackContexts: [slack] })).toBe(true);
});

it("sends the Slack identity with the inline reference and restores both after a failed send", () => {
  const target = scopeThreadRef(local, ThreadId.make("slack-send"));
  const store = useComposerDraftStore.getState();
  const prompt = "Check [#deploys](t3-context://v1/slack/slack_C0000000001) for details";
  const contents = {
    prompt,
    images: [],
    files: [],
    terminalContexts: [],
    sendableTerminalContexts: [],
    previewAnnotations: [],
    reviewComments: [],
    threadContexts: [],
    environmentContexts: [],
    slackContexts: [slack],
    replyTo: null,
  };
  try {
    const snapshot = snapshotComposerSend(contents);
    contents.slackContexts.pop();
    expect(snapshot.messageText).toBe(prompt);
    expect(buildMessageContext({ ...snapshot, attachments: [] })).toEqual({
      version: 1,
      records: [slack],
    });

    restoreComposerDraft(target, snapshot);
    expect(store.getComposerDraft(target)).toMatchObject({ prompt, slackContexts: [slack] });
  } finally {
    store.clearComposerContent(target);
  }
});

describe("referencedThreadContexts", () => {
  it("keeps only the attached threads the prompt still links", () => {
    const prompt = `see ${formatInlineContextReference(threadContextReference(remoteThread))}`;
    expect(
      referencedThreadContexts({ prompt, threadContexts: [localThread, remoteThread] }),
    ).toEqual([remoteThread]);
  });
});

describe("loadBalancingSendWarning", () => {
  it("asks the user to wait while resource checks run", () => {
    expect(
      loadBalancingSendWarning({
        pending: true,
        threadContexts: [localThread, remoteThread],
        candidateEnvironmentIds: [],
      }).title,
    ).toBe("Checking machine resources");
  });

  it("blames the attached threads when no machine can read all of them", () => {
    expect(
      loadBalancingSendWarning({
        pending: false,
        threadContexts: [localThread, remoteThread],
        candidateEnvironmentIds: [local, remote],
      }).description,
    ).toMatch(/No machine can read every attached thread/);
  });

  it("blames resources when one machine can read every attached thread", () => {
    expect(
      loadBalancingSendWarning({
        pending: false,
        threadContexts: [localThread],
        candidateEnvironmentIds: [remote, local],
      }).description,
    ).toMatch(/No eligible machine has available resources/);
  });
||||||| 163c174803
});

describe("referencedThreadContexts", () => {
  it("keeps only the attached threads the prompt still links", () => {
    const prompt = `see ${formatInlineContextReference(threadContextReference(remoteThread))}`;
    expect(
      referencedThreadContexts({ prompt, threadContexts: [localThread, remoteThread] }),
    ).toEqual([remoteThread]);
  });
});

describe("loadBalancingSendWarning", () => {
  it("asks the user to wait while resource checks run", () => {
    expect(
      loadBalancingSendWarning({
        pending: true,
        threadContexts: [localThread, remoteThread],
        candidateEnvironmentIds: [],
      }).title,
    ).toBe("Checking machine resources");
  });

  it("blames the attached threads when no machine can read all of them", () => {
    expect(
      loadBalancingSendWarning({
        pending: false,
        threadContexts: [localThread, remoteThread],
        candidateEnvironmentIds: [local, remote],
      }).description,
    ).toMatch(/No machine can read every attached thread/);
  });

  it("blames resources when one machine can read every attached thread", () => {
    expect(
      loadBalancingSendWarning({
        pending: false,
        threadContexts: [localThread],
        candidateEnvironmentIds: [remote, local],
      }).description,
    ).toMatch(/No eligible machine has available resources/);
  });
=======
  expect(composerDraftContentChanged(draft, { ...draft, images: [{ ...image }] })).toBe(false);
  expect(
    composerDraftContentChanged(draft, {
      ...draft,
      images: [{ ...image, file: new File(["after"], "a.png", { type: "image/png" }) }],
    }),
  ).toBe(true);
>>>>>>> 48308f146c
});

describe("multipleModelSendBlock", () => {
  const ready = {
    selectionCount: 2,
    serverSupportsWorktreeBootstrap: true,
    isLocalDraftThread: true,
    isGitRepo: true,
    branch: "main",
  };

  it("lets a new Git draft with a branch and models start", () => {
    expect(multipleModelSendBlock(ready)).toBeNull();
  });

  it("asks for a server update before checking the draft", () => {
    expect(
      multipleModelSendBlock({
        ...ready,
        serverSupportsWorktreeBootstrap: false,
        isGitRepo: false,
      }),
    ).toBe("server-outdated");
  });

  it.each([
    { isLocalDraftThread: false },
    { isGitRepo: false },
    { branch: null },
    { selectionCount: 0 },
  ])("needs a new Git thread with a branch and models (%o)", (override) => {
    expect(multipleModelSendBlock({ ...ready, ...override })).toBe("needs-new-git-thread");
  });
});
<<<<<<< HEAD

describe("approvalRedirectNotice", () => {
  const settled = {
    draftChanged: false,
    declined: true,
    approvalResponding: false,
    approvalArrived: false,
  };

  it("says the decline went through when the draft changed after it", () => {
    expect(approvalRedirectNotice({ ...settled, draftChanged: true })).toBe(
      "Approval declined. Your message changed, so it wasn't sent.",
    );
    expect(approvalRedirectNotice({ ...settled, draftChanged: true, declined: false })).toBe(
      "Your message changed, so it wasn't sent.",
    );
  });

  it("explains an approval already being answered", () => {
    expect(
      approvalRedirectNotice({ ...settled, declined: false, approvalResponding: true }),
    ).toMatch(/already being answered/);
  });

  it("explains an approval that arrived during the decline", () => {
    expect(approvalRedirectNotice({ ...settled, approvalArrived: true })).toMatch(
      /Another approval arrived/,
    );
  });

  it("stays quiet when the decline failed or the user left the thread", () => {
    expect(approvalRedirectNotice({ ...settled, declined: false })).toBeNull();
    expect(approvalRedirectNotice(settled)).toBeNull();
  });
});

const noteRef = (key: string, title: string, environmentId = local): NoteChipRef => ({
  environmentId,
  projectId: ProjectId.make("project-1"),
  tracker: "notes",
  host: "notes",
  scope: "notes",
  key,
  title,
});
const alpha = noteRef("2026-12-01-aaaaaaaa", "Alpha");
const beta = noteRef("2026-12-01-bbbbbbbb", "Beta");
const gamma = noteRef("2026-12-01-cccccccc", "Gamma");
const chip = (note: NoteChipRef) => formatInlineContextReference(noteContextReference(note));

const noteSnapshot = (overrides: Partial<IssueSnapshotResult> = {}): IssueSnapshotResult => ({
  title: "Snapshot title",
  state: { category: "open", name: "Open" },
  repository: null,
  body: "",
  attachments: [],
  ...overrides,
});

function snapshotFiles(prefix: string, count: number): IssueSnapshotResult["attachments"] {
  return Array.from({ length: count }, (_unused, index) => ({
    attachmentId: `${prefix}-${index}`,
    name: `${prefix}-${index}.txt`,
    mimeType: "text/plain",
    sizeBytes: 1,
    kind: "file" as const,
  }));
}

const neverExpires = () => new AbortController().signal;

const payloadText = (preparation: NoteSendPreparation, index = 0) =>
  preparation.status === "ready"
    ? (preparation.notes[index]!.records.note.payload as { text: string; title: string })
    : null;

describe("referencedNoteContexts", () => {
  it("keeps the notes the prompt still links, in the order the prompt names them", () => {
    expect(
      referencedNoteContexts({
        prompt: `first ${chip(beta)} then ${chip(alpha)}`,
        noteContexts: [alpha, gamma, beta],
      }),
    ).toEqual([beta, alpha]);
  });
});

describe("note chips at send", () => {
  it("stores only which note, and sends what the note says when the message is sent", async () => {
    const target = scopeThreadRef(local, ThreadId.make("note-send"));
    const store = useComposerDraftStore.getState();
    try {
      store.setPrompt(target, "Fix this:");
      addComposerDraftNoteContexts(target, [alpha]);
      const draft = store.getComposerDraft(target)!;
      expect(draft.noteContexts).toEqual([alpha]);
      expect(JSON.stringify(draft)).not.toContain("edited after the chip was added");

      const fetched: NoteChipRef[] = [];
      const preparation = await prepareNoteSend({
        notes: referencedNoteContexts(draft),
        environmentId: local,
        draftAttachmentCount: 0,
        fetchSnapshot: async (note) => {
          fetched.push(note);
          return noteSnapshot({ title: "Renamed since", body: "edited after the chip was added" });
        },
        deadline: neverExpires(),
      });

      expect(fetched).toEqual([alpha]);
      expect(payloadText(preparation)).toMatchObject({
        title: "Renamed since",
        text: "edited after the chip was added",
      });
      if (preparation.status !== "ready") throw new Error(preparation.status);
      const context = buildMessageContext({
        terminalContexts: [],
        reviewComments: [],
        previewAnnotations: [],
        notes: preparation.notes.map(({ records }) => records),
      });
      expect(context?.records).toEqual([preparation.notes[0]!.records.note]);
    } finally {
      store.clearComposerContent(target);
    }
  });

  it("reads each referenced note once, in prompt order, and skips a removed chip", async () => {
    const target = scopeThreadRef(local, ThreadId.make("note-removed"));
    const store = useComposerDraftStore.getState();
    try {
      store.setPrompt(target, "Compare");
      addComposerDraftNoteContexts(target, [alpha, beta, gamma]);
      store.setNoteContexts(target, [gamma, beta]);
      const draft = store.getComposerDraft(target)!;
      expect(draft.prompt).not.toContain(noteContextReference(alpha).contextId);

      const fetched: string[] = [];
      const preparation = await prepareNoteSend({
        notes: referencedNoteContexts(draft),
        environmentId: local,
        draftAttachmentCount: 0,
        fetchSnapshot: async (note) => {
          fetched.push(note.key);
          return noteSnapshot({ title: note.title });
        },
        deadline: neverExpires(),
      });
      expect(fetched).toEqual([beta.key, gamma.key]);
      expect(preparation.status === "ready" && preparation.notes.map(({ ref }) => ref)).toEqual([
        beta,
        gamma,
      ]);
    } finally {
      store.clearComposerContent(target);
    }
  });

  it("stops at a note that cannot be read, names it, and leaves the draft as it was", async () => {
    const target = scopeThreadRef(local, ThreadId.make("note-failed"));
    const store = useComposerDraftStore.getState();
    try {
      store.setPrompt(target, "Look at");
      addComposerDraftNoteContexts(target, [alpha, beta, gamma]);
      const before = store.getComposerDraft(target);
      const fetched: string[] = [];
      const missing = new Error("Note not found");
      const preparation = await prepareNoteSend({
        notes: referencedNoteContexts(before!),
        environmentId: local,
        draftAttachmentCount: 0,
        fetchSnapshot: async (note) => {
          fetched.push(note.key);
          if (note.key === beta.key) throw missing;
          return noteSnapshot();
        },
        deadline: neverExpires(),
      });

      expect(preparation).toEqual({ status: "failed", note: beta, error: missing });
      expect(fetched).toEqual([alpha.key, beta.key]);
      expect(useComposerDraftStore.getState().getComposerDraft(target)).toBe(before);
      if (preparation.status !== "failed") throw new Error(preparation.status);
      expect(noteSendFailureCopy(preparation).title).toContain("Beta");
    } finally {
      store.clearComposerContent(target);
    }
  });

  it("refuses a note on another machine before reading any note", async () => {
    const elsewhere = noteRef("2026-12-01-dddddddd", "Elsewhere", remote);
    let fetches = 0;
    const preparation = await prepareNoteSend({
      notes: [alpha, elsewhere],
      environmentId: local,
      draftAttachmentCount: 0,
      fetchSnapshot: async () => {
        fetches += 1;
        return noteSnapshot();
      },
      deadline: neverExpires(),
    });
    expect(preparation).toEqual({ status: "elsewhere", note: elsewhere });
    expect(fetches).toBe(0);
    if (preparation.status !== "elsewhere") throw new Error(preparation.status);
    expect(noteSendFailureCopy(preparation).description).toContain("Elsewhere");
  });

  it("treats a read still unanswered at the deadline as failed and reads nothing after it", async () => {
    const deadline = new AbortController();
    const fetched: string[] = [];
    const signals: AbortSignal[] = [];
    const pending = prepareNoteSend({
      notes: [alpha, beta],
      environmentId: local,
      draftAttachmentCount: 0,
      fetchSnapshot: (note, signal) => {
        fetched.push(note.key);
        signals.push(signal);
        return new Promise<IssueSnapshotResult>(() => {});
      },
      deadline: deadline.signal,
    });
    deadline.abort();

    const preparation = await pending;
    expect(preparation).toEqual({ status: "timed-out", note: alpha });
    expect(fetched).toEqual([alpha.key]);
    expect(signals[0]?.aborted).toBe(true);
    if (preparation.status !== "timed-out") throw new Error(preparation.status);
    expect(noteSendFailureCopy(preparation).title).toContain("Alpha");
  });

  it("counts a read the deadline interrupted as timed out, not as a server failure", async () => {
    const deadline = new AbortController();
    const preparation = await prepareNoteSend({
      notes: [alpha],
      environmentId: local,
      draftAttachmentCount: 0,
      fetchSnapshot: async () => {
        deadline.abort();
        throw new Error("interrupted");
      },
      deadline: deadline.signal,
    });
    expect(preparation).toEqual({ status: "timed-out", note: alpha });
  });

  it.each([
    { draftFiles: 98, expected: "ready" },
    { draftFiles: 99, expected: "too-many-files" },
  ])(
    "with $draftFiles draft files and two from notes, the send is $expected",
    async ({ draftFiles, expected }) => {
      const preparation = await prepareNoteSend({
        notes: [alpha],
        environmentId: local,
        draftAttachmentCount: draftFiles,
        fetchSnapshot: async () => noteSnapshot({ attachments: snapshotFiles("pending", 2) }),
        deadline: neverExpires(),
      });
      expect(preparation.status).toBe(expected);
      if (preparation.status === "too-many-files") {
        expect(preparation).toEqual({ status: "too-many-files", count: 101, max: 100 });
        expect(noteSendFailureCopy(preparation).description).toContain("100");
      } else if (preparation.status === "ready") {
        expect(preparation.attachments.map(({ id }) => id)).toEqual(["pending-0", "pending-1"]);
      }
    },
  );

  it("sends a note's files as the pending uploads the snapshot returned", async () => {
    const preparation = await prepareNoteSend({
      notes: [alpha],
      environmentId: local,
      draftAttachmentCount: 0,
      fetchSnapshot: async () =>
        noteSnapshot({
          attachments: [
            {
              attachmentId: "pending-image",
              name: "shot.png",
              mimeType: "image/png",
              sizeBytes: 12,
              kind: "image",
            },
          ],
        }),
      deadline: neverExpires(),
    });
    expect(preparation.status === "ready" && preparation.attachments).toEqual([
      {
        type: "image",
        id: "pending-image",
        name: "shot.png",
        mimeType: "image/png",
        sizeBytes: 12,
      },
    ]);
  });

  it("sends the files the server kept and names each one it left out, with the reason", async () => {
    const skipped = [
      { name: "recording.mov", sizeBytes: 60 * 1024 * 1024, reason: "file-too-large" as const },
      { name: "placeholder.txt", sizeBytes: 0, reason: "empty" as const },
    ];
    const preparation = await prepareNoteSend({
      notes: [alpha, beta],
      environmentId: local,
      draftAttachmentCount: 0,
      fetchSnapshot: async (note) =>
        note === alpha
          ? noteSnapshot({ attachments: snapshotFiles("kept", 1), skipped })
          : noteSnapshot(),
      deadline: neverExpires(),
    });

    expect(preparation.status).toBe("ready");
    if (preparation.status !== "ready") return;
    expect(preparation.attachments.map(({ id }) => id)).toEqual(["kept-0"]);
    expect(preparation.skippedFiles).toEqual(skipped.map((file) => ({ note: alpha, file })));
    const copy = skippedNoteFilesCopy(preparation.skippedFiles);
    expect(copy.title).toContain("2");
    expect(copy.description).toContain("recording.mov");
    expect(copy.description).toContain("50 MiB");
    expect(copy.description).toContain("placeholder.txt");
    expect(copy.description).toContain("empty");
  });

  it("reports nothing skipped when the snapshot left nothing out", async () => {
    const preparation = await prepareNoteSend({
      notes: [alpha],
      environmentId: local,
      draftAttachmentCount: 0,
      fetchSnapshot: async () => noteSnapshot({ attachments: snapshotFiles("kept", 1) }),
      deadline: neverExpires(),
    });
    expect(preparation.status === "ready" && preparation.skippedFiles).toEqual([]);
  });

  it("puts note chips back with the rest of a failed send", () => {
    const target = scopeThreadRef(local, ThreadId.make("note-restore"));
    const store = useComposerDraftStore.getState();
    const prompt = `See ${chip(alpha)}`;
    try {
      const snapshot = snapshotComposerSend({
        prompt,
        images: [],
        files: [],
        terminalContexts: [],
        sendableTerminalContexts: [],
        previewAnnotations: [],
        reviewComments: [],
        threadContexts: [],
        environmentContexts: [],
        slackContexts: [],
        replyTo: null,
      });
      restoreComposerDraft(target, { ...snapshot, noteContexts: [alpha] });
      expect(store.getComposerDraft(target)).toMatchObject({ prompt, noteContexts: [alpha] });
    } finally {
      store.clearComposerContent(target);
    }
  });
});

describe("linkSentNotes", () => {
  const sent = (ref: NoteChipRef, title: string) => ({
    ref,
    snapshot: noteSnapshot({ title }),
    records: { note: {} as never, files: [] },
  });

  it("links every sent note to the thread, and one failure does not stop the others", async () => {
    const threadId = ThreadId.make("sent-thread");
    const projectId = ProjectId.make("thread-project");
    const linked: unknown[] = [];
    const unlinked = await linkSentNotes({
      notes: [sent(alpha, "Alpha now"), sent(beta, "Beta now"), sent(gamma, "Gamma now")],
      threadId,
      projectId,
      readLinkMetadata: async (note) => {
        if (note.key === alpha.key) throw new Error("detail failed");
        return { url: `notes://${note.key}`, displayKey: note.key };
      },
      link: async (link) => {
        if (link.note.key === gamma.key) throw new Error("link refused");
        linked.push(link);
      },
    });

    expect(unlinked).toEqual([alpha, gamma]);
    expect(linked).toEqual([
      {
        note: beta,
        threadId,
        projectId,
        url: `notes://${beta.key}`,
        displayKey: beta.key,
        title: "Beta now",
      },
    ]);
  });
});
||||||| 163c174803

describe("approvalRedirectNotice", () => {
  const settled = {
    draftChanged: false,
    declined: true,
    approvalResponding: false,
    approvalArrived: false,
  };

  it("says the decline went through when the draft changed after it", () => {
    expect(approvalRedirectNotice({ ...settled, draftChanged: true })).toBe(
      "Approval declined. Your message changed, so it wasn't sent.",
    );
    expect(approvalRedirectNotice({ ...settled, draftChanged: true, declined: false })).toBe(
      "Your message changed, so it wasn't sent.",
    );
  });

  it("explains an approval already being answered", () => {
    expect(
      approvalRedirectNotice({ ...settled, declined: false, approvalResponding: true }),
    ).toMatch(/already being answered/);
  });

  it("explains an approval that arrived during the decline", () => {
    expect(approvalRedirectNotice({ ...settled, approvalArrived: true })).toMatch(
      /Another approval arrived/,
    );
  });

  it("stays quiet when the decline failed or the user left the thread", () => {
    expect(approvalRedirectNotice({ ...settled, declined: false })).toBeNull();
    expect(approvalRedirectNotice(settled)).toBeNull();
  });
});
=======
>>>>>>> 48308f146c
