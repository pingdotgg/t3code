import type { PreparedConnection } from "@t3tools/client-runtime/connection";
import { createOpenRouterSignIn } from "@t3tools/client-runtime/openrouter-sign-in";
import { msg } from "gt-i18n";
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { onAppStateChange } from "../../platform/deviceSignals.ts";
import { t3Platform } from "../../platform/native.ts";
import { openRouterSignIn } from "../../state/voice.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { ProviderIcon } from "../modelPicker/ProviderIcon.tsx";
import { ActionRow, FieldRow } from "./controls.tsx";

export type OpenRouterSignInFlow = ReturnType<typeof createOpenRouterSignIn>;

/** A sign-in with OpenRouter for one environment, which its page also watches while it finishes. */
export function useOpenRouterSignIn(
  prepared: PreparedConnection | null,
  onSignedIn: () => void,
  kept?: OpenRouterSignInFlow,
) {
  const m = useMessages();
  const [flow] = useState(() => kept ?? createOpenRouterSignIn());
  const held = useRef(false);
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
      if (!held.current) flow.leave();
    };
  }, [flow]);
  return {
    ...snapshot,
    start: flow.start,
    finish: flow.finish,
    leave: flow.leave,
    /** Leaves the sign-in open as its page closes, for the page to come back with it. */
    hold: () => {
      held.current = true;
      return flow;
    },
  };
}

export function OpenRouterSignInSection(props: {
  readonly signIn: ReturnType<typeof useOpenRouterSignIn>;
  readonly disabled: boolean;
  readonly code: string;
  readonly onChangeCode: (code: string) => void;
  /** Gets what begins the sign-in, to ask something first. */
  readonly onStart: (start: () => void) => void;
}) {
  const m = useMessages();
  const { code, onChangeCode } = props;
  const { phase, problem, start, finish } = props.signIn;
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
            onChangeCode("");
            void start();
          })
        }
      />
      {enteringCode ? (
        <FieldRow
          key="code"
          placeholder={m(msg("Code from OpenRouter"))}
          defaultValue={code}
          verbatim
          autoFocus
          disabled={props.disabled || phase === "finishing"}
          onChange={onChangeCode}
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
