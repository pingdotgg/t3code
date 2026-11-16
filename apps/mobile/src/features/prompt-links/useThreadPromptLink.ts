import { m } from "../../i18n/messages";
import { msg } from "gt-react-native";
import * as Dialog from "../../components/ui/Dialog";
import { useNavigation } from "@react-navigation/native";
import { parseThreadLinkPrompt } from "@t2code/shared/promptLinks";
import { useEffect, useRef } from "react";

import { applyLinkedPromptToThreadDraft } from "./prompt-link-actions";
import {
  clearedPromptLinkParams,
  promptLinkNotice,
  promptLinkSearchFromParams,
} from "./prompt-link-model";

const THREAD_LINK_KEYS = ["prompt"];

export function useThreadPromptLink(
  params: Readonly<Record<string, unknown>> | undefined,
  threadDraftKey: string | null,
) {
  const navigation = useNavigation();
  const search = promptLinkSearchFromParams(params, THREAD_LINK_KEYS);
  const handledSearchRef = useRef<string | null>(null);
  // oxlint-disable-next-line t2code/no-unreasoned-state-sync -- consumes the link search param once per value by clearing it on the navigation object and applying it to the thread draft
  useEffect(() => {
    if (search === null) {
      handledSearchRef.current = null;
      return;
    }
    if (threadDraftKey === null || handledSearchRef.current === search) return;
    handledSearchRef.current = search;
    navigation.setParams(clearedPromptLinkParams(THREAD_LINK_KEYS));
    const parsed = parseThreadLinkPrompt(search);
    if (!parsed.ok) {
      Dialog.alert(m(msg("Could not open link")), parsed.error);
      return;
    }
    if (parsed.value === null) return;
    void applyLinkedPromptToThreadDraft(
      threadDraftKey,
      parsed.value,
      promptLinkNotice({ hiddenCharacters: parsed.value.hiddenCharacters }),
    );
  }, [navigation, search, threadDraftKey]);
}
