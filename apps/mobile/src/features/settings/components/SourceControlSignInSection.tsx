import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { type M, useGT, useMessages } from "gt-react-native";
import type { SourceControlSignInPrompt } from "@t3tools/contracts/sourceControl";
import {
  readHostCredentialSettings,
  type SourceControlAppSignIn,
  type SourceControlDefinition,
} from "@t3tools/client-runtime/source-control-clients";
import * as Cause from "effect/Cause";
import * as Clipboard from "expo-clipboard";
import { useRef, useState } from "react";
import { canWriteClipboard } from "../../../lib/clipboardWriteAccess";
import { tryOpenExternalUrl } from "../../../lib/openExternalUrl";

import * as Dialog from "../../../components/ui/Dialog";
import { sourceControlEnvironment } from "../../../state/sourceControl";
import { useAtomCommand } from "../../../state/use-atom-command";
import type { SettingsTarget } from "../settings-environment-filter";
import { SettingsRow } from "./SettingsRow";
import { saveEnvironmentSettings } from "../useSettingsWriter";

const failureMessage = (cause: Cause.Cause<unknown>, m: M) => {
  const error = Cause.squash(cause);
  return error instanceof Error ? (errorDisplayMessage(error, m) ?? error.message) : String(error);
};

const openUrl = (url: string) => void tryOpenExternalUrl(url, "provider-auth");

/** Signs an environment in through a forge's own app, such as T3 Code for GitHub. */
export function AppSignInRow(props: {
  readonly environment: SettingsTarget;
  readonly label: string;
  readonly definition: SourceControlDefinition;
  readonly appSignIn: SourceControlAppSignIn;
  readonly disabled: boolean;
}) {
  const m = useMessages();
  const gt = useGT();
  const { environment, definition, appSignIn } = props;
  const environmentId = environment.environmentId;
  const host = appSignIn.hosts[0] ?? "";
  const { signIns } = readHostCredentialSettings(
    environment.serverConfig.settings,
    definition.kind,
  );
  const signedIn = (signIns[host] ?? "").length > 0;
  const start = useAtomCommand(sourceControlEnvironment.startSignIn, { reportFailure: false });
  const wait = useAtomCommand(sourceControlEnvironment.waitForSignIn, { reportFailure: false });
  const cancel = useAtomCommand(sourceControlEnvironment.cancelSignIn, { reportFailure: false });
  // The attempt a pending `wait` belongs to; a cancel or a newer attempt makes its outcome stale.
  const attempt = useRef<SourceControlSignInPrompt | null>(null);
  const input = { provider: definition.kind, host };
  const [pending, setPending] = useState<SourceControlSignInPrompt | "starting" | null>(null);

  const showCode = async (prompt: SourceControlSignInPrompt) => {
    const copied = await Clipboard.setStringAsync(prompt.userCode).then(
      canWriteClipboard,
      () => false,
    );
    Dialog.alert(
      prompt.userCode,
      copied
        ? gt`Enter this code on ${{ host: "GitHub" }}, then approve ${{ app: appSignIn.appName }}. It is copied. The server finishes signing in even if you leave the app.`
        : gt`Enter this code on ${{ host: "GitHub" }}, then approve ${{ app: appSignIn.appName }}. The server finishes signing in even if you leave the app.`,
      [
        {
          text: gt`Cancel`,
          style: "cancel",
          onPress: () => {
            attempt.current = null;
            setPending(null);
            void cancel({ environmentId, input });
          },
        },
        {
          text: gt`Open ${{ host: "GitHub" }}`,
          onPress: () => openUrl(prompt.verificationUri),
        },
      ],
      // Android Back would otherwise press Cancel and end the sign-in on the server.
      { cancelable: false },
    );
  };

  const signIn = async () => {
    setPending("starting");
    const started = await start({ environmentId, input });
    if (started._tag !== "Success") {
      setPending(null);
      Dialog.alert(gt`Could not start the sign-in`, failureMessage(started.cause, m));
      return;
    }
    const prompt = started.value;
    attempt.current = prompt;
    setPending(prompt);
    await showCode(prompt);
    const finished = await wait({ environmentId, input });
    if (attempt.current !== prompt) return;
    attempt.current = null;
    setPending(null);
    if (finished._tag !== "Success") {
      Dialog.alert(gt`Sign-in did not finish`, failureMessage(finished.cause, m));
    }
  };

  const signOut = () =>
    void saveEnvironmentSettings(environmentId, (latest) => ({
      // Send the whole map; other hosts' redaction markers preserve their sessions.
      sourceControlHosts: {
        [definition.kind]: {
          signIns: { ...readHostCredentialSettings(latest, definition.kind).signIns, [host]: "" },
        },
      },
    }));

  const onPress = () => {
    if (signedIn) {
      Dialog.alert(
        appSignIn.appName,
        gt`Signed in. ${{ host: "GitHub" }} requests use the app's higher rate limit, in repositories where the app is installed.`,
        [
          { text: gt`Install on an organization`, onPress: () => openUrl(appSignIn.installUrl) },
          { text: gt`Sign out`, style: "destructive", onPress: signOut },
          { text: gt`Cancel`, style: "cancel" },
        ],
      );
    } else if (pending !== null && pending !== "starting") {
      void showCode(pending);
    } else if (pending === null) {
      void signIn();
    }
  };

  return (
    <SettingsRow
      icon="person.crop.circle"
      label={props.label}
      value={
        signedIn
          ? gt`Signed in`
          : pending === "starting"
            ? gt`Starting…`
            : pending !== null
              ? gt`Enter ${{ code: pending.userCode }}`
              : gt`Sign in`
      }
      disabled={props.disabled}
      onPress={onPress}
    />
  );
}
