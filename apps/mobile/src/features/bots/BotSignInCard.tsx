import type {
  BotId,
  BotMcpConnection,
  BotSignInCard as BotSignInCardValue,
  EnvironmentId,
  ThreadId,
} from "@t3tools/contracts";
import * as Haptics from "expo-haptics";
import { T, useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text, AppTextInput as TextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import { botPlatformEnvironment } from "../../state/botPlatform";
import { useAtomCommand } from "../../state/use-atom-command";
import { botSignInPhase, pastedCallbackUrl, type BotSignInPhase } from "./bot-sign-in.logic";
import { botCommandError } from "./use-bot-platform";

const COMMAND_OPTIONS = { reportFailure: false, reportDefect: false } as const;

/**
 * Signs a shared bot service in. The browser approves access and then lands on the server's
 * callback, which a phone usually can't load: the person pastes that address back here.
 */
export function BotSignInCard(props: {
  readonly environmentId: EnvironmentId;
  readonly connection: BotMcpConnection;
  readonly botId?: BotId;
  readonly threadId?: ThreadId;
  /** A waiting card the bot started, shown until this card starts or settles its own. */
  readonly liveCard?: BotSignInCardValue | null;
  readonly onConnected?: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const start = useAtomCommand(botPlatformEnvironment.signInStart, COMMAND_OPTIONS);
  const open = useAtomCommand(botPlatformEnvironment.signInOpen, COMMAND_OPTIONS);
  const finish = useAtomCommand(botPlatformEnvironment.signInFinish, COMMAND_OPTIONS);
  const cancel = useAtomCommand(botPlatformEnvironment.signInCancel, COMMAND_OPTIONS);
  const restart = useAtomCommand(botPlatformEnvironment.signInRestart, COMMAND_OPTIONS);
  const [view, setView] = useState<{
    readonly card: BotSignInCardValue | null;
    readonly phase: BotSignInPhase;
  }>({ card: null, phase: "idle" });
  const [callback, setCallback] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { environmentId } = props;
  const service = props.connection.name;

  const show = (card: BotSignInCardValue) => {
    const phase = botSignInPhase(card, Date.now());
    setView({ card, phase });
    if (phase === "connected") {
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      props.onConnected?.();
    }
    return phase;
  };
  const openPage = async (card: BotSignInCardValue) => {
    const page = await open({ environmentId, input: { cardId: card.id } });
    if (page._tag !== "Success") return setError(botCommandError(page, m));
    if (!(await tryOpenExternalUrl(page.value.url, "provider-auth"))) {
      setError(gt("Could not open the sign-in page."));
    }
  };
  const run = async (step: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    await step();
    setBusy(false);
  };
  const signIn = () =>
    run(async () => {
      const started = await start({
        environmentId,
        input: {
          connectionId: props.connection.id,
          ...(props.botId === undefined ? {} : { botId: props.botId }),
          ...(props.threadId === undefined ? {} : { threadId: props.threadId }),
        },
      });
      if (started._tag !== "Success") return setError(botCommandError(started, m));
      if (show(started.value.card) === "waiting") await openPage(started.value.card);
    });
  const tryAgain = (card: BotSignInCardValue) =>
    run(async () => {
      const restarted = await restart({ environmentId, input: { cardId: card.id } });
      if (restarted._tag !== "Success") return setError(botCommandError(restarted, m));
      setCallback("");
      if (show(restarted.value.card) === "waiting") await openPage(restarted.value.card);
    });
  const complete = (card: BotSignInCardValue) =>
    run(async () => {
      const callbackUrl = pastedCallbackUrl(callback);
      if (callbackUrl === null) return;
      const finished = await finish({ environmentId, input: { cardId: card.id, callbackUrl } });
      if (finished._tag !== "Success") return setError(botCommandError(finished, m));
      show(finished.value.card);
    });
  const stop = (card: BotSignInCardValue) =>
    run(async () => {
      const cancelled = await cancel({ environmentId, input: { cardId: card.id } });
      if (cancelled._tag !== "Success") return setError(botCommandError(cancelled, m));
      show(cancelled.value.card);
    });

  const { card, phase } =
    view.card === null && props.liveCard
      ? { card: props.liveCard, phase: "waiting" as const }
      : view;
  return (
    <View className="gap-3 rounded-2xl border border-border-subtle bg-grouped-card p-4">
      <View className="flex-row items-center gap-2">
        <SymbolView
          name={phase === "connected" ? "checkmark.circle.fill" : "link"}
          size={16}
          tintColorClassName={phase === "connected" ? "accent-primary" : "accent-foreground-muted"}
          type="monochrome"
        />
        <Text className="min-w-0 flex-1 font-t3-medium text-base text-foreground" numberOfLines={1}>
          {phase === "connected"
            ? gt("Signed in to {service}", { service })
            : gt("Sign in to {service}", { service })}
        </Text>
      </View>
      {phase === "idle" ? (
        <Text className="text-sm leading-5 text-foreground-muted">
          <T>Your bots can use this service once you approve access in your browser.</T>
        </Text>
      ) : phase === "waiting" ? (
        <Text className="text-sm leading-5 text-foreground-muted">
          <T>
            After you approve, your browser opens a page that may not load on this phone. Copy that
            page's address and paste it here.
          </T>
        </Text>
      ) : phase === "retry" ? (
        <Text className="text-sm leading-5 text-foreground-muted">
          {card?.state === "cancelled"
            ? gt("Sign-in was cancelled.")
            : card?.state === "failed"
              ? (card.error ?? gt("Sign-in failed."))
              : gt("This sign-in expired.")}
        </Text>
      ) : null}
      {phase === "waiting" && card !== null ? (
        <>
          <TextInput
            accessibilityLabel={gt("Address of the page your browser opened")}
            placeholder="http://127.0.0.1:…/callback?code=…"
            value={callback}
            onChangeText={setCallback}
            editable={!busy}
            autoCorrect={false}
            autoCapitalize="none"
            keyboardType="url"
            spellCheck={false}
            returnKeyType="done"
            onSubmitEditing={() => void complete(card)}
          />
          <Button
            label={gt("Complete sign-in")}
            tone="primary"
            loading={busy}
            disabled={busy || pastedCallbackUrl(callback) === null}
            onPress={() => void complete(card)}
            fullWidth
          />
          <View className="flex-row gap-3">
            <View className="flex-1">
              <Button
                label={view.card === null ? gt("Open sign-in page") : gt("Open page again")}
                tone="secondary"
                size="compact"
                disabled={busy}
                onPress={() =>
                  void run(async () => {
                    if (view.card === null) setView({ card, phase: "waiting" });
                    await openPage(card);
                  })
                }
                fullWidth
              />
            </View>
            <View className="flex-1">
              <Button
                label={gt("Cancel")}
                tone="secondary"
                size="compact"
                disabled={busy}
                onPress={() => void stop(card)}
                fullWidth
              />
            </View>
          </View>
        </>
      ) : phase === "retry" && card !== null ? (
        <Button
          label={gt("Try again")}
          tone="secondary"
          loading={busy}
          disabled={busy}
          onPress={() => void tryAgain(card)}
          fullWidth
        />
      ) : phase === "idle" ? (
        <Button
          label={gt("Sign in")}
          icon="globe"
          tone="primary"
          loading={busy}
          disabled={busy}
          onPress={() => void signIn()}
          fullWidth
        />
      ) : null}
      {error === null ? null : (
        <Text accessibilityRole="alert" className="text-sm text-danger-foreground">
          {error}
        </Text>
      )}
    </View>
  );
}
