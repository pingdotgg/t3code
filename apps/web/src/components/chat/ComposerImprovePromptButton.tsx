import type { EnvironmentId } from "@t3tools/contracts";
import {
  promptImprovementFailureDetail,
  watchPromptImprovement,
} from "@t3tools/client-runtime/prompt-improvement";
import { useAtomValue } from "@effect/atom-react";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { useGT } from "gt-react";
import { PenLineIcon } from "lucide-react";
import { useLayoutEffect, useRef, useState } from "react";

import {
  type ComposerThreadTarget,
  readComposerDraftPrompt,
  useComposerDraftStore,
} from "~/composerDraftStore";
import { useServerConfigs } from "~/state/entities";
import { formatEnvironmentQueryError } from "~/state/query";
import { serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";

/**
 * Rewrites the draft's text with the prompt improvement model; attachments stay as they are.
 * Inline chips travel as their Markdown links, which the server requires the model to keep.
 */
export function ComposerImprovePromptButton(props: {
  environmentId: EnvironmentId;
  disabled: boolean;
  draftTarget: ComposerThreadTarget;
  /** Returns false when the composer no longer shows `original`, so the rewrite is dropped. */
  onImproved: (original: string, improved: string) => boolean;
}) {
  const gt = useGT();
  const activeRun = useRef<ReturnType<typeof watchPromptImprovement> | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the caller keys this by draft, so unmounting also covers showing another draft; a late result must not touch it
  useLayoutEffect(
    () => () => {
      activeRun.current?.dispose();
      activeRun.current = null;
    },
    [],
  );
  const canImprove = useAtomValue(
    serverEnvironment.improvePrompt.permissionAtom(props.environmentId),
  );
  const supported =
    useServerConfigs().get(props.environmentId)?.environment.capabilities.promptImprovement ===
    true;
  const improve = useAtomCommand(serverEnvironment.improvePrompt, { reportFailure: false });
  const [running, setRunning] = useState(false);
  const label = gt`Improve prompt`;
  const run = async () => {
    const draftTarget = props.draftTarget;
    const readText = () => readComposerDraftPrompt(draftTarget) ?? "";
    if (running || readText().trim().length === 0) return;
    const watch = watchPromptImprovement({ readText, subscribe: useComposerDraftStore.subscribe });
    activeRun.current = watch;
    const { original } = watch;
    setRunning(true);
    const result = await improve({
      environmentId: props.environmentId,
      input: { prompt: original },
    });
    setRunning(false);
    const state = watch.finish();
    if (activeRun.current === watch) activeRun.current = null;
    if (state === "gone") return;
    if (AsyncResult.isSuccess(result)) {
      if (state === "edited" || !props.onImproved(original, result.value.prompt)) {
        toastManager.add({
          type: "info",
          title: gt`Draft changed while improving`,
          description: gt`Your edits were kept. Improve the prompt again to use them.`,
        });
      }
      return;
    }
    toastManager.add({
      type: "error",
      title: gt`Could not improve prompt`,
      description:
        promptImprovementFailureDetail(Cause.squash(result.cause)) ??
        formatEnvironmentQueryError(result.cause),
    });
  };
  if (!supported) return null;
  return (
    <SharedTooltipTrigger
      label={label}
      render={
        <Button
          type="button"
          size="icon-sm"
          variant="ghost"
          aria-label={label}
          aria-busy={running}
          disabled={props.disabled || running || !canImprove}
          onPointerDown={(event) => event.preventDefault()}
          onClick={() => void run()}
          className="shrink-0"
        >
          {running ? <Spinner aria-hidden /> : <PenLineIcon />}
        </Button>
      }
    />
  );
}
