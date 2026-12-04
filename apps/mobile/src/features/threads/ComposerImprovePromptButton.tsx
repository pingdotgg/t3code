import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  promptImprovementFailureDetail,
  watchPromptImprovement,
} from "@t3tools/client-runtime/prompt-improvement";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { useGT } from "gt-react-native";
import { useFocusEffect } from "@react-navigation/native";
import { useCallback, useRef, useState } from "react";

import * as Dialog from "../../components/ui/Dialog";
import { m } from "../../i18n/messages";
import { appAtomRegistry } from "../../state/atom-registry";
import { useEnvironmentServerConfig } from "../../state/entities";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  composerDraftsAtom,
  getComposerDraftSnapshot,
  setComposerDraftText,
} from "../../state/use-composer-drafts";
import { VoiceActionButton } from "../voice-input/ComposerDictationControl";

/** Rewrites the draft's text with the prompt improvement model; attachments stay as they are. */
export function ComposerImprovePromptButton(props: {
  readonly size?: "regular" | "large";
  readonly environmentId: EnvironmentId;
  readonly draftKey: string;
  readonly disabled: boolean;
  readonly onReplaced: (text: string) => void;
}) {
  const gt = useGT();
  const activeRun = useRef<ReturnType<typeof watchPromptImprovement> | null>(null);
  // The caller keys this by draft, so unmounting covers a draft switch. Pushing another thread
  // keeps this one mounted with the same draft, so a blur ends the run too.
  useFocusEffect(
    useCallback(
      () => () => {
        activeRun.current?.dispose();
        activeRun.current = null;
      },
      [],
    ),
  );
  const supported =
    useEnvironmentServerConfig(props.environmentId)?.environment.capabilities.promptImprovement ===
    true;
  const improve = useAtomCommand(serverEnvironment.improvePrompt, { reportFailure: false });
  const [running, setRunning] = useState(false);
  const run = async () => {
    const draftKey = props.draftKey;
    const readText = () => getComposerDraftSnapshot(draftKey).text;
    if (running || readText().trim().length === 0) return;
    const watch = watchPromptImprovement({
      readText,
      subscribe: (listener) => appAtomRegistry.subscribe(composerDraftsAtom, listener),
    });
    activeRun.current = watch;
    setRunning(true);
    const result = await improve({
      environmentId: props.environmentId,
      input: { prompt: watch.original },
    });
    setRunning(false);
    const state = watch.finish();
    if (activeRun.current === watch) activeRun.current = null;
    // Another draft or screen is showing, or none: an alert now would describe the wrong one.
    if (state === "gone") return;
    if (AsyncResult.isFailure(result)) {
      const cause = squashAtomCommandFailure(result);
      Dialog.alert(
        gt`Could not improve prompt`,
        promptImprovementFailureDetail(cause) ??
          (cause instanceof Error
            ? (errorDisplayMessage(cause, m) ?? cause.message)
            : gt`Try again.`),
      );
      return;
    }
    // Typing while the model ran wins; the rewrite would discard those edits.
    if (state === "edited") {
      Dialog.alert(
        gt`Draft changed while improving`,
        gt`Your edits were kept. Improve the prompt again to use them.`,
      );
      return;
    }
    setComposerDraftText(draftKey, result.value.prompt);
    props.onReplaced(result.value.prompt);
  };
  if (!supported) return null;
  return (
    <VoiceActionButton
      size={props.size}
      accessibilityLabel={gt`Improve prompt`}
      icon="pencil"
      loading={running}
      disabled={props.disabled || running}
      onPress={() => void run()}
    />
  );
}
