import type { MenuAction } from "@react-native-menu/menu";
import type { ProjectPromptAction } from "@t3tools/contracts";
import { msg, useGT, useMessages } from "gt-react-native";
import { Pressable } from "react-native";

import { useAndroidControlSizing } from "../../components/ui/useAndroidControlSizing";
import { SymbolView } from "../../components/ui/AppSymbol";
import { Menu } from "../../components/ui/Menu";

const ATTACHMENT_MENU_ACTIONS: MenuAction[] = [
  { id: "photos", title: msg("Photo Library"), image: "photo" },
  { id: "files", title: msg("Choose Files"), image: "folder" },
];

export function ComposerAttachmentButton(props: {
  readonly disabled?: boolean;
  readonly size?: "regular" | "large";
  readonly supportsFiles: boolean;
  readonly onPickMedia: () => Promise<void>;
  readonly onPickFiles: () => Promise<void>;
  readonly promptActions?: readonly ProjectPromptAction[];
  readonly onUsePrompt?: (action: ProjectPromptAction) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { scale } = useAndroidControlSizing();
  const prompts = props.promptActions ?? [];
  const hasPrompts = prompts.length > 0;
  const opensMenu = props.supportsFiles || hasPrompts;
  const label = hasPrompts ? gt("Add to message") : gt("Add attachment");
  const button = (
    <Pressable
      accessibilityLabel={label}
      accessibilityRole="button"
      accessibilityState={{ disabled: props.disabled }}
      className="size-[44px] shrink-0 items-center justify-center rounded-full active:opacity-70 disabled:opacity-50"
      disabled={props.disabled}
      onPress={opensMenu ? undefined : () => void props.onPickMedia()}
    >
      <SymbolView
        name="plus"
        size={Math.round((props.size === "large" ? 26 : 20) * scale)}
        weight="regular"
        tintColorClassName="accent-icon"
        type="monochrome"
      />
    </Pressable>
  );

  if (props.disabled || !opensMenu) {
    return button;
  }

  return (
    <Menu
      accessible
      accessibilityLabel={label}
      accessibilityRole="button"
      actions={[
        ...ATTACHMENT_MENU_ACTIONS.filter(
          (action) => props.supportsFiles || action.id !== "files",
        ).map((action) => ({ ...action, title: m(action.title) })),
        ...(hasPrompts
          ? [
              {
                id: "project-prompts",
                title: gt("Project prompts"),
                image: "text.bubble",
                subactions: prompts.map((action) => ({
                  id: `prompt:${action.id}`,
                  title: action.name,
                  image: "text.bubble",
                })),
              },
            ]
          : []),
      ]}
      onPressAction={({ nativeEvent }) => {
        if (nativeEvent.event === "photos") {
          void props.onPickMedia();
        } else if (nativeEvent.event === "files") {
          void props.onPickFiles();
        } else if (nativeEvent.event.startsWith("prompt:")) {
          const id = nativeEvent.event.slice("prompt:".length);
          const action = prompts.find((entry) => entry.id === id);
          if (action) props.onUsePrompt?.(action);
        }
      }}
    >
      {button}
    </Menu>
  );
}
