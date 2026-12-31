import { leadingBoundary } from "@t3tools/client-runtime/composer-editor/inline-context-references";
import {
  COMPOSER_CONTEXT_TERMINAL_TEXT_MAX_CHARS,
  ComposerContextId,
  type ComposerContextRecord,
} from "@t3tools/contracts/composerContext";
import { formatComposerContextReference } from "@t3tools/shared/composerContextReferences";
import { msg } from "gt-i18n";
import { useState } from "react";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { randomUUID } from "../../platform/native.ts";
import type { DetailRoutes } from "../../routes.ts";
import { addComposerDraftRecord, readComposerDraft } from "../../state/composerDrafts.ts";
import { Button } from "../../ui/Button.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useFloatingBottom } from "../../ui/bottomInsets.ts";
import { useSafeArea } from "../../ui/safeArea.ts";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { alert } from "../../ui/uikit.ts";
import { queueComposerDraft } from "../thread/Composer.tsx";

/**
 * apps/mobile's TerminalContextSheet: the terminal's captured visible output, one row per line.
 * Tapping a first and a last line selects that range, which attaches to the thread's draft as a
 * terminal context chip.
 */
export function TerminalOutputScreen() {
  const theme = useTheme();
  const m = useMessages();
  const insets = useSafeArea("left", "right");
  const footerBottom = useFloatingBottom(0, 16);
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const params = useRoute().params as DetailRoutes["ThreadTerminalOutput"];
  const [lines] = useState(() => params.text.replace(/\n+$/, "").split("\n"));
  const [range, setRange] = useState({ start: 0, end: lines.length - 1 });
  const [anchor, setAnchor] = useState<number | null>(null);
  const selectedText = lines.slice(range.start, range.end + 1).join("\n");
  const tooLarge = selectedText.length > COMPOSER_CONTEXT_TERMINAL_TEXT_MAX_CHARS;

  const attach = () => {
    if (!selectedText.trim() || tooLarge) return;
    const record: ComposerContextRecord = {
      version: 1,
      kind: "terminal",
      contextId: ComposerContextId.make(randomUUID()),
      // oxlint-disable-next-line t3code/no-untranslated-copy -- context label sent to the agent with the terminal text
      label: `${params.terminalLabel} · visible lines ${range.start + 1}–${range.end + 1}`,
      terminalId: params.terminalId,
      // oxlint-disable-next-line t3code/no-untranslated-copy -- context label sent to the agent with the terminal text
      terminalLabel: `${params.terminalLabel} (visible output)`,
      lineStart: range.start + 1,
      lineEnd: range.end + 1,
      text: selectedText,
    };
    const threadRef = { environmentId: params.environmentId, threadId: params.threadId };
    const draftKey = `${params.environmentId}:${params.threadId}`;
    if (!addComposerDraftRecord(draftKey, record)) {
      alert(
        m(msg("Too many context items")),
        m(msg("Remove some context from the draft and try again.")),
      );
      return;
    }
    const draft = readComposerDraft(draftKey).text;
    const separator = leadingBoundary(draft, draft.length);
    queueComposerDraft(
      threadRef,
      `${draft}${separator}${formatComposerContextReference(record)} `,
      "append",
    );
    // Back to the thread, whose composer now holds the chip. Only a full-screen terminal is a route
    // of its own; the inspector's terminal is part of the thread.
    const overTerminalRoute = navigation.getState().routes.at(-2)?.name === "ThreadTerminal";
    navigation.pop(overTerminalRoute ? 2 : 1);
  };

  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <NavigationBar title={{ text: m(msg("Terminal output")), subtitle: params.terminalLabel }} />
      <ScrollPage gap={12} paddingTop={12} paddingBottom={20} paddingHorizontal={16}>
        <Text key="hint" fontSize={14} color={theme.secondary} numberOfLines={0}>
          {m(msg("Tap the first and last line to select a range."))}
        </Text>
        <View
          key="lines"
          layout={{ overflow: "hidden" }}
          style={{ background: theme.groupedCard, cornerRadius: 12 }}
        >
          {lines.map((line, index) => {
            const selected = index >= range.start && index <= range.end;
            return (
              <Pressable
                // oxlint-disable-next-line react/no-array-index-key -- selection is addressed by line number in this captured snapshot
                key={index}
                onPress={() => {
                  if (anchor === null) {
                    setAnchor(index);
                    setRange({ start: index, end: index });
                  } else {
                    setRange({ start: Math.min(anchor, index), end: Math.max(anchor, index) });
                    setAnchor(null);
                  }
                }}
                layout={{
                  flexDirection: "row",
                  gap: 12,
                  paddingLeft: 12,
                  paddingRight: 12,
                  paddingTop: 6,
                  paddingBottom: 6,
                }}
                style={selected ? { background: theme.subtle } : {}}
              >
                <Text fontSize={13} color={theme.muted} layout={{ width: 32 }} textAlign="end">
                  {String(index + 1)}
                </Text>
                <Text fontSize={13} color={theme.foreground} layout={{ flex: 1 }} numberOfLines={0}>
                  {line || " "}
                </Text>
              </Pressable>
            );
          })}
        </View>
      </ScrollPage>
      <View
        layout={{
          gap: 12,
          paddingLeft: insets.left + 20,
          paddingRight: insets.right + 20,
          paddingTop: 16,
          paddingBottom: footerBottom,
        }}
      >
        {tooLarge ? (
          <Text fontSize={14} color={theme.secondary} numberOfLines={0}>
            {m(msg("Select fewer lines to fit the context limit."))}
          </Text>
        ) : null}
        <Button
          label={m(msg("Attach selected output"))}
          tone="primary"
          fullWidth
          disabled={!selectedText.trim() || tooLarge}
          onPress={attach}
        />
      </View>
    </View>
  );
}
