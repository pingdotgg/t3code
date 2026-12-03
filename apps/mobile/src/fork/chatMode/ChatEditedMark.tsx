import { msg, useMessages } from "gt-react-native";

import { AppText as Text } from "../../components/ui/AppText";

export function ChatEditedMark(props: { readonly editedAt: string | undefined }) {
  const m = useMessages();
  if (props.editedAt === undefined) return null;
  return (
    <Text className="font-t3-medium text-xs text-foreground-secondary">{m(msg("Edited"))}</Text>
  );
}
