import { useAtomValue } from "@effect/atom-react";
import { codexCliSwitchStep } from "@t3tools/client-runtime/codex-cli-switch";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { msg, T, useGT, useMessages, Var } from "gt-react-native";
import { useState } from "react";
import { ActivityIndicator, ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { Sheet } from "../../components/ui/Sheet";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";

export function CodexCliSignInSheet(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly instanceId: ProviderInstanceId;
  readonly onClose: () => void;
}) {
  const { environmentId, instanceId } = props;
  const gt = useGT();
  const m = useMessages();
  const insets = useSafeAreaInsets();
  const target = { instanceId, switchTo: "codexCli" } as const;
  const settings = useAtomValue(serverEnvironment.settingsValueAtom(environmentId));
  const auth = useEnvironmentQuery(
    serverEnvironment.providerAuthState({ environmentId, input: target }),
  ).data;
  const start = useAtomCommand(serverEnvironment.startProviderAuth, {
    label: "start Codex CLI sign-in",
    reportFailure: false,
    reportDefect: false,
  });
  const cancel = useAtomCommand(serverEnvironment.cancelProviderAuth, {
    label: "cancel Codex CLI sign-in",
    reportFailure: false,
    reportDefect: false,
  });
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState(true);
  const step = codexCliSwitchStep(instanceId, settings, auth, m);

  const failed = (result: AtomCommandResult<unknown, unknown> & { readonly _tag: "Failure" }) => {
    if (isAtomCommandInterrupted(result)) return;
    setError(
      errorDisplayMessage(squashAtomCommandFailure(result), m) ??
        m(msg("The sign-in couldn't continue. Try again.")),
    );
  };
  const signIn = async () => {
    setError(null);
    const result = await start({
      environmentId,
      input: { ...target, retryThreadId: props.threadId, callbackMode: "client" },
    });
    if (result._tag === "Failure") failed(result);
  };
  const shownError = error ?? (step?.type === "offer" ? step.error : null);
  const flowId = step?.type === "browser" || step?.type === "working" ? step.flowId : null;

  return (
    <Sheet
      title={
        step === null || step.type === "offer"
          ? gt`Let GPT hear this clip`
          : step.type === "done"
            ? gt`Signed in to Codex CLI`
            : gt`Signing in to Codex CLI`
      }
      open={open}
      onClose={props.onClose}
    >
      <ScrollView
        className="flex-1 bg-sheet-solid"
        contentInsetAdjustmentBehavior="automatic"
        contentContainerClassName="gap-5 p-5"
        contentContainerStyle={{ paddingBottom: insets.bottom + 20 }}
      >
        <Text className="font-sans text-sm leading-5 text-foreground-muted">
          {step?.type === "done" ? (
            <T>GPT can hear audio now. It is trying your clip again.</T>
          ) : step === null || step.type === "offer" ? (
            <T>
              Your ChatGPT connection can't play audio, but Codex CLI can. It uses the same ChatGPT
              plan, and this chat stays here.
            </T>
          ) : (
            <T>If you cancel, your current connection keeps working.</T>
          )}
        </Text>
        {step?.type === "working" || step?.type === "browser" ? (
          <View className="flex-row items-center gap-3" accessibilityLiveRegion="polite">
            <ActivityIndicator size="small" />
            <Text className="flex-1 font-sans text-sm text-foreground">
              {step.type === "working" ? (
                step.label
              ) : (
                <T>Waiting for you to sign in in your browser</T>
              )}
            </Text>
          </View>
        ) : null}
        {step?.type === "browser" && step.userCode !== null ? (
          <Text selectable className="font-sans text-sm text-foreground">
            <T>
              Enter code <Var>{step.userCode}</Var> on the sign-in page.
            </T>
          </Text>
        ) : null}
        {shownError !== null ? (
          <Text
            accessibilityRole="alert"
            accessibilityLiveRegion="polite"
            className="font-sans text-sm text-danger-foreground"
          >
            {shownError}
          </Text>
        ) : null}
        {step?.type === "offer" ? (
          <Button
            label={gt`Sign in to Codex CLI`}
            tone="primary"
            onPress={() => void signIn()}
            fullWidth
          />
        ) : null}
        {step?.type === "browser" ? (
          <Button
            label={gt`Open sign-in page`}
            icon="globe"
            tone="primary"
            onPress={() => {
              setError(null);
              void tryOpenExternalUrl(step.url, "provider-auth").then((opened) => {
                if (!opened) setError(gt`Could not open the sign-in page.`);
              });
            }}
            fullWidth
          />
        ) : null}
        <Button
          label={step?.type === "done" ? gt`Done` : gt`Cancel`}
          tone="secondary"
          onPress={() => {
            if (flowId !== null) void cancel({ environmentId, input: { ...target, flowId } });
            setOpen(false);
          }}
          fullWidth
        />
      </ScrollView>
    </Sheet>
  );
}
