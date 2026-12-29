import { useAtomValue } from "@effect/atom-react";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { teamRelayFailure } from "@t3tools/client-runtime/state/team-relay";
import { TeamRelayError } from "@t3tools/contracts/teamRelay";
import { type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { type TruSphereProfileClaims } from "@t3tools/contracts/trusphere";
import * as Schema from "effect/Schema";
import { msg, T, useGT } from "gt-react";
import { CheckIcon, CopyIcon } from "lucide-react";
import { useEffect, useState } from "react";

import { isElectron } from "~/env";
import { useCopyToClipboard } from "~/hooks/useCopyToClipboard";
import { ensureLocalApi } from "~/localApi";
import { usePrimaryEnvironmentId } from "~/state/environments";
import { teamRelayEnvironment } from "~/state/teamRelay";
import { useAtomCommand } from "~/state/use-atom-command";
import truSphereWordmarkDark from "../../assets/trusphere-wordmark-dark.png";
import truSphereWordmarkLight from "../../assets/trusphere-wordmark-light.png";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { newClientSessionId, truSphereSignInTransport } from "./truSphereSignIn.logic";

const isTeamRelayError = Schema.is(TeamRelayError);

type Pending = {
  readonly url: string;
  /** Null when an older server didn't name the sign-in; then it can only time out. */
  readonly state: string | null;
  readonly transport: "loopback" | "https_code";
};

/**
 * Binds the server's relay key through TruSphere's Google sign-in: loopback on the server's own
 * machine, a one-use code to paste anywhere else. Connecting to TruSphere alone asks the relay to
 * vouch for the key first; Google follows only when the server says relay trust isn't available.
 */
export function TruSphereSignIn({
  environmentId,
  onReturn,
  onSignedIn,
  size = "sm",
  truSphereOnly = false,
}: {
  readonly environmentId: EnvironmentId;
  /** `default` where the sign-in is a page's one call to action. */
  readonly size?: "sm" | "default";
  /** The browser closed and this window has focus again: the status may have changed. */
  readonly onReturn: () => void;
  readonly onSignedIn?: (claims: TruSphereProfileClaims | null) => void;
  /** Connects this server to TruSphere only, leaving the relay sign-in as it is. */
  readonly truSphereOnly?: boolean;
}) {
  const gt = useGT();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const canStart = useAtomValue(
    teamRelayEnvironment.startTruSphereSignIn.permissionAtom(environmentId),
  );
  const start = useAtomCommand(teamRelayEnvironment.startTruSphereSignIn, {
    label: "start TruSphere sign-in",
  });
  const connectWithRelay = useAtomCommand(teamRelayEnvironment.connectTruSphere, {
    label: "connect TruSphere through Messaging",
  });
  const complete = useAtomCommand(teamRelayEnvironment.completeTruSphereSignIn, {
    label: "complete TruSphere sign-in",
  });
  const cancel = useAtomCommand(teamRelayEnvironment.cancelTruSphereSignIn, {
    label: "cancel TruSphere sign-in",
  });
  const [clientSessionId] = useState(newClientSessionId);
  const [pending, setPending] = useState<Pending | null>(null);
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const { copyToClipboard, isCopied } = useCopyToClipboard({
    timeout: 1500,
    target: {
      target: "TruSphere sign-in link",
      unavailableMessage: msg("Clipboard API is unavailable while copying the link."),
      failureMessage: msg("Failed to copy the link to the clipboard."),
    },
  });

  const waitingOnLoopback = pending?.transport === "loopback";
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a loopback sign-in finishes in the system browser; coming back to this window is when the status may have changed
  useEffect(() => {
    if (!waitingOnLoopback) return;
    const check = () => {
      if (document.visibilityState === "visible") onReturn();
    };
    window.addEventListener("focus", check);
    document.addEventListener("visibilitychange", check);
    return () => {
      window.removeEventListener("focus", check);
      document.removeEventListener("visibilitychange", check);
    };
  }, [waitingOnLoopback, onReturn]);

  const fail = (result: Parameters<typeof squashAtomCommandFailure>[0]) =>
    setFailure(teamRelayFailure(squashAtomCommandFailure(result)) ?? gt`The request failed.`);

  const openBrowser = async (url: string) => {
    try {
      await ensureLocalApi().shell.openExternal(url);
    } catch {
      setFailure(gt`Couldn't open the browser. Copy the link and open it yourself.`);
    }
  };

  /** True when the relay vouched; false to go on with Google. */
  const viaRelay = async () => {
    const result = await connectWithRelay({ environmentId, input: {} });
    if (result._tag === "Success") return result.value.connected;
    const error = squashAtomCommandFailure(result);
    // An older server has no relay trust; anything else is a refusal worth showing.
    if (!isTeamRelayError(error)) return false;
    fail(result);
    return null;
  };

  const signIn = async () => {
    setBusy(true);
    setFailure(null);
    if (truSphereOnly) {
      const connected = await viaRelay();
      if (connected !== false) {
        setBusy(false);
        if (connected) onSignedIn?.(null);
        return;
      }
    }
    const transport = truSphereSignInTransport({
      isElectron,
      isPrimaryEnvironment: environmentId === primaryEnvironmentId,
      pageHostname: window.location.hostname,
    });
    const result = await start({
      environmentId,
      input: { transport, clientSessionId, ...(truSphereOnly ? { truSphereOnly } : {}) },
    });
    setBusy(false);
    if (result._tag !== "Success") {
      fail(result);
      return;
    }
    // An older server ignores the transport and always uses loopback.
    const next: Pending = {
      url: result.value.url,
      state: result.value.state ?? null,
      transport: result.value.state === undefined ? "loopback" : transport,
    };
    setPending(next);
    setCode("");
    await openBrowser(next.url);
  };

  const submitCode = async () => {
    if (pending?.state == null || code.trim() === "") return;
    setBusy(true);
    setFailure(null);
    const result = await complete({
      environmentId,
      input: { state: pending.state, code: code.trim(), clientSessionId },
    });
    setBusy(false);
    if (result._tag !== "Success") {
      // A refused code used the sign-in up; the next try starts a fresh one.
      setPending(null);
      fail(result);
      return;
    }
    setPending(null);
    onSignedIn?.(result.value.claims);
  };

  const stop = async () => {
    const state = pending?.state ?? null;
    setPending(null);
    setFailure(null);
    if (state !== null) await cancel({ environmentId, input: { state, clientSessionId } });
  };

  if (pending === null) {
    return (
      <div className="flex flex-col gap-2">
        <div>
          <Button
            size={size}
            variant="outline"
            aria-label={truSphereOnly ? gt`Connect to TruSphere` : gt`Sign in with TruSphere`}
            disabled={!canStart || busy}
            onClick={signIn}
          >
            <span>{truSphereOnly ? <T>Connect to</T> : <T>Sign in with</T>}</span>
            <img
              src={truSphereWordmarkLight}
              alt=""
              aria-hidden
              className="h-3.5 w-auto object-contain dark:hidden"
            />
            <img
              src={truSphereWordmarkDark}
              alt=""
              aria-hidden
              className="hidden h-3.5 w-auto object-contain dark:inline-block"
            />
          </Button>
        </div>
        {failure ? (
          <p className="text-destructive text-xs" role="alert">
            {failure}
          </p>
        ) : null}
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-3">
      <p className="text-muted-foreground text-sm" aria-live="polite">
        {pending.transport === "loopback"
          ? gt`Waiting for TruSphere sign-in… Finish in your browser; this updates when you come back.`
          : gt`Waiting for TruSphere sign-in… When TruSphere shows a code, paste it here.`}
      </p>
      {pending.transport === "https_code" ? (
        <form
          className="flex gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            void submitCode();
          }}
        >
          <Input
            aria-label={gt`Code from TruSphere`}
            placeholder={gt`Code from TruSphere`}
            autoComplete="one-time-code"
            value={code}
            onChange={(event) => setCode(event.target.value)}
          />
          <Button type="submit" size="sm" disabled={busy || code.trim() === ""}>
            <T>Finish sign-in</T>
          </Button>
        </form>
      ) : null}
      <div className="flex flex-wrap gap-2">
        <Button size="xs" variant="outline" onClick={() => void openBrowser(pending.url)}>
          <T>Re-open browser</T>
        </Button>
        <Button size="xs" variant="outline" onClick={() => copyToClipboard(pending.url, undefined)}>
          {isCopied ? <CheckIcon className="size-3.5" /> : <CopyIcon className="size-3.5" />}
          <T>Copy link</T>
        </Button>
        <Button size="xs" variant="ghost" onClick={() => void stop()}>
          <T>Cancel</T>
        </Button>
      </div>
      {failure ? (
        <p className="text-destructive text-xs" role="alert">
          {failure}
        </p>
      ) : null}
    </div>
  );
}
