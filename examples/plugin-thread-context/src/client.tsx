import { useFeatureClient } from "@t3tools/plugin-api/feature-client";
import type { FeaturePluginIdentity } from "@t3tools/plugin-api/feature";
import {
  ComposerParts,
  useComposerController,
  type ComposerController,
  type UiPlugin,
} from "@t3tools/plugin-api/ui";
import { useEffect, useRef, useState } from "react";

import { threadContextIdentity } from "./identity.ts";
import { threadContextOperation } from "./operation.ts";
import styles from "./thread-context.module.css";

function InsertThreadContext({ identity }: { readonly identity: FeaturePluginIdentity }) {
  const client = useFeatureClient();
  const { controller, snapshot, actions } = useComposerController();
  const pending = useRef<AbortController | null>(null);
  const mounted = useRef(false);
  const [busyOwner, setBusyOwner] = useState<ComposerController | null>(null);
  const [feedback, setFeedback] = useState<{
    readonly owner: ComposerController;
    readonly message: string;
  } | null>(null);
  const busy = busyOwner === controller;
  const feedbackMessage = feedback?.owner === controller ? feedback.message : null;
  const scope =
    snapshot.projectId === null || snapshot.threadId === null
      ? null
      : {
          environmentId: snapshot.environmentId,
          projectId: snapshot.projectId,
          threadId: snapshot.threadId,
        };
  const availability =
    scope === null ? null : client.availability(identity, threadContextOperation, scope);
  const available = availability?.available === true;
  const message =
    availability !== null && !availability.available
      ? availability.code === "incompatible"
        ? "Thread context needs a matching plugin release on this environment."
        : "Thread context is unavailable for this environment."
      : feedbackMessage;

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      pending.current?.abort();
      pending.current = null;
    };
  }, []);

  const insertContext = async () => {
    const captured = controller.getSnapshot();
    if (
      pending.current !== null ||
      !captured.canEdit ||
      captured.projectId === null ||
      captured.threadId === null
    ) {
      return;
    }
    const abort = new AbortController();
    pending.current = abort;
    setBusyOwner(controller);
    setFeedback(null);
    // Submission readiness also advances revision without changing the editable draft.
    const unchanged = () => {
      const current = controller.getSnapshot();
      return (
        current.environmentId === captured.environmentId &&
        current.projectId === captured.projectId &&
        current.threadId === captured.threadId &&
        current.draftKey === captured.draftKey &&
        current.text === captured.text &&
        current.attachmentCount === captured.attachmentCount &&
        current.canEdit
      );
    };
    const unsubscribe = controller.subscribe(() => {
      if (!unchanged()) abort.abort();
    });
    try {
      const result = await client.invoke(
        identity,
        threadContextOperation,
        {},
        {
          scope: {
            environmentId: captured.environmentId,
            projectId: captured.projectId,
            threadId: captured.threadId,
          },
          signal: abort.signal,
        },
      );
      if (abort.signal.aborted || !mounted.current || !unchanged()) return;
      if (result.ok) {
        const inserted = actions.appendText(
          `${result.value.projectLabel ?? "Project"}: ${result.value.projectTitle}\n${result.value.threadLabel ?? "Thread"}: ${result.value.threadTitle}`,
        );
        if (inserted !== false)
          setFeedback({ owner: controller, message: "Thread context inserted." });
      } else {
        setFeedback({
          owner: controller,
          message: "Thread context is unavailable for this environment.",
        });
      }
    } catch {
      if (!abort.signal.aborted && mounted.current && unchanged()) {
        setFeedback({
          owner: controller,
          message: "Thread context is unavailable for this environment.",
        });
      }
    } finally {
      unsubscribe();
      if (pending.current === abort) {
        pending.current = null;
        if (mounted.current) setBusyOwner(null);
      }
    }
  };

  return (
    <div className={styles.action} data-testid="federated-thread-context-item">
      <ComposerParts.ActionButton
        data-testid="federated-thread-context"
        disabled={busy || !snapshot.canEdit || !available}
        onClick={() => void insertContext()}
      >
        {busy ? "Reading thread…" : "Insert thread context"}
      </ComposerParts.ActionButton>
      {message !== null && (
        <span className={styles.status} role="status" data-testid="federated-thread-context-status">
          {message}
        </span>
      )}
    </div>
  );
}

export function createThreadContextUiPlugin(identity: FeaturePluginIdentity): UiPlugin {
  return {
    ...identity,
    target: "web",
    contributions: [
      {
        localId: "context",
        kind: "toolbar",
        Component: function ThreadContextAction() {
          return <InsertThreadContext identity={identity} />;
        },
      },
    ],
  };
}

export const uiPlugin = createThreadContextUiPlugin(threadContextIdentity);

export const runtimeIdentity = { useState, useComposerController, ComposerParts, useFeatureClient };
