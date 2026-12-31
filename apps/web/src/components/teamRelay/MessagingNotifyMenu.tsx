import { pingConversationLevel } from "@t3tools/client-runtime/state/ping-notify";
import { messagingConversationLevel } from "@t3tools/client-runtime/state/team-relay-messaging";
import type { TeamRelayChatChannel } from "@t3tools/contracts/teamRelayChat";
import type { MessagingConversationNotify } from "@t3tools/contracts/settings";
import { T, useGT } from "gt-react";
import { BellIcon, BellOffIcon, AtSignIcon } from "lucide-react";

import { updateClientSettings, useClientSettings } from "~/hooks/useSettings";
import { Button } from "../ui/button";
import {
  Menu,
  MenuGroup,
  MenuGroupLabel,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuRadioItemIndicator,
  MenuTrigger,
} from "../ui/menu";

const isLevel = (value: unknown): value is MessagingConversationNotify =>
  value === "all" || value === "mentions" || value === "nothing";

/** The bell in a conversation's header: which of its messages notify on this device. */
export function MessagingNotifyMenu({
  conversationKey,
  kind,
  inline = false,
  muted,
  onMutedChange,
}: {
  readonly inline?: boolean;
  readonly conversationKey: string;
  readonly kind: TeamRelayChatChannel["kind"] | "confidential";
  /** The mute that follows the person, which "nothing" then sets; undefined where nobody said. */
  readonly muted?: boolean | undefined;
  readonly onMutedChange?: ((muted: boolean) => void) | undefined;
}) {
  const gt = useGT();
  const global = useClientSettings((settings) => settings.messagingNotifications);
  const overrides = useClientSettings((settings) => settings.messagingConversationNotify);
  const level = pingConversationLevel({
    key: conversationKey,
    kind,
    global,
    overrides,
    muted,
    mutesImported: true,
  });
  // The default needs no entry, so a later change to the global setting still applies.
  const fallback = messagingConversationLevel({
    key: conversationKey,
    kind,
    global,
    overrides: {},
  });
  const choose = (next: MessagingConversationNotify) => {
    const mute = next === "nothing";
    if (mute !== (level === "nothing")) onMutedChange?.(mute);
    const rest = Object.fromEntries(
      Object.entries(overrides).filter(([key]) => key !== conversationKey),
    );
    void updateClientSettings({
      messagingConversationNotify: next === fallback ? rest : { ...rest, [conversationKey]: next },
    });
  };
  const choices = (
    <MenuGroup>
      <MenuGroupLabel>
        <T>Notify me about</T>
      </MenuGroupLabel>
      <MenuRadioGroup
        value={level}
        onValueChange={(value) => {
          if (isLevel(value)) choose(value);
        }}
      >
        <MenuRadioItem value="all" closeOnClick>
          <span className="flex items-center gap-2">
            <BellIcon className="text-muted-foreground" />
            <T context="messaging notification level">All new messages</T>
            <MenuRadioItemIndicator className="ms-auto" />
          </span>
        </MenuRadioItem>
        <MenuRadioItem value="mentions" closeOnClick>
          <span className="flex items-center gap-2">
            <AtSignIcon className="text-muted-foreground" />
            {inline ? gt`Mentions and replies` : gt`Mentions and replies to my threads`}
            <MenuRadioItemIndicator className="ms-auto" />
          </span>
        </MenuRadioItem>
        <MenuRadioItem value="nothing" closeOnClick>
          <span className="flex items-center gap-2">
            <BellOffIcon className="text-muted-foreground" />
            {inline ? gt`Mute and hide` : gt`Nothing`}
            <MenuRadioItemIndicator className="ms-auto" />
          </span>
        </MenuRadioItem>
      </MenuRadioGroup>
    </MenuGroup>
  );
  if (inline) return choices;
  return (
    <Menu>
      <MenuTrigger
        render={
          <Button
            size="icon-sm"
            variant="ghost"
            aria-label={level === "nothing" ? gt`Notifications muted` : gt`Notifications`}
          />
        }
      >
        {level === "nothing" ? <BellOffIcon /> : <BellIcon />}
      </MenuTrigger>
      <MenuPopup align="end">{choices}</MenuPopup>
    </Menu>
  );
}
