import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { SourceControlSignInPrompt } from "@t3tools/contracts/sourceControl";
import {
  readHostCredentialSettings,
  type SourceControlAppSignIn,
  type SourceControlDefinition,
} from "@t3tools/client-runtime/source-control-clients";
import { useAtomValue } from "@effect/atom-react";
import * as Cause from "effect/Cause";
import { type M, msg, T, useGT, Var, useMessages } from "gt-react";
import { CheckIcon, ExternalLinkIcon, CopyIcon } from "lucide-react";
import { useState, type ReactNode } from "react";

import { T3AppIcon } from "~/components/T3AppIcon";
import { useCopyToClipboard } from "~/hooks/useCopyToClipboard";
import { useClientSettings, useEnvironmentSettings } from "../../hooks/useSettings";
import { serverEnvironment } from "../../state/server";
import { sourceControlEnvironment } from "../../state/sourceControl";
import { useAtomCommand } from "../../state/use-atom-command";
import { formatShortTimestamp } from "../../timestampFormat";
import { Button, InlineButton } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { RedactedSensitiveText } from "./RedactedSensitiveText";
import { SettingsInset } from "./SettingsInset";
import { SettingsItem } from "./SettingsItem";
import { SettingsNote } from "./SettingsNote";

type SignInState =
  | { readonly status: "idle" }
  | { readonly status: "starting" }
  | { readonly status: "waiting"; readonly prompt: SourceControlSignInPrompt }
  | { readonly status: "failed"; readonly message: string };

const failureMessage = (cause: Cause.Cause<unknown>, m: M) => {
  const error = Cause.squash(cause);
  return error instanceof Error ? (thrownErrorMessage(error, m) ?? error.message) : String(error);
};

function ExternalLink(props: { readonly href: string; readonly children: ReactNode }) {
  return (
    <InlineButton render={<a href={props.href} target="_blank" rel="noreferrer noopener" />}>
      {props.children}
      <ExternalLinkIcon aria-hidden className="size-3" />
    </InlineButton>
  );
}

/** The device code, one cell per character, as GitHub prints it. */
function DeviceCode(props: { readonly code: string }) {
  return (
    <div className="flex items-center gap-1 font-mono text-lg font-medium">
      <span className="sr-only">{props.code}</span>
      {Array.from(props.code, (char, index) =>
        char === "-" ? (
          <span key={index} aria-hidden className="px-0.5 text-muted-foreground">
            –
          </span>
        ) : (
          <span
            key={index}
            aria-hidden
            className="grid h-10 w-8 place-items-center rounded-md border border-border/60"
          >
            {char}
          </span>
        ),
      )}
    </div>
  );
}

export function SourceControlAppSignInSettings({
  environmentId,
  definition,
  appSignIn,
  account,
  onChanged,
}: {
  readonly environmentId: EnvironmentId;
  readonly definition: SourceControlDefinition;
  readonly appSignIn: SourceControlAppSignIn;
  /** The login discovery reports, which is the signed-in account when no token overrides it. */
  readonly account: string | null;
  readonly onChanged: () => void;
}) {
  const m = useMessages();
  const gt = useGT();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const expiryTime = (expiresAt: number) =>
    formatShortTimestamp(new Date(expiresAt).toISOString(), timestampFormat);
  const host = appSignIn.hosts[0] ?? "";
  const { signIns, tokens } = useEnvironmentSettings(environmentId, (settings) =>
    readHostCredentialSettings(settings, definition.kind),
  );
  const signedIn = (signIns[host] ?? "").length > 0;
  const token = tokens[host];
  // A token read from a secret provider overrides the sign-in like a saved one.
  const tokenOverrides = typeof token === "string" ? token.length > 0 : token !== undefined;
  const canSignIn = useAtomValue(
    sourceControlEnvironment.startSignIn.permissionAtom(environmentId),
  );
  const start = useAtomCommand(sourceControlEnvironment.startSignIn, { reportFailure: false });
  const wait = useAtomCommand(sourceControlEnvironment.waitForSignIn, { reportFailure: false });
  const cancel = useAtomCommand(sourceControlEnvironment.cancelSignIn, { reportFailure: false });
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, {
    label: `sign out of ${appSignIn.appName}`,
  });
  const { copyToClipboard, isCopied } = useCopyToClipboard({
    timeout: 1500,
    target: {
      target: "sign-in code",
      unavailableMessage: msg("Clipboard API is unavailable while copying sign-in code."),
      failureMessage: msg("Failed to copy sign-in code to the clipboard."),
    },
  });
  const [state, setState] = useState<SignInState>({ status: "idle" });

  const signIn = async () => {
    setState({ status: "starting" });
    const input = { provider: definition.kind, host };
    const started = await start({ environmentId, input });
    if (started._tag !== "Success") {
      setState({ status: "failed", message: failureMessage(started.cause, m) });
      return;
    }
    const prompt = started.value;
    setState({ status: "waiting", prompt });
    const finished = await wait({ environmentId, input });
    // A newer attempt, a cancel, or a sign-out owns the state by now.
    setState((current) => {
      if (current.status !== "waiting" || current.prompt !== prompt) return current;
      return finished._tag === "Success"
        ? { status: "idle" }
        : { status: "failed", message: failureMessage(finished.cause, m) };
    });
    if (finished._tag === "Success") onChanged();
  };

  const signOut = async () => {
    setState({ status: "idle" });
    const result = await updateSettings({
      environmentId,
      // Send the whole map; other hosts' redaction markers preserve their sessions.
      input: {
        patch: {
          sourceControlHosts: { [definition.kind]: { signIns: { ...signIns, [host]: "" } } },
        },
      },
    });
    if (result._tag === "Success") onChanged();
  };

  const waiting = !signedIn && state.status === "waiting" ? state.prompt : null;

  let subtitle: ReactNode;
  let action: ReactNode;
  if (signedIn) {
    subtitle =
      account !== null && !tokenOverrides ? (
        <span className="flex min-w-0 items-center gap-1">
          <T>
            Signed in as
            <RedactedSensitiveText
              value={account}
              ariaLabel={gt`Signed-in GitHub account`}
              revealTooltip={gt`Show account`}
              hideTooltip={gt`Hide account`}
            />
          </T>
        </span>
      ) : tokenOverrides ? (
        gt`Signed in, but the access token below is used instead.`
      ) : (
        gt`Signed in`
      );
    action = (
      <Button size="sm" variant="ghost" disabled={!canSignIn} onClick={() => void signOut()}>
        <T>Sign out</T>
      </Button>
    );
  } else if (waiting !== null) {
    subtitle = gt`Approve the app on GitHub to finish signing in.`;
    action = (
      <Button
        size="sm"
        variant="ghost"
        onClick={() => {
          setState({ status: "idle" });
          void cancel({ environmentId, input: { provider: definition.kind, host } });
        }}
      >
        <T>Cancel</T>
      </Button>
    );
  } else {
    subtitle = gt`Recommended. GitHub allows it far more requests than a token or the gh login.`;
    action = (
      <Button
        size="sm"
        disabled={!canSignIn || state.status === "starting"}
        onClick={() => void signIn()}
      >
        {state.status === "starting" ? <Spinner /> : null}
        {state.status === "failed" ? gt`Try again` : gt`Sign in with GitHub`}
      </Button>
    );
  }

  return (
    <SettingsItem
      icon={<T3AppIcon className="size-5" />}
      name={appSignIn.appName}
      status={signedIn ? { tone: tokenOverrides ? "warning" : "success" } : undefined}
      detail={subtitle}
      actions={action}
    >
      {waiting !== null ? (
        <SettingsInset className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3 space-y-0">
          <div className="flex items-center gap-2">
            <DeviceCode code={waiting.userCode} />
            <Button
              size="icon-sm"
              variant="ghost-muted"
              aria-label={isCopied ? gt`Copied` : gt`Copy code`}
              onClick={() => copyToClipboard(waiting.userCode, undefined)}
            >
              {isCopied ? <CheckIcon /> : <CopyIcon />}
            </Button>
          </div>
          <div className="grid gap-2 sm:justify-items-end">
            <Button
              size="sm"
              render={
                <a href={waiting.verificationUri} target="_blank" rel="noreferrer noopener" />
              }
              onClick={() => copyToClipboard(waiting.userCode, undefined)}
            >
              <T>Copy code and open GitHub</T>
              <ExternalLinkIcon aria-hidden />
            </Button>
            <p role="status" className="text-xs text-muted-foreground">
              <T>
                Waiting for approval. The code expires at <Var>{expiryTime(waiting.expiresAt)}</Var>
                .
              </T>
            </p>
          </div>
        </SettingsInset>
      ) : signedIn ? (
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
          <span>
            <T>Works in accounts and organizations that installed the app.</T>
          </span>
          <ExternalLink href={appSignIn.installUrl}>
            <T>Install on an organization</T>
          </ExternalLink>
          <ExternalLink href={appSignIn.revokeUrl}>
            <T>Manage on GitHub</T>
          </ExternalLink>
        </div>
      ) : state.status === "failed" ? (
        <SettingsNote tone="danger">{state.message}</SettingsNote>
      ) : null}
    </SettingsItem>
  );
}
