import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { T, useGT, useMessages } from "gt-react";

import { DesignPanel } from "~/components/design/DesignPanel";
import { stackedThreadToast, toastManager } from "~/components/ui/toast";
import { artifactEnvironment } from "~/state/artifacts";
import { useAtomCommand } from "~/state/use-atom-command";

import { openArtifact, showArtifact, useOpenArtifactId } from "./artifactPanel";
import { ArtifactRow } from "./ArtifactRow";
import { useArtifactAccess } from "./artifactSupport";
import { ArtifactView } from "./ArtifactView";

interface ArtifactsPanelProps {
  readonly environmentId: EnvironmentId;
  readonly threadRef: ScopedThreadRef;
  readonly workspaceRoot: string;
  readonly workspaceMutationId: string | null;
}

/** A thread's artifacts, and below them the files it wrote but never published. */
export function ArtifactsPanel(props: ArtifactsPanelProps) {
  const { canRead } = useArtifactAccess(props.environmentId);
  // A machine on an older version still lists the thread's files.
  return canRead ? <SupportedPanel {...props} /> : <DesignPanel {...props} />;
}

function SupportedPanel(props: ArtifactsPanelProps) {
  const { environmentId, threadRef } = props;
  const openId = useOpenArtifactId(threadRef);
  if (openId !== null) {
    return (
      <ArtifactView
        key={openId}
        environmentId={environmentId}
        artifactId={openId}
        threadRef={threadRef}
        onBack={() => showArtifact(threadRef, null)}
      />
    );
  }
  return <ThreadArtifacts {...props} />;
}

function ThreadArtifacts(props: ArtifactsPanelProps) {
  const { environmentId, threadRef } = props;
  const gt = useGT();
  const messages = useMessages();
  const { canEdit } = useArtifactAccess(environmentId);
  const keep = useAtomCommand(artifactEnvironment.keep, { reportFailure: false });
  const listed = AsyncResult.getOrElse(
    useAtomValue(
      artifactEnvironment.list({ environmentId, input: { threadId: threadRef.threadId } }),
    ),
    () => null,
  );
  const artifacts = listed?.artifacts ?? [];
  const published = new Set(artifacts.map((artifact) => artifact.latest.fileName));

  return (
    <DesignPanel
      {...props}
      hiddenNames={published}
      before={
        artifacts.length === 0 ? null : (
          <section className="flex flex-col gap-0.5 px-2 pt-3">
            {artifacts.map((artifact) => (
              <ArtifactRow
                key={artifact.id}
                environmentId={environmentId}
                artifact={artifact}
                onOpen={() => showArtifact(threadRef, artifact.id)}
              />
            ))}
          </section>
        )
      }
      heading={
        artifacts.length === 0 ? null : (
          <h3 className="px-4 pt-5 text-xs font-medium text-muted-foreground">
            <T>Other files this chat made</T>
          </h3>
        )
      }
      onKeep={
        canEdit
          ? async (path) => {
              const result = await keep({
                environmentId,
                input: { threadId: threadRef.threadId, path },
              });
              if (result._tag === "Success") {
                openArtifact(threadRef, result.value.id);
                return;
              }
              toastManager.add(
                stackedThreadToast({
                  type: "error",
                  title: gt`Could not keep this file`,
                  description:
                    thrownErrorMessage(squashAtomCommandFailure(result), messages) ??
                    gt`Please try again.`,
                }),
              );
            }
          : undefined
      }
    />
  );
}
