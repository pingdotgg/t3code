import { useAtomValue } from "@effect/atom-react";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { PROVIDER_SEND_TURN_MAX_FILE_BYTES } from "@t3tools/contracts/chatAttachment";
import * as SecureStore from "expo-secure-store";
import { useMessages } from "gt-react-native";
import { useEffect, useRef } from "react";
import { Platform } from "react-native";

import { subscribeAppActive } from "../../lib/appState";
import {
  persistComposerAttachmentFile,
  type DraftComposerAttachment,
} from "../../lib/composerImages";
import { rootNavigationRef } from "../../lib/rootNavigation";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { uuidv4 } from "../../lib/uuid";
import { useProjects } from "../../state/entities";
import { steadyNavigationThreadShellsAtom } from "../../state/threads";
import {
  createNewTaskDraft,
  mergeComposerDraftContent,
  waitForComposerDraftsLoaded,
} from "../../state/use-composer-drafts";
import { useSavedRemoteConnections } from "../../state/use-remote-environment-registry";
import { useWorkspaceEnvironments } from "../../state/workspace";
import { selectWorkspaceDetail } from "../layout/workspace/workspace-detail-selection";
import {
  clearIosShareCredentials,
  consumeIosShareHandoff,
  publishIosShareCredentials,
  publishIosShareTargets,
} from "./shareBridge";
import {
  buildShareCredentialsPayload,
  buildShareTargetsPayload,
  composeHandoffDraftText,
  parseShareHandoffPayload,
  type ShareDpopKeyJwk,
  type ShareHandoffPayload,
} from "./shareBridgeModel";

const DPOP_PROOF_KEY_STORAGE_KEY = "t3code.cloud.dpop-proof-key";

async function readDpopPrivateJwk(): Promise<ShareDpopKeyJwk | null> {
  try {
    const raw = await SecureStore.getItemAsync(DPOP_PROOF_KEY_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<ShareDpopKeyJwk>;
    if (
      typeof parsed.kty === "string" &&
      typeof parsed.crv === "string" &&
      typeof parsed.x === "string" &&
      typeof parsed.y === "string" &&
      typeof parsed.d === "string"
    ) {
      return {
        kty: parsed.kty,
        crv: parsed.crv,
        x: parsed.x,
        y: parsed.y,
        d: parsed.d,
      };
    }
    return null;
  } catch {
    return null;
  }
}

async function resolveStagedHandoffAttachments(
  handoff: ShareHandoffPayload,
): Promise<ReadonlyArray<DraftComposerAttachment>> {
  if (handoff.files.length === 0) return [];
  try {
    const { File, Paths } = await import("expo-file-system");
    const sharedRoots = Object.values(Paths.appleSharedContainers ?? {}).map((dir) => dir.uri);
    const attachments: DraftComposerAttachment[] = [];

    for (const fileMeta of handoff.files) {
      let stagedUri: string | null = null;
      for (const root of sharedRoots) {
        const candidateUri = `${root.replace(/\/+$/, "")}/${fileMeta.relativePath.replace(/^\/+/, "")}`;
        const candidate = new File(candidateUri);
        if (candidate.exists) {
          stagedUri = candidateUri;
          break;
        }
      }
      if (!stagedUri) continue;

      try {
        if (fileMeta.isImage) {
          const base64 = await new File(stagedUri).base64();
          attachments.push({
            type: "image",
            id: uuidv4(),
            name: fileMeta.name,
            mimeType: fileMeta.mimeType,
            sizeBytes: fileMeta.sizeBytes,
            previewUri: `data:${fileMeta.mimeType};base64,${base64}`,
            dataUrl: `data:${fileMeta.mimeType};base64,${base64}`,
          });
        } else {
          const persistedUri = await persistComposerAttachmentFile(
            stagedUri,
            fileMeta.name,
            PROVIDER_SEND_TURN_MAX_FILE_BYTES,
          );
          attachments.push({
            type: "file",
            id: uuidv4(),
            name: fileMeta.name,
            mimeType: fileMeta.mimeType,
            sizeBytes: fileMeta.sizeBytes,
            fileUri: persistedUri,
          });
        }
      } finally {
        try {
          new File(stagedUri).delete();
        } catch {
          // Best-effort cleanup of App Group staging copy.
        }
      }
    }
    return attachments;
  } catch {
    return [];
  }
}

async function consumeAndPresentShareHandoff(): Promise<void> {
  if (Platform.OS !== "ios") return;
  const raw = await consumeIosShareHandoff();
  if (!raw) return;
  const handoff = parseShareHandoffPayload(raw);
  if (!handoff) return;

  const [composedText, attachments] = await Promise.all([
    Promise.resolve(composeHandoffDraftText(handoff)),
    resolveStagedHandoffAttachments(handoff),
  ]);
  await waitForComposerDraftsLoaded().catch(() => {});

  if (handoff.environmentId && handoff.threadId) {
    const draftKey = scopedThreadKey(
      EnvironmentId.make(handoff.environmentId),
      ThreadId.make(handoff.threadId),
    );
    if (composedText.length > 0 || attachments.length > 0) {
      mergeComposerDraftContent(draftKey, { text: composedText, attachments });
    }
    if (rootNavigationRef.isReady()) {
      rootNavigationRef.dispatch(
        selectWorkspaceDetail({
          name: "Thread",
          params: {
            environmentId: handoff.environmentId,
            threadId: handoff.threadId,
          },
        }),
      );
    }
    return;
  }

  if (handoff.environmentId && handoff.projectId) {
    const draftId = createNewTaskDraft({
      environmentId: EnvironmentId.make(handoff.environmentId),
      projectId: ProjectId.make(handoff.projectId),
    });
    if (composedText.length > 0 || attachments.length > 0) {
      mergeComposerDraftContent(draftId, { text: composedText, attachments });
    }
    if (rootNavigationRef.isReady()) {
      rootNavigationRef.dispatch(
        selectWorkspaceDetail({
          name: "Thread",
          params: {
            draft: {
              requestId: uuidv4(),
              environmentId: handoff.environmentId,
              projectId: handoff.projectId,
              draftId,
            },
          },
        }),
      );
    }
  }
}

/**
 * Keeps the iOS Share Extension's App Group targets and shared Keychain credentials in sync
 * and consumes any "Continue in Cue" handoffs when Cue returns to the foreground.
 */
export function ShareBridgeCoordinator() {
  const m = useMessages();
  const projects = useProjects();
  const threads = useAtomValue(steadyNavigationThreadShellsAtom);
  const { savedConnectionsById } = useSavedRemoteConnections();
  const workspaceEnvironments = useWorkspaceEnvironments();

  const lastTargetsJsonRef = useRef<string | null>(null);
  const lastCredentialsJsonRef = useRef<string | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- mirrors active threads and projects to the iOS App Group container for the standalone Share Extension process
  useEffect(() => {
    if (Platform.OS !== "ios") return;
    const connectedEnvironmentIds = new Set(
      workspaceEnvironments
        .filter((env) => env.isEnabled && env.connectionState === "connected")
        .map((env) => String(env.environmentId)),
    );
    const payload = buildShareTargetsPayload(
      {
        threads,
        projects,
        savedConnectionsById,
        connectedEnvironmentIds,
      },
      m,
    );
    const encoded = JSON.stringify(payload);
    if (encoded === lastTargetsJsonRef.current) return;
    lastTargetsJsonRef.current = encoded;
    void publishIosShareTargets(encoded);
  }, [m, projects, savedConnectionsById, threads, workspaceEnvironments]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- syncs environment HTTP credentials into the iOS shared Keychain so the Share Extension can send directly
  useEffect(() => {
    if (Platform.OS !== "ios") return;
    let cancelled = false;
    void (async () => {
      const connections = Object.values(savedConnectionsById);
      if (connections.length === 0) {
        if (lastCredentialsJsonRef.current !== "") {
          lastCredentialsJsonRef.current = "";
          await clearIosShareCredentials();
        }
        return;
      }
      const needsDpop = connections.some(
        (connection) =>
          connection.authenticationMethod === "dpop" || connection.relayManaged === true,
      );
      const dpopPrivateJwk = needsDpop ? await readDpopPrivateJwk() : null;
      if (cancelled) return;
      const payload = buildShareCredentialsPayload({
        savedConnectionsById,
        dpopPrivateJwk,
      });
      const encoded = JSON.stringify(payload);
      if (encoded === lastCredentialsJsonRef.current) return;
      lastCredentialsJsonRef.current = encoded;
      await publishIosShareCredentials(encoded);
    })();
    return () => {
      cancelled = true;
    };
  }, [savedConnectionsById]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- ingests "Continue in Cue" handoff payloads staged in the App Group when Cue foregrounds
  useEffect(() => {
    if (Platform.OS !== "ios") return;
    void consumeAndPresentShareHandoff();
    return subscribeAppActive(() => {
      void consumeAndPresentShareHandoff();
    });
  }, []);

  return null;
}
