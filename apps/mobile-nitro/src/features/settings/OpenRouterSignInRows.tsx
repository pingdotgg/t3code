import type { PreparedConnection } from "@t3tools/client-runtime/connection";
import { createOpenRouterSignIn } from "@t3tools/client-runtime/openrouter-sign-in";
import { msg } from "gt-i18n";
import { useEffect, useLayoutEffect, useState, useSyncExternalStore } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { onAppStateChange } from "../../platform/deviceSignals.ts";
import { t3Platform } from "../../platform/native.ts";
import { openRouterSignIn } from "../../state/voice.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { ProviderIcon } from "../modelPicker/ProviderIcon.tsx";
import { ActionRow, FieldRow } from "./controls.tsx";

/** A sign-in with OpenRouter for one environment, which its page also watches while it finishes. */
export function useOpenRouterSignIn(prepared: PreparedConnection | null, onSignedIn: () => void) {
  const m = useMessages();
  const [flow] = useState(createOpenRouterSignIn);
  const snapshot = useSyncExternalStore(flow.subscribe, flow.getSnapshot);
  useLayoutEffect(() => {
    if (prepared === null) return;
    flow.setHost({
      start: () => openRouterSignIn.start(prepared),
      status: (state) => openRouterSignIn.status(prepared, state),
      finish: (state, code) => openRouterSignIn.finish(prepared, state, code),
      openUrl: (url) => t3Platform().openURL(url),
      onSignedIn,
      resolve: m,
    });
  });
  useEffect(() => {
    // OpenRouter ends in the browser, so coming back is when the sign-in may be done.
    const stop = onAppStateChange((state) => {
      if (state === "active") void flow.check();
    });
    return () => {
      stop();
      flow.leave();
    };
  }, [flow]);
  return { ...snapshot, start: flow.start, finish: flow.finish, leave: flow.leave };
}

export function OpenRouterSignInSection(props: {
  readonly signIn: ReturnType<typeof useOpenRouterSignIn>;
  readonly disabled: boolean;
  /** Gets what begins the sign-in, to ask something first. */
  readonly onStart: (start: () => void) => void;
}) {
  const m = useMessages();
  const { phase, problem, start, finish } = props.signIn;
  const [code, setCode] = useState("");
  const enteringCode = phase === "code" || phase === "finishing";
  return (
    <GroupedSection
      separated
      problem={problem ?? undefined}
      {...(phase === "waiting"
        ? { footer: m(msg("Finish signing in on OpenRouter, then come back here.")) }
        : {})}
    >
      <ActionRow
        key="start"
        leading={<ProviderIcon driver="openrouter" size={22} />}
        title={
          phase === "waiting" || enteringCode
            ? m(msg("Sign in again"))
            : m(msg("Sign in with OpenRouter"))
        }
        busy={phase === "starting"}
        spinner
        disabled={props.disabled || phase === "finishing"}
        onPress={() =>
          props.onStart(() => {
            setCode("");
            void start();
          })
        }
      />
      {enteringCode ? (
        <FieldRow
          key="code"
          placeholder={m(msg("Code from OpenRouter"))}
          defaultValue=""
          verbatim
          autoFocus
          disabled={props.disabled || phase === "finishing"}
          onChange={setCode}
        />
      ) : null}
      {enteringCode ? (
        <ActionRow
          key="finish"
          title={m(msg("Finish"))}
          busy={phase === "finishing"}
          spinner
          disabled={props.disabled || !code.trim()}
          onPress={() => void finish(code)}
        />
      ) : null}
    </GroupedSection>
  );
}
