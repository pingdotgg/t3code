import { useGT, useLocale, useMessages } from "gt-react-native";
import { useState, type ComponentProps } from "react";
import { Pressable, View, type ViewInstance } from "react-native";
import Animated from "react-native-reanimated";
import { useIsFocused } from "@react-navigation/native";
import { useKeyboardState } from "react-native-keyboard-controller";
import { deriveContextWindowDisplay } from "@t3tools/client-runtime/state/context-window";
import { contextWindowCopy } from "@t3tools/client-runtime/state/context-window-copy";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";

import { useComposerChrome } from "../../components/ComposerSurface";
import { AnchoredPopover } from "../../components/ui/AnchoredPopover";
import { AppText } from "../../components/ui/AppText";
import { cn } from "../../lib/cn";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { useQuietThreadStructure } from "../../state/use-thread-detail";
import { ComposerCommandPopover } from "./ComposerCommandPopover";
import { ComposerPopoverAnchor } from "./ComposerPopoverAnchor";
import type { useComposerCommandMenu } from "./use-composer-command-menu";

type CommandMenu = Pick<
  ReturnType<typeof useComposerCommandMenu>,
  "trigger" | "items" | "isLoading" | "error" | "onSelect"
>;
type UsageProps = {
  readonly thread: EnvironmentThreadShell | null;
  readonly draftKey: string;
  readonly draftText: string;
  readonly hidden: boolean;
  readonly commandMenu: CommandMenu | null;
  readonly commandMenuStyle?: ComponentProps<typeof Animated.View>["style"];
};

function useUsagePresentation(props: UsageProps) {
  const focused = useIsFocused();
  const keyboardVisible = useKeyboardState((state) => state.isVisible);
  const scopeKey = props.thread
    ? scopedThreadKey(props.thread.environmentId, props.thread.id)
    : props.draftKey;
  const [anchor, setAnchor] = useState<ViewInstance | null>(null);
  const [opened, setOpened] = useState<{
    scopeKey: string;
    draftKey: string;
    text: string;
    keyboardWasVisible: boolean;
  } | null>(null);
  if (
    opened &&
    (props.hidden ||
      !focused ||
      opened.scopeKey !== scopeKey ||
      opened.draftKey !== props.draftKey ||
      opened.text !== props.draftText ||
      (opened.keyboardWasVisible && !keyboardVisible))
  )
    setOpened(null);
  else if (opened && keyboardVisible && !opened.keyboardWasVisible)
    setOpened({ ...opened, keyboardWasVisible: true });
  const toggle = () => {
    if (props.hidden || !focused) return;
    setOpened((current) =>
      current
        ? null
        : {
            scopeKey,
            draftKey: props.draftKey,
            text: props.draftText,
            keyboardWasVisible: keyboardVisible,
          },
    );
  };
  return { anchor, setAnchor, open: opened !== null, toggle, close: () => setOpened(null) };
}

function useUsageCopy(threadShell: UsageProps["thread"]) {
  const thread = useQuietThreadStructure(
    threadShell && { environmentId: threadShell.environmentId, threadId: threadShell.id },
  );
  const locale = useLocale();
  const messages = useMessages();
  const display = deriveContextWindowDisplay(
    thread?.projection ?? null,
    threadShell?.modelSelection,
  );
  return {
    copy: contextWindowCopy(display, locale, messages),
    percentage: display.usage?.usedPercentage ?? 0,
  };
}

export function ComposerContextUsage(props: UsageProps) {
  const gt = useGT();
  const { anchor, setAnchor, open, toggle, close } = useUsagePresentation(props);
  const { borderRadius } = useComposerChrome();
  const { copy, percentage } = useUsageCopy(props.thread);
  return (
    <>
      {!open && !props.hidden ? (
        <ComposerSuggestions menu={props.commandMenu} style={props.commandMenuStyle} />
      ) : null}
      <Pressable
        ref={setAnchor}
        accessibilityLabel={copy.label}
        accessibilityHint={gt("View context usage")}
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        className="h-11 w-full justify-end android:h-12"
        style={{ paddingHorizontal: borderRadius }}
        onPress={toggle}
      >
        <ContextUsageBar percentage={percentage} />
      </Pressable>
      {open && anchor ? (
        <AnchoredPopover anchor={anchor} title={gt("Context window")} onClose={close}>
          <AppText textRole="body">{copy.detail}</AppText>
          <AppText textRole="footnote" className="text-foreground-muted">
            {gt("Latest reported usage. Unsent text is not included.")}
          </AppText>
        </AnchoredPopover>
      ) : null}
    </>
  );
}

function ComposerSuggestions({
  menu,
  style,
}: {
  readonly menu: CommandMenu | null;
  readonly style?: ComponentProps<typeof Animated.View>["style"];
}) {
  return menu?.trigger && (menu.items.length > 0 || menu.trigger.kind === "pull-request") ? (
    <ComposerPopoverAnchor>
      <Animated.View style={style}>
        <ComposerCommandPopover
          items={menu.items}
          triggerKind={menu.trigger.kind}
          isLoading={menu.isLoading}
          error={menu.error}
          onSelect={menu.onSelect}
        />
      </Animated.View>
    </ComposerPopoverAnchor>
  ) : null;
}

function ContextUsageBar({ percentage }: { readonly percentage: number }) {
  return (
    <View className="h-[3px] w-full overflow-hidden rounded-full bg-foreground-muted/20">
      <View
        className={cn(
          "h-full",
          percentage >= 90
            ? "bg-danger-foreground"
            : percentage >= 80
              ? "bg-warning-foreground"
              : "bg-foreground-muted",
        )}
        style={{ width: `${percentage}%` }}
      />
    </View>
  );
}
