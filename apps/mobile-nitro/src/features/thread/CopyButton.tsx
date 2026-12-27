import { msg } from "gt-i18n";
import { memo, useState } from "react";
import { useMessages } from "../../i18n/messages.ts";
import { copyText } from "../../platform/native.ts";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";

export const COPY_FEEDBACK_MS = 1200;

const COPY_LAYOUT_28 = {
  width: 28,
  height: 28,
  alignItems: "center",
  justifyContent: "center",
} as const;
export const COPY_LAYOUT_30 = {
  width: 30,
  height: 30,
  alignItems: "center",
  justifyContent: "center",
} as const;

/** apps/mobile's CopyTextButton: copies with a haptic and shows a checkmark for a moment. */
export const CopyButton = memo(function CopyButton(props: {
  readonly text: string;
  readonly size?: number;
  readonly title?: string;
  readonly color?: string;
}) {
  const theme = useTheme();
  const m = useMessages();
  const [copiedText, setCopiedText] = useState<string | null>(null);
  const copied = copiedText === props.text && props.text.length > 0;
  const size = props.size ?? 28;
  const layout =
    size === 28
      ? COPY_LAYOUT_28
      : size === 30
        ? COPY_LAYOUT_30
        : {
            width: size,
            height: size,
            alignItems: "center" as const,
            justifyContent: "center" as const,
          };
  return (
    <Pressable
      onPress={() => {
        const text = props.text;
        if (text.length === 0) return;
        copyText(text);
        setCopiedText(text);
        setTimeout(
          () => setCopiedText((current) => (current === text ? null : current)),
          COPY_FEEDBACK_MS,
        );
      }}
      accessibilityTitle={copied ? m(msg("Copied")) : (props.title ?? m(msg("Copy message")))}
      layout={layout}
    >
      <Icon
        name={copied ? "checkmark" : "doc.on.doc"}
        size={size >= 40 ? 16 : 13}
        color={props.color ?? theme.iconSubtle}
      />
    </Pressable>
  );
});
