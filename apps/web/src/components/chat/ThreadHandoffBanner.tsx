import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { environmentTurnedOff } from "@t3tools/client-runtime/state/connections";
import {
  threadAwaitsAdoption,
  threadHandoffClosesComposer,
} from "@t3tools/client-runtime/state/peerLinks";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { Navigate, useNavigate } from "@tanstack/react-router";
import { msg, useGT, mSource } from "gt-react";
import { ArrowUpRightIcon, DownloadIcon, MonitorUpIcon, TriangleAlertIcon } from "lucide-react";
import { useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { describeDraftContext } from "@t3tools/shared/composerContextReferences";

import { environmentCatalog } from "~/connection/catalog";
import type { MessageResolver } from "~/i18n/messages";
import { useAssetUrlRefresh } from "~/assets/assetUrls";
import { savePreviewDownload } from "~/browser/savePreviewDownload";
import type { EnvironmentId } from "@t3tools/contracts";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { useConnectedEnvironmentIds } from "~/state/environments";
import {
  canMoveThreadsAtom,
  dismissedThreadHandoffsAtom,
  openThreadHandoffDialog,
  threadHandoffEnvironment,
} from "~/state/threadHandoff";
import { useAtomCommand } from "~/state/use-atom-command";
import {
  threadDrafts,
  threadHasUnsentDraft,
  useComposerDraftStore,
} from "../../composerDraftStore";
import { linkedThreadRouteParams } from "../../linkedThreadSurface";
import { buildThreadRouteParams } from "../../threadRoutes";
import { buildMessageContext } from "../../lib/composerContextRecords";
import { Button } from "../ui/button";
import { stackedThreadToast, toastManager } from "../ui/toast";
import type { ComposerBannerStackItem } from "./ComposerBannerStack";

function HandoffDraftAttachment({
  name,
  file,
  dataUrl,
  mimeType,
  upload,
}: {
  readonly name: string;
  readonly file?: File | null;
  readonly dataUrl?: string;
  readonly mimeType: string;
  readonly upload?: { readonly id: string; readonly environmentId: EnvironmentId };
}) {
  const gt = useGT();
  const resolve = useAssetUrlRefresh(
    upload?.environmentId ?? null,
    upload
      ? {
          _tag: "attachment",
          attachmentId: upload.id,
          fileName: name,
          mimeType,
          disposition: "attachment",
        }
      : null,
  );
  if (!file && !dataUrl && !upload) return <div>{name}</div>;
  const download = async () => {
    let contents: Blob | null | undefined = file;
    if (!contents && !dataUrl) {
      const remote = await resolve();
      if (remote) {
        const response = await fetch(remote);
        if (response.ok) contents = await response.blob();
      }
    }
    const local = contents ? URL.createObjectURL(contents) : null;
    const url = local ?? dataUrl ?? null;
    if (url === null)
      throw new Error(gt`This attachment is no longer available. Attach the file again.`);
    await savePreviewDownload(url, name).finally(() => {
      if (local !== null) setTimeout(() => URL.revokeObjectURL(local), 1_000);
    });
  };
  return (
    <Button
      variant="ghost"
      size="xs"
      title={name}
      onClick={() => {
        void download().catch((error: unknown) => {
          toastManager.add({
            type: "error",
            title: error instanceof Error ? error.message : gt`An error occurred.`,
          });
        });
      }}
    >
      <DownloadIcon />
      <span className="truncate">{name}</span>
    </Button>
  );
}

type HandoffShell = Pick<EnvironmentThreadShell, "environmentId" | "id" | "handoff"> & {
  readonly linkOrigin?: EnvironmentThreadShell["linkOrigin"];
};

/** Why the composer is closed while a thread moves away, or null when it is open. */
export function threadHandoffSendBlockReason(
  shell: Pick<EnvironmentThreadShell, "handoff"> | null | undefined,
  resolve: MessageResolver = mSource,
): string | null {
  const handoff = shell?.handoff;
  if (!threadHandoffClosesComposer(handoff)) return null;
  return handoff.state === "departing"
    ? resolve(msg`Moving to ${{ machine: handoff.label }}`)
    : resolve(msg`Continues on ${{ machine: handoff.label }}`);
}

/**
 * Takes the client to where a moved thread continues, so the conversation reads as one thread:
 * its own connection to that machine when it has one, else a view over the link that pairs
 * with the machine by itself. A machine the user switched off is not followed: this copy stays.
 */
export function ThreadHandoffFollower({
  shell,
}: {
  readonly shell: HandoffShell | null | undefined;
}) {
  const connected = useConnectedEnvironmentIds();
  const catalog = useAtomValue(environmentCatalog.catalogValueAtom);
  const hasDraft = useComposerDraftStore(
    (state) =>
      shell != null && threadHasUnsentDraft(state, scopeThreadRef(shell.environmentId, shell.id)),
  );
  const handoff = shell?.handoff;
  if (
    shell == null ||
    handoff?.state !== "departed" ||
    handoff.continuationPrompt !== undefined ||
    hasDraft ||
    environmentTurnedOff(catalog, handoff.environmentId)
  )
    return null;
  const there = scopeThreadRef(handoff.environmentId, handoff.threadId);
  return connected.includes(handoff.environmentId) ? (
    <Navigate to="/$environmentId/$threadId" params={buildThreadRouteParams(there)} replace />
  ) : (
    <Navigate
      to="/linked/$viaEnvironmentId/$linkedEnvironmentId/$linkedThreadId"
      params={linkedThreadRouteParams({ viaEnvironmentId: shell.environmentId, ...there })}
      search={{ connect: true }}
      replace
    />
  );
}

/**
 * The notice for a thread's move to a linked machine: waiting (with a way to keep it here),
 * under way, moved (with a way to open it there), or failed (with a way to try again).
 */
export function useThreadHandoffBannerItem(
  shell: HandoffShell | null | undefined,
): ComposerBannerStackItem | null {
  const gt = useGT();
  const navigate = useNavigate();
  const cancel = useAtomCommand(threadHandoffEnvironment.cancel, { reportFailure: false });
  const adopt = useAtomCommand(threadHandoffEnvironment.adopt, { reportFailure: false });
  const [adopting, setAdopting] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const connected = useConnectedEnvironmentIds();
  const dismissed = useAtomValue(dismissedThreadHandoffsAtom);
  const drafts = useComposerDraftStore(
    useShallow((state) =>
      shell?.handoff?.state !== "departed"
        ? {}
        : threadDrafts(state, scopeThreadRef(shell.environmentId, shell.id)),
    ),
  );
  const canMove = useAtomValue(
    canMoveThreadsAtom(shell?.environmentId ?? ("" as HandoffShell["environmentId"])),
  );
  // Adopting is local to this machine, so it does not need linked environments switched on.
  const canAdopt = useAtomValue(
    threadHandoffEnvironment.adopt.permissionAtom(shell?.environmentId ?? null),
  );
  const handoff = shell?.handoff ?? null;
  if (shell != null && handoff === null && threadAwaitsAdoption(shell)) {
    const origin = shell.linkOrigin?.label ?? "";
    return {
      id: `thread-handoff:${shell.id}:adopt`,
      variant: "info",
      icon: <MonitorUpIcon />,
      title: gt`This thread was moved here over a limited link`,
      description: gt`Its agent can change only what ${{ origin }} started here and cannot use this machine's links, until you make it a normal thread.`,
      ...(canAdopt
        ? {
            actions: (
              <Button
                size="xs"
                variant="ghost"
                disabled={adopting}
                onClick={() => {
                  setAdopting(true);
                  void adopt({
                    environmentId: shell.environmentId,
                    input: { threadId: shell.id },
                  }).then((result) => {
                    setAdopting(false);
                    if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
                    const error = squashAtomCommandFailure(result);
                    toastManager.add(
                      stackedThreadToast({
                        type: "error",
                        title: gt`Could not make it a normal thread`,
                        ...(error instanceof Error ? { description: error.message } : {}),
                      }),
                    );
                  });
                }}
              >
                {gt`Make it a normal thread`}
              </Button>
            ),
          }
        : {}),
    };
  }
  if (shell == null || handoff === null) return null;
  const id = `thread-handoff:${shell.id}:${handoff.handoffId}:${handoff.state}`;
  const icon = <MonitorUpIcon />;
  const machine = handoff.label;
  const keepHereAction = (
    <Button
      size="xs"
      variant="ghost"
      disabled={cancelling || !canMove}
      onClick={() => {
        setCancelling(true);
        void cancel({
          environmentId: shell.environmentId,
          input: { threadId: shell.id },
        }).then((result) => {
          setCancelling(false);
          if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
          const error = squashAtomCommandFailure(result);
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: gt`Could not cancel the move`,
              ...(error instanceof Error ? { description: error.message } : {}),
            }),
          );
        });
      }}
    >
      {gt`Keep it here`}
    </Button>
  );
  switch (handoff.state) {
    case "pending":
      return {
        id,
        variant: "info",
        icon,
        title: gt`Moving to ${{ machine }} when this turn ends`,
        description: gt`Sending a message keeps it here instead.`,
        actions: keepHereAction,
      };
    case "departing":
      return {
        id,
        variant: "info",
        icon,
        title: gt`Moving to ${{ machine }}…`,
        actions: keepHereAction,
      };
    case "departed": {
      const there = scopeThreadRef(handoff.environmentId, handoff.threadId);
      const entries = Object.entries(drafts);
      return {
        id,
        variant: "info",
        icon,
        title: gt`This thread continues on ${{ machine }}`,
        description: (
          <div className="whitespace-pre-wrap select-text">
            <div>
              {handoff.continuationPrompt === undefined
                ? gt`This copy is read-only.`
                : gt`The thread moved, but automatic continuation did not start. Open it on the other machine and send this prompt:\n\n${{ prompt: handoff.continuationPrompt }}`}
            </div>
            {entries.length > 0 ? (
              <div>
                {gt`Unsent drafts on this device were not moved. Copy them before continuing.`}
              </div>
            ) : null}
            {entries.map(([key, draft]) => (
              <div key={key}>
                <div>
                  {describeDraftContext(draft.prompt, buildMessageContext(draft)?.records ?? [])}
                </div>
                {[...draft.images, ...draft.files].map((item) => (
                  <HandoffDraftAttachment
                    key={item.id}
                    name={item.name}
                    mimeType={item.mimeType}
                    file={item.file}
                    {...("uploadedAttachmentId" in item &&
                    item.uploadedAttachmentId &&
                    item.uploadEnvironmentId
                      ? {
                          upload: {
                            id: item.uploadedAttachmentId,
                            environmentId: item.uploadEnvironmentId,
                          },
                        }
                      : {})}
                  />
                ))}
                {draft.persistedAttachments
                  .filter((item) => !draft.images.some((image) => image.id === item.id))
                  .map((item) => (
                    <HandoffDraftAttachment
                      key={item.id}
                      name={item.name}
                      mimeType={item.mimeType}
                      dataUrl={item.dataUrl}
                    />
                  ))}
                {draft.previewAnnotations.map((annotation) =>
                  annotation.screenshot?.dataUrl ? (
                    <HandoffDraftAttachment
                      key={annotation.id}
                      name={`${annotation.id}.png`}
                      mimeType="image/png"
                      dataUrl={annotation.screenshot.dataUrl}
                    />
                  ) : null,
                )}
              </div>
            ))}
          </div>
        ),
        actions: (
          <Button
            size="xs"
            variant="ghost"
            onClick={() =>
              // Without a connection to that machine, this one reads the thread over its link.
              void (connected.includes(handoff.environmentId)
                ? navigate({
                    to: "/$environmentId/$threadId",
                    params: buildThreadRouteParams(there),
                  })
                : navigate({
                    to: "/linked/$viaEnvironmentId/$linkedEnvironmentId/$linkedThreadId",
                    params: linkedThreadRouteParams({
                      viaEnvironmentId: shell.environmentId,
                      ...there,
                    }),
                  }))
            }
          >
            {gt`Open on ${{ machine }}`}
            <ArrowUpRightIcon />
          </Button>
        ),
      };
    }
    case "failed":
      if (dismissed.has(handoff.handoffId)) return null;
      return {
        id,
        variant: "error",
        icon: <TriangleAlertIcon />,
        title: gt`Could not move to ${{ machine }}`,
        description: handoff.lastError,
        ...(canMove
          ? {
              actions: (
                <Button
                  size="xs"
                  variant="ghost"
                  onClick={() =>
                    openThreadHandoffDialog(scopeThreadRef(shell.environmentId, shell.id))
                  }
                >
                  {gt`Try again`}
                </Button>
              ),
            }
          : {}),
        dismissLabel: gt`Dismiss`,
        onDismiss: () => {
          // Hidden here at once; clearing it on the environment closes it on every client.
          appAtomRegistry.set(
            dismissedThreadHandoffsAtom,
            new Set([...dismissed, handoff.handoffId]),
          );
          void cancel({
            environmentId: shell.environmentId,
            input: { threadId: shell.id, handoffId: handoff.handoffId },
          });
        },
      };
  }
}
