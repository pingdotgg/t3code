import { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";

import type { DraftComposerAttachment } from "../../lib/composerImages";

const state = vi.hoisted(() => ({
  removedFiles: [] as string[],
  alerts: [] as { buttons?: { text: string; onPress?: () => void }[] }[],
  conversion: null as null | ((attachments: ReadonlyArray<DraftComposerAttachment>) => void),
}));

vi.mock("react", () => ({
  useCallback: (callback: unknown) => callback,
  useRef: (current: unknown) => ({ current }),
}));
vi.mock("../../components/ui/Dialog", () => ({
  alert: (_title: string, _message: string, buttons?: { text: string; onPress?: () => void }[]) =>
    state.alerts.push({ buttons }),
}));
vi.mock("expo-file-system", () => ({}));
vi.mock("../../lib/composerImages", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/composerImages")>()),
  convertPastedImagesToAttachments: () =>
    new Promise<{ attachments: ReadonlyArray<DraftComposerAttachment>; error: null }>((resolve) => {
      state.conversion = (attachments) => resolve({ attachments, error: null });
    }),
  removePersistedComposerAttachmentFile: async (uri: string) => {
    state.removedFiles.push(uri);
  },
}));
vi.mock("../../lib/uuid", () => ({ uuidv4: () => "uuid", randomHex: () => "0000" }));
vi.mock("../../state/thread-outbox-removal", () => ({ removeThreadOutboxMessage: vi.fn() }));
vi.mock("../../state/use-thread-outbox", () => ({
  editingQueuedMessageIdsAtom: "editing",
  holdEditingQueuedMessage: vi.fn(),
  releaseEditingQueuedMessage: vi.fn(),
}));

import { appAtomRegistry } from "../../state/atom-registry";
import { buildPendingNewTasks } from "../../state/pending-new-tasks-model";
import { useComposerAttachmentActions } from "../../state/use-composer-attachment-actions";
import {
  composerDraftsAtom,
  createNewTaskDraft,
  getComposerDraftSnapshot,
  setComposerDraftText,
} from "../../state/use-composer-drafts";
import { usePendingTaskListActions } from "./usePendingTaskListActions";

it("discarding a draft cancels an image paste still converting in its open composer", async () => {
  const draftKey = createNewTaskDraft({
    environmentId: EnvironmentId.make("environment"),
    projectId: ProjectId.make("project"),
  });
  setComposerDraftText(draftKey, "Fix the login bug");
  const [row] = buildPendingNewTasks({
    queuedMessages: [],
    drafts: appAtomRegistry.get(composerDraftsAtom),
    sendGate: {
      connectedEnvironmentIds: new Set(),
      operableEnvironmentIds: new Set(),
      shellStatuses: new Map(),
      retryingMessageIds: {},
    },
  });
  expect(row?.kind === "draft" && row.draftKey).toBe(draftKey);

  const composer = useComposerAttachmentActions({ draftKey, serverConfig: null });
  const pasted = composer.onNativePasteImages(["file:///photo.png"]);
  usePendingTaskListActions(() => undefined).confirmDeletePendingTask(row!);
  const cleared = new Promise<void>((resolve) => {
    const unsubscribe = appAtomRegistry.subscribe(composerDraftsAtom, (drafts) => {
      if (drafts[draftKey]?.text) return;
      unsubscribe();
      resolve();
    });
  });
  state.alerts[0]?.buttons?.find((button) => button.text === "Discard")?.onPress?.();
  await cleared;

  state.conversion?.([
    {
      id: "photo",
      type: "image",
      name: "photo.png",
      mimeType: "image/png",
      sizeBytes: 4,
      fileUri: "file:///cache/photo.png",
      previewUri: "file:///cache/photo.png",
    },
  ]);
  const pasteSucceeded = await pasted;

  expect(getComposerDraftSnapshot(draftKey).attachments.map(({ name }) => name)).toEqual([]);
  expect(pasteSucceeded).toBe(false);
  expect(state.removedFiles).toEqual(["file:///cache/photo.png"]);
});
