import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { codexCliSwitchStep } from "@t3tools/client-runtime/codex-cli-switch";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerSettings } from "@t3tools/contracts/settings";
import { T3UIKit } from "app-t3uikit";
import { msg } from "gt-i18n";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { useState } from "react";
import { renderRoot, Text, View, ViewController } from "nitro-ui-renderer";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { t3Platform } from "../../platform/native.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { ActivityIndicator } from "../../ui/ActivityIndicator.tsx";
import { Button } from "../../ui/Button.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { RequestError } from "./RequestCards.tsx";

type SheetTarget = {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly instanceId: ProviderInstanceId;
};

const NOT_ALLOWED = Atom.make(false);
const NO_SETTINGS = Atom.make<ServerSettings | null>(null);

export function useCodexCliSignIn(environmentId: EnvironmentId, item: OrchestrationV2TurnItem) {
  const m = useMessages();
  const instanceId = item.type === "system_notice" ? item.codexCliSignIn?.instanceId : undefined;
  const allowed = useAtomValue(
    instanceId === undefined
      ? NOT_ALLOWED
      : serverEnvironment.startProviderAuth.permissionAtom(environmentId),
  );
  const settings = useAtomValue(
    instanceId === undefined ? NO_SETTINGS : serverEnvironment.settingsValueAtom(environmentId),
  );
  if (instanceId === undefined || !allowed) return null;
  const step = codexCliSwitchStep(instanceId, settings, null, m);
  if (step === null) return null;
  return {
    signedIn: step.type === "done",
    turnedOff: false,
    open: () => openCodexCliSignInSheet({ environmentId, threadId: item.threadId, instanceId }),
  };
}

const sheetTargetAtom = Atom.make<(SheetTarget & { readonly session: number }) | null>(null).pipe(
  Atom.keepAlive,
);
let sheet: ViewController | undefined;
let native: T3UIKit | undefined;
let sessions = 0;
const uikit = () => (native ??= new T3UIKit());

const isOpen = (session: number) => appAtomRegistry.get(sheetTargetAtom)?.session === session;

function openCodexCliSignInSheet(target: SheetTarget) {
  const session = ++sessions;
  appAtomRegistry.set(sheetTargetAtom, { ...target, session });
  if (sheet === undefined) {
    sheet = new ViewController();
    renderRoot(
      <RegistryContext.Provider value={appAtomRegistry}>
        <SheetContent />
      </RegistryContext.Provider>,
      sheet,
    );
  }
  uikit().presentSheet(
    sheet,
    mNow(msg("Let GPT hear this clip")),
    "",
    () => {},
    () => {
      if (isOpen(session)) appAtomRegistry.set(sheetTargetAtom, null);
    },
  );
}

function SheetContent() {
  const target = useAtomValue(sheetTargetAtom);
  return target === null ? null : <CodexCliSignIn key={target.session} {...target} />;
}

const quiet = { reportFailure: false, reportDefect: false } as const;

function CodexCliSignIn(props: SheetTarget & { readonly session: number }) {
  const { environmentId, instanceId } = props;
  const theme = useTheme();
  const m = useMessages();
  const target = { instanceId, switchTo: "codexCli" } as const;
  const settings = useAtomValue(serverEnvironment.settingsValueAtom(environmentId));
  const auth = AsyncResult.getOrElse(
    useAtomValue(serverEnvironment.providerAuthState({ environmentId, input: target })),
    () => null,
  );
  const [error, setError] = useState<string | null>(null);
  const step = codexCliSwitchStep(instanceId, settings, auth, m);
  const flowId = step?.type === "browser" || step?.type === "working" ? step.flowId : null;

  const failed = (result: AtomCommandResult<unknown, unknown> & { readonly _tag: "Failure" }) => {
    if (isAtomCommandInterrupted(result)) return;
    setError(
      errorDisplayMessage(squashAtomCommandFailure(result), mNow) ??
        mNow(msg("The sign-in couldn't continue. Try again.")),
    );
  };
  const signIn = async () => {
    setError(null);
    const result = await runAtomCommand(
      appAtomRegistry,
      serverEnvironment.startProviderAuth,
      {
        environmentId,
        input: { ...target, retryThreadId: props.threadId, callbackMode: "client" },
      },
      quiet,
    );
    if (result._tag === "Failure") failed(result);
  };
  const openPage = async (url: string) => {
    setError(null);
    if (!(await t3Platform().openURL(url))) setError(mNow(msg("Could not open the sign-in page.")));
  };
  const close = () => {
    if (flowId !== null)
      void runAtomCommand(
        appAtomRegistry,
        serverEnvironment.cancelProviderAuth,
        { environmentId, input: { ...target, flowId } },
        quiet,
      );
    if (!isOpen(props.session)) return;
    appAtomRegistry.set(sheetTargetAtom, null);
    uikit().dismissSheet();
  };

  return (
    <ScrollPage
      lazy
      gap={20}
      paddingTop={20}
      paddingBottom={20}
      paddingHorizontal={20}
      background={theme.sheet}
    >
      <Text fontSize={14} lineHeight={20} color={theme.muted}>
        {step?.type === "done"
          ? m(msg("GPT can hear audio now. It is trying your clip again."))
          : step === null || step.type === "offer"
            ? m(
                msg(
                  "Your ChatGPT connection can't play audio, but Codex CLI can. It uses the same ChatGPT plan, and this chat stays here.",
                ),
              )
            : m(msg("If you cancel, your current connection keeps working."))}
      </Text>
      {step?.type === "working" || step?.type === "browser" ? (
        <View layout={{ flexDirection: "row", alignItems: "center", gap: 12 }}>
          <ActivityIndicator />
          <Text fontSize={14} color={theme.foreground} layout={{ flex: 1 }}>
            {step.type === "working"
              ? step.label
              : m(msg("Waiting for you to sign in in your browser"))}
          </Text>
        </View>
      ) : null}
      {step?.type === "browser" && step.userCode !== null ? (
        <Text fontSize={14} color={theme.foreground}>
          {m(msg`Enter code ${{ code: step.userCode }} on the sign-in page.`)}
        </Text>
      ) : null}
      <RequestError message={error ?? (step?.type === "offer" ? step.error : null)} />
      {step?.type === "offer" ? (
        <Button
          label={m(msg("Sign in to Codex CLI"))}
          tone="primary"
          fullWidth
          onPress={() => void signIn()}
        />
      ) : null}
      {step?.type === "browser" ? (
        <Button
          label={m(msg("Open sign-in page"))}
          icon="globe"
          tone="primary"
          fullWidth
          onPress={() => void openPage(step.url)}
        />
      ) : null}
      <Button
        label={step?.type === "done" ? m(msg("Done")) : m(msg("Cancel"))}
        tone="secondary"
        fullWidth
        onPress={close}
      />
    </ScrollPage>
  );
}
