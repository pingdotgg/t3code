import { ForkQuestionLater } from "./ForkQuestionLater";
import { useGT } from "gt-react-native";
import { Keyboard, Pressable, View } from "react-native";
import { forkInboxLabel } from "@t3tools/client-runtime/state/thread-requests";
import { Chip } from "../../components/ui/Chip";
import { AppText } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";
import { Menu } from "../../components/ui/Menu";
import { useControlTheme } from "../../components/ui/useControlTheme";
import type { useForkReviewCursor } from "../../state/use-fork-review-cursor";

export interface ForkInboxBarProps extends ReturnType<typeof useForkReviewCursor> {
  readonly backToChat?: (() => void) | undefined;
  readonly wakeActions: readonly {
    readonly id: string;
    readonly title: string;
    readonly disabled?: boolean;
    readonly wake: () => void;
  }[];
  readonly onLater?: ((until: string) => void) | undefined;
}

function ForkQuestionPager({
  bar,
  preview = false,
}: {
  readonly bar: ForkInboxBarProps;
  readonly preview?: boolean;
}) {
  const gt = useGT();
  const { colorScheme } = useControlTheme();
  const { choices, index, move, select } = bar;
  const request = choices[index];
  if (!request) return null;
  const multiple = choices.length > 1;
  if (!multiple && !preview) return null;
  const title = request.questions[0]?.question ?? "";
  const position = String(index + 1) + " / " + String(choices.length);
  const step = (direction: number) => (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={direction === 1 ? gt`Next question` : gt`Previous question`}
      className="size-10 items-center justify-center active:opacity-60"
      onPress={() => move(direction)}
    >
      <SymbolView
        name={direction === 1 ? "chevron.right" : "chevron.left"}
        size={14}
        weight="semibold"
        tintColorClassName="accent-icon-muted"
      />
    </Pressable>
  );
  return (
    <View className="min-w-0 shrink flex-row items-center justify-center">
      {multiple && step(-1)}
      {preview ? (
        <View className="min-w-0 shrink">
          <Chip
            glass
            colorScheme={colorScheme}
            label={(multiple ? position + "  " : "") + (forkInboxLabel(request) || title)}
            trailingIcon="chevron.up"
            accessibilityLabel={position + " " + title}
            onPress={() => {
              Keyboard.dismiss();
              select(request.requestId);
            }}
          />
        </View>
      ) : (
        <AppText
          textRole="footnote"
          className="font-t3-medium tabular-nums text-foreground-secondary"
        >
          {position}
        </AppText>
      )}
      {multiple && step(1)}
    </View>
  );
}

function ForkWakeMenu({ wakeActions }: ForkInboxBarProps) {
  const gt = useGT();
  if (!wakeActions.length) return null;
  return (
    <Menu
      accessible
      accessibilityRole="button"
      accessibilityLabel={gt`Unsnooze`}
      title={gt`Unsnooze`}
      actions={wakeActions.map(({ id, title, disabled }) => ({
        id,
        title,
        attributes: { disabled: !!disabled },
      }))}
      onPressAction={({ nativeEvent }) => {
        const action = wakeActions.find((a) => a.id === nativeEvent.event);
        if (action && !action.disabled) action.wake();
      }}
    >
      <View className="min-h-10 min-w-10 flex-row items-center justify-center gap-1.5">
        <SymbolView name="clock" size={15} tintColorClassName="accent-icon-muted" />
        <AppText textRole="footnote" className="text-foreground-secondary">
          {wakeActions.length}
        </AppText>
      </View>
    </Menu>
  );
}

export function ForkInboxBar(props: ForkInboxBarProps) {
  if (!props.choices.length && !props.wakeActions.length) return null;
  return (
    <View className="flex-row items-center justify-center gap-1 px-3">
      <ForkQuestionPager bar={props} preview />
      <ForkWakeMenu {...props} />
    </View>
  );
}

export function ForkReviewHeader({
  bar,
  disabled,
  onDismiss,
}: {
  readonly bar: ForkInboxBarProps;
  readonly disabled: boolean;
  readonly onDismiss: () => Promise<unknown>;
}) {
  const gt = useGT();
  if (!bar.choices.length) return null;
  return (
    <View className="flex-row items-center gap-1">
      {bar.backToChat && (
        <Pressable
          onPress={bar.backToChat}
          accessibilityRole="button"
          accessibilityLabel={gt`Back to chat`}
          className="min-h-10 min-w-10 shrink flex-row items-center gap-1.5 active:opacity-60"
        >
          <SymbolView name="chevron.down" size={14} tintColorClassName="accent-icon-muted" />
          <AppText
            numberOfLines={1}
            textRole="footnote"
            className="shrink text-foreground-secondary"
          >{gt`Back to chat`}</AppText>
        </Pressable>
      )}
      <View className="min-w-0 flex-1 items-center">
        <ForkQuestionPager bar={bar} />
      </View>
      <ForkWakeMenu {...bar} />
      {bar.onLater && (
        <ForkQuestionLater
          key={bar.selected}
          onLater={bar.onLater}
          onDismiss={onDismiss}
          disabled={disabled}
        />
      )}
    </View>
  );
}
