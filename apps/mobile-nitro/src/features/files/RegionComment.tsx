// Adapted from Paolo Auletta (https://github.com/paolo-auletta/better-t3), MIT.
import { leadingBoundary } from "@t3tools/client-runtime/composer-editor/inline-context-references";
import {
  mobileRegionOverlay,
  readMobileRegion,
} from "@t3tools/client-runtime/mobile-region-selection";
import { regionCommentRecord } from "@t3tools/client-runtime/region-comment";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { formatComposerContextReference } from "@t3tools/shared/composerContextReferences";
import { msg } from "gt-i18n";
import { useState } from "react";
import { useMessages } from "../../i18n/messages.ts";
import { randomUUID } from "../../platform/native.ts";
import { addComposerDraftRecord, readComposerDraft } from "../../state/composerDrafts.ts";
import { WebView } from "../../ui/WebView.tsx";
import { useSafeArea } from "../../ui/safeArea.ts";
import { alert, prompt } from "../../ui/uikit.ts";
import { useHardwareKeyboardCommand } from "../keyboard/hardwareKeyboardCommands.ts";
import { queueComposerDraft } from "../thread/Composer.tsx";

export function useFileActions(enabled: boolean, toggleInspector: (() => void) | undefined) {
  const m = useMessages();
  const [selecting, setSelecting] = useState(false);
  if (!enabled && selecting) setSelecting(false);
  const toggle = () => setSelecting((current) => !current);
  useHardwareKeyboardCommand(enabled ? "preview.commentRegion" : [], toggle);
  const items = [];
  if (enabled)
    items.push({
      id: "region",
      title: selecting ? m(msg("Cancel")) : m(msg("Point & comment")),
      systemImage: selecting ? "xmark" : "text.bubble",
    });
  if (toggleInspector)
    items.push({ id: "files", title: m(msg("Files")), systemImage: "sidebar.right" });
  return {
    selecting,
    close: () => setSelecting(false),
    actions: {
      items,
      onSelect: (id: string) => (id === "region" ? toggle() : toggleInspector?.()),
    },
  };
}

export function RegionComment(props: {
  threadRef: ScopedThreadRef;
  path: string;
  onClose: () => void;
}) {
  const m = useMessages();
  const { top } = useSafeArea("top");
  const select = async (data: string) => {
    const selection = readMobileRegion(data);
    if (!selection) return;
    const comment = await prompt({
      title: m(msg("Region comment")),
      placeholder: m(msg("Add an optional comment...")),
      initialValue: "",
      confirmText: m(msg("Add to composer")),
    });
    if (comment === undefined) return props.onClose();
    const record = regionCommentRecord({
      id: randomUUID(),
      path: props.path,
      comment,
      selection,
      createdAt: new Date().toISOString(),
    });
    const { threadRef } = props;
    const draftKey = `${threadRef.environmentId}:${threadRef.threadId}`;
    if (!addComposerDraftRecord(draftKey, record)) {
      alert(
        m(msg("Too many context items")),
        m(msg("Remove some context from the draft and try again.")),
      );
      return;
    }
    const draft = readComposerDraft(draftKey).text;
    queueComposerDraft(
      threadRef,
      `${draft}${leadingBoundary(draft, draft.length)}${formatComposerContextReference(record)} `,
      "append",
    );
    props.onClose();
  };
  return (
    <WebView
      layout={{ position: "absolute", top, left: 0, right: 0, bottom: 0 }}
      source={{ html: mobileRegionOverlay(m(msg("Drag to select"))) }}
      nested
      scrollEnabled={false}
      onMessage={(data) => void select(data)}
    />
  );
}
