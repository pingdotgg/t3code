import type { PreparedConnection } from "@t3tools/client-runtime/connection";
import { msg } from "gt-i18n";
import { useEffect, useEffectEvent, useRef, useState } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { onAppStateChange } from "../../platform/deviceSignals.ts";
import { t3Platform } from "../../platform/native.ts";
import { openRouterSignIn } from "../../state/voice.ts";
import { ActionRow, FieldRow } from "./controls.tsx";

type Phase =
  | { readonly kind: "idle" | "starting" }
  | { readonly kind: "waiting" | "code" | "finishing"; readonly state: string };

/**
 * Signs in with OpenRouter, which creates a key for the environment. OpenRouter returns to the
 * environment when it can; otherwise it shows a code to paste here.
 */
export function OpenRouterSignInRows(props: {
  readonly prepared: PreparedConnection;
  readonly disabled: boolean;
  readonly onSignedIn: () => void;
}) {
  const m = useMessages();
  const { prepared } = props;
  const [phase, setPhase] = useState<Phase>({ kind: "idle" });
  const [code, setCode] = useState("");
  const [problem, setProblem] = useState<string>();

  // Leaving the page ends its interest in a sign-in, so it must not open the browser afterwards.
  const left = useRef(false);
  useEffect(() => {
    left.current = false;
    return () => {
      left.current = true;
    };
  }, []);

  const start = async () => {
    setProblem(undefined);
    setCode("");
    setPhase({ kind: "starting" });
    const signIn = await openRouterSignIn.start(prepared).catch(() => null);
    if (left.current) return;
    if (!signIn || !(await t3Platform().openURL(signIn.authorizationUrl))) {
      setProblem(m(msg("Couldn’t start signing in with OpenRouter. Try again.")));
      setPhase({ kind: "idle" });
      return;
    }
    setPhase({ kind: signIn.pasteCode ? "code" : "waiting", state: signIn.state });
  };

  const check = useEffectEvent((state: string) => {
    void openRouterSignIn.status(prepared, state).then(
      ({ status }) => {
        if (left.current) return;
        if (status === "signed-in") return props.onSignedIn();
        if (status === "pending") return;
        setProblem(
          status === "rejected"
            ? m(msg("OpenRouter didn’t accept this sign-in. Sign in again."))
            : status === "unavailable"
              ? m(msg("Couldn’t reach OpenRouter. Try again."))
              : m(msg("This OpenRouter sign-in expired. Sign in again.")),
        );
        setPhase({ kind: "idle" });
      },
      () => {
        // Checked again shortly.
      },
    );
  });
  const waitingFor = phase.kind === "waiting" ? phase.state : null;
  // OpenRouter finishes in the browser; returning to the app is when the sign-in may be done.
  // Asks about this sign-in, not whether a key exists, so replacing a saved key works too.
  useEffect(() => {
    if (waitingFor === null) return;
    const stop = onAppStateChange((state) => {
      if (state === "active") check(waitingFor);
    });
    // The app can come back before OpenRouter has reached the environment.
    const timer = setInterval(() => check(waitingFor), 3_000);
    return () => {
      stop();
      clearInterval(timer);
    };
  }, [waitingFor]);

  const finish = async (state: string) => {
    setProblem(undefined);
    setPhase({ kind: "finishing", state });
    try {
      await openRouterSignIn.finish(prepared, state, code.trim());
      if (!left.current) props.onSignedIn();
    } catch (cause) {
      setProblem(
        cause instanceof Error && cause.message
          ? cause.message
          : m(msg("OpenRouter didn’t accept this code. Sign in again.")),
      );
      setPhase({ kind: "code", state });
    }
  };

  const enteringCode = phase.kind === "code" || phase.kind === "finishing";
  return (
    <>
      <ActionRow
        icon="person.crop.circle"
        title={
          phase.kind === "waiting" || enteringCode
            ? m(msg("Sign in again"))
            : m(msg("Sign in with OpenRouter"))
        }
        busy={phase.kind === "starting"}
        spinner
        disabled={props.disabled || phase.kind === "finishing"}
        problem={problem}
        onPress={() => void start()}
      />
      {enteringCode ? (
        <>
          <FieldRow
            placeholder={m(msg("Code from OpenRouter"))}
            defaultValue=""
            verbatim
            autoFocus
            disabled={props.disabled || phase.kind === "finishing"}
            onChange={setCode}
          />
          <ActionRow
            icon="checkmark.circle"
            title={m(msg("Finish"))}
            busy={phase.kind === "finishing"}
            spinner
            disabled={props.disabled || !code.trim()}
            onPress={() => void finish(phase.state)}
          />
        </>
      ) : null}
    </>
  );
}
