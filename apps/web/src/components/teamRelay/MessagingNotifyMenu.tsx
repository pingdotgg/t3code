import { messagingConversationLevel } from "@t3tools/client-runtime/state/team-relay-messaging";
import type { TeamRelayChatChannel } from "@t3tools/contracts/teamRelayChat";
import type { MessagingConversationNotify } from "@t3tools/contracts/settings";
import { T, useGT } from "gt-react";
import { BellIcon, BellOffIcon } from "lucide-react";

import { updateClientSettings, useClientSettings } from "~/hooks/useSettings";
import { Button } from "../ui/button";
import {
  Menu,
  MenuGroup,
  MenuGroupLabel,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuTrigger,
} from "../ui/menu";

const isLevel = (value: unknown): value is MessagingConversationNotify =>
  value === "all" || value === "mentions" || value === "nothing";

/** The bell in a conversation's header: which of its messages notify on this device. */
export function MessagingNotifyMenu({
  conversationKey,
  kind,
}: {
  readonly conversationKey: string;
  readonly kind: TeamRelayChatChannel["kind"] | "confidential";
}) {
  const gt = useGT();
  const global = useClientSettings((settings) => settings.messagingNotifications);
  const overrides = useClientSettings((settings) => settings.messagingConversationNotify);
  const level = messagingConversationLevel({ key: conversationKey, kind, global, overrides });
  const choose = (next: MessagingConversationNotify) => {
    const rest = Object.fromEntries(
      Object.entries(overrides).filter(([key]) => key !== conversationKey),
    );
    // The default needs no entry, so a later change to the global setting still applies.
    const fallback = messagingConversationLevel({
      key: conversationKey,
      kind,
      global,
      overrides: {},
    });
    void updateClientSettings({
      messagingConversationNotify: next === fallback ? rest : { ...rest, [conversationKey]: next },
    });
  };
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
      <MenuPopup align="end">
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
              <T context="messaging notification level">All new messages</T>
            </MenuRadioItem>
            <MenuRadioItem value="mentions" closeOnClick>
              <T>Mentions and replies to my threads</T>
            </MenuRadioItem>
            <MenuRadioItem value="nothing" closeOnClick>
              <T context="messaging notification level">Nothing</T>
            </MenuRadioItem>
          </MenuRadioGroup>
        </MenuGroup>
      </MenuPopup>
    </Menu>
  );
}
