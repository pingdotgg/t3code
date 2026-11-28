import type { BotProfile, EnvironmentId } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { confirm } from "../../components/ui/Dialog";
import { botPlatformEnvironment } from "../../state/botPlatform";
import { useAtomCommand } from "../../state/use-atom-command";
import { botCommandError } from "./use-bot-platform";

/** The bot pane's destructive footer: deletes the bot after a confirmation. */
export function BotDeleteButton(props: {
  readonly environmentId: EnvironmentId;
  readonly bot: BotProfile;
  readonly onDeleted: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const remove = useAtomCommand(botPlatformEnvironment.botsDelete, { reportFailure: false });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { bot, environmentId } = props;
  const deleteBot = () =>
    confirm({
      title: gt("Delete {name}?", { name: bot.name }),
      message: gt("It leaves your bot list. Its past chats stay in your threads."),
      confirmText: gt("Delete"),
      destructive: true,
      onConfirm: () => {
        setBusy(true);
        setError(null);
        void remove({ environmentId, input: { botId: bot.id } }).then((result) => {
          setBusy(false);
          setError(botCommandError(result, m));
          if (result._tag === "Success") props.onDeleted();
        });
      },
    });
  return (
    <View className="gap-2 border-t border-border-subtle pt-5">
      {error === null ? null : (
        <Text accessibilityRole="alert" className="px-1 text-sm text-danger-foreground">
          {error}
        </Text>
      )}
      <Button
        label={gt("Delete bot")}
        tone="danger"
        size="compact"
        loading={busy}
        disabled={busy}
        onPress={deleteBot}
      />
    </View>
  );
}
