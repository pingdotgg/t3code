import type { PreparedConnection } from "@t3tools/client-runtime/connection";
import { createOpenRouterSignIn } from "@t3tools/client-runtime/openrouter-sign-in";
import {
  finishOpenRouterSignIn,
  getOpenRouterSignInStatus,
  startOpenRouterSignIn,
} from "@t3tools/client-runtime/voice-input";
import { useGT, useMessages } from "gt-react-native";
import { useEffect, useState, useSyncExternalStore } from "react";
import { AppState } from "react-native";

import { ProviderIcon } from "../../components/ProviderIcon";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListInputRow } from "../../components/ui/ListInputRow";
import { ListSection } from "../../components/ui/ListSection";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import { runSpeech } from "../voice-input/voiceDestination";

/** A sign-in with OpenRouter for one environment, which its form also watches while it finishes. */
export function useOpenRouterSignIn(prepared: PreparedConnection | null, onSignedIn: () => void) {
  const m = useMessages();
  const [flow] = useState(createOpenRouterSignIn);
  const snapshot = useSyncExternalStore(flow.subscribe, flow.getSnapshot);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- hands the sign-in, which outlives a render, the current connection and callbacks
  useEffect(() => {
    if (prepared === null) return;
    flow.setHost({
      start: () => runSpeech(startOpenRouterSignIn(prepared)),
      status: (state) => runSpeech(getOpenRouterSignInStatus(prepared, state)),
      finish: (state, code) => runSpeech(finishOpenRouterSignIn(prepared, state, code)),
      openUrl: (url) => tryOpenExternalUrl(url, "provider-auth"),
      onSignedIn,
      resolve: m,
    });
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- OpenRouter finishes in the browser; returning to the app is when the sign-in may be done
  useEffect(() => {
    const subscription = AppState.addEventListener("change", (appState) => {
      if (appState === "active") void flow.check();
    });
    return () => {
      subscription.remove();
      flow.leave();
    };
  }, [flow]);
  return { ...snapshot, start: flow.start, finish: flow.finish, leave: flow.leave };
}

export function OpenRouterSignInSection(props: {
  readonly signIn: ReturnType<typeof useOpenRouterSignIn>;
  readonly code: string;
  readonly disabled: boolean;
  readonly onChangeCode: (code: string) => void;
  readonly onStart: () => void;
}) {
  const gt = useGT();
  const { signIn, code, disabled } = props;
  const { phase, problem } = signIn;
  const enteringCode = phase === "code" || phase === "finishing";
  return (
    <ListSection
      separated
      problem={problem ?? undefined}
      footer={
        phase === "waiting" ? gt`Finish signing in on OpenRouter, then come back here.` : undefined
      }
    >
      <ListActionRow
        leading={<ProviderIcon provider="openrouter" size={20} />}
        label={
          phase === "waiting" || enteringCode ? gt`Sign in again` : gt`Sign in with OpenRouter`
        }
        loading={phase === "starting"}
        disabled={disabled || phase === "finishing"}
        onPress={props.onStart}
      />
      {enteringCode ? (
        <ListInputRow
          key="code"
          accessibilityLabel={gt`Code from OpenRouter`}
          placeholder={gt`Code from OpenRouter`}
          keyboard="verbatim"
          autoFocus
          value={code}
          disabled={disabled || phase === "finishing"}
          onChangeText={props.onChangeCode}
        />
      ) : null}
      {enteringCode ? (
        <ListActionRow
          key="finish"
          label={gt`Finish`}
          loading={phase === "finishing"}
          disabled={disabled || !code.trim()}
          onPress={() => void signIn.finish(code)}
        />
      ) : null}
    </ListSection>
  );
}
