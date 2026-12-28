import {
  appendAssistantCitation,
  canReceiveParentCitation,
  subagentCitationParent,
} from "@t3tools/client-runtime/composer-editor/assistant-citations";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { AssistantCitation } from "@t3tools/contracts/assistantCitations";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { useGT } from "gt-react-native";
import * as Dialog from "../../components/ui/Dialog";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { useStableCallback } from "../../lib/useStableCallback";
import { appAtomRegistry } from "../../state/atom-registry";
import { useQuietThreadShellSelector } from "../../state/entities";
import { readEnvironmentScope, useEnvironmentScope } from "../../state/session";
import { environmentThreadShells } from "../../state/threads";
import {
  composerDraftsLoadedAtom,
  getComposerDraftSnapshot,
  setComposerDraftText,
} from "../../state/use-composer-drafts";
import { voiceInputAtom } from "../voice-input/VoiceInputProvider";

export function useParentCitation(thread: EnvironmentThreadShell | null) {
  const gt = useGT();
  const parent = subagentCitationParent(thread);
  const writable = useQuietThreadShellSelector(parent, canReceiveParentCitation);
  const allowed = useEnvironmentScope(parent?.environmentId ?? null, AuthOrchestrationOperateScope);
  const canCiteInParent = writable && allowed;
  const cite = useStableCallback(
    (citation: AssistantCitation, citeHere?: () => boolean, onInserted?: () => void) => {
      const insertHere = () => {
        if (citeHere?.()) onInserted?.();
      };
      if (!parent || !canCiteInParent) return insertHere();
      const key = scopedThreadKey(parent.environmentId, parent.threadId);
      void Dialog.choose(gt`Cite selection`, [
        ...(citeHere ? [{ text: gt`Cite in this chat`, onPress: insertHere }] : []),
        {
          text: gt`Cite in parent chat`,
          onPress: () => {
            const voice = appAtomRegistry.get(voiceInputAtom).session.getSnapshot();
            if (
              !appAtomRegistry.get(composerDraftsLoadedAtom) ||
              !readEnvironmentScope(parent.environmentId, AuthOrchestrationOperateScope) ||
              !canReceiveParentCitation(
                appAtomRegistry.get(environmentThreadShells.quietThreadShellAtom(parent)),
              ) ||
              voice.pendingSendOwnerKey === key ||
              voice.ownerKey === key
            ) {
              Dialog.alert(gt`Could not add quote`, gt`Try again in a moment.`);
              return;
            }
            const text = appendAssistantCitation(getComposerDraftSnapshot(key).text, citation);
            if (text === null) {
              Dialog.alert(
                gt`Could not add quote`,
                gt`This quote would make the message too long to send. Shorten the draft or select less text.`,
              );
              return;
            }
            setComposerDraftText(key, text);
            onInserted?.();
          },
        },
      ]);
    },
  );
  return { canCiteInParent, cite };
}
