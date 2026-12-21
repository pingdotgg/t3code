import { useAtomValue } from "@effect/atom-react";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { msg } from "gt-i18n";
import { Text } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { environmentThreadShells } from "../../state/threads.ts";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";

export function AgentSender(props: {
  readonly sender: ScopedThreadRef | null;
  readonly linkedTitle: string | undefined;
  readonly onOpen: (sender: ScopedThreadRef) => void;
}) {
  const m = useMessages();
  const theme = useTheme();
  const { sender } = props;
  if (!sender)
    return (
      <Text fontSize={12} color={theme.muted}>
        {m(msg("Agent"))}
      </Text>
    );
  return <SenderLink sender={sender} linkedTitle={props.linkedTitle} onOpen={props.onOpen} />;
}

function SenderLink(props: {
  readonly sender: ScopedThreadRef;
  readonly linkedTitle: string | undefined;
  readonly onOpen: (sender: ScopedThreadRef) => void;
}) {
  const theme = useTheme();
  const m = useMessages();
  const title = useAtomValue(environmentThreadShells.quietThreadShellAtom(props.sender), (shell) =>
    shell?.title.trim(),
  );
  const hasEnvironment = useAtomValue(
    environmentPresentations.presentationAtom(props.sender.environmentId),
    (environment) => environment !== null,
  );
  const available = props.linkedTitle === undefined || hasEnvironment;
  const label = (
    <Text
      fontSize={12}
      fontWeight="medium"
      numberOfLines={1}
      color={available ? theme.primary : theme.muted}
    >
      {title || props.linkedTitle?.trim() || m(msg("Agent"))}
    </Text>
  );
  return available ? (
    <Pressable
      onPress={() => props.onOpen(props.sender)}
      layout={{ alignSelf: "flex-start", paddingTop: 6, paddingBottom: 6 }}
    >
      {label}
    </Pressable>
  ) : (
    label
  );
}
