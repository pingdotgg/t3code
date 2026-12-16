import type { EnvironmentId, SourceControlSignInPrompt } from "@t3tools/contracts";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { useGT, useMessages, type M } from "gt-react-native";
import {
  readHostCredentialSettings,
  sourceControlClients,
  type SourceControlAppSignIn,
  type SourceControlDefinition,
} from "@t3tools/client-runtime/source-control-clients";
import * as Cause from "effect/Cause";
import * as Clipboard from "expo-clipboard";
import { useRef, useState } from "react";
import { tryOpenExternalUrl } from "../../../lib/openExternalUrl";

import * as Dialog from "../../../components/ui/Dialog";
import { useEnvironmentQuery } from "../../../state/query";
import { serverEnvironment } from "../../../state/server";
import { sourceControlEnvironment } from "../../../state/sourceControl";
import { useAtomCommand } from "../../../state/use-atom-command";
import type { SettingsTarget } from "../settings-environment-filter";
import { SettingsRow } from "./SettingsRow";
import { SettingsSection } from "./SettingsSection";
import { SourceControlToolsSection } from "./SourceControlToolsSection";
import { useUiTranslation } from "../../../lib/useUiTranslation";

const failureMessage = (cause: Cause.Cause<unknown>, m: M) => {
  const error = Cause.squash(cause);
  return error instanceof Error ? (errorDisplayMessage(error, m) ?? error.message) : String(error);
};

const openUrl = (url: string) => void tryOpenExternalUrl(url, "provider-auth");

const appSignInHosts = sourceControlClients.definitions.flatMap((definition) =>
  definition.credentials?.appSignIn === undefined
    ? []
    : [{ definition, appSignIn: definition.credentials.appSignIn }],
);

/**
 * Signing an environment in through a forge's own app, such as T3 Code for GitHub, on servers
 * configured for it.
 */
export function SourceControlSignInSection(props: {
  readonly environments: readonly SettingsTarget[];
  readonly canWrite: (environmentId: EnvironmentId) => boolean;
}) {
  return (
    <>
      {props.environments.map((environment) => (
        <SourceControlToolsSection
          key={`tools:${environment.environmentId}`}
          environment={environment}
        />
      ))}
      {appSignInHosts.flatMap(({ definition, appSignIn }) =>
        props.environments.map((environment) => (
          <OfferedAppSignIn
            key={`${definition.kind}:${environment.environmentId}`}
            environment={environment}
            title={
              props.environments.length > 1
                ? `${definition.label} · ${environment.label}`
                : definition.label
            }
            definition={definition}
            appSignIn={appSignIn}
            disabled={!props.canWrite(environment.environmentId)}
          />
        )),
      )}
    </>
  );
}

function OfferedAppSignIn(props: {
  readonly environment: SettingsTarget;
  readonly title: string;
  readonly definition: SourceControlDefinition;
  readonly appSignIn: SourceControlAppSignIn;
  readonly disabled: boolean;
}) {
  const discovery = useEnvironmentQuery(
    sourceControlEnvironment.discovery({
      environmentId: props.environment.environmentId,
      input: {},
    }),
  );
  const offered = discovery.data?.sourceControlProviders.some(
    (item) => item.kind === props.definition.kind && item.appSignIn === true,
  );
  if (offered !== true) return null;
  return (
    <SettingsSection title={props.title}>
      <AppSignInRow
        environment={props.environment}
        label={props.appSignIn.appName}
        definition={props.definition}
        appSignIn={props.appSignIn}
        disabled={props.disabled}
      />
    </SettingsSection>
  );
}

/** Signs an environment in through a forge's own app, such as T3 Code for GitHub. */
export function AppSignInRow(props: {
  readonly environment: SettingsTarget;
  readonly label: string;
  readonly definition: SourceControlDefinition;
  readonly appSignIn: SourceControlAppSignIn;
  readonly disabled: boolean;
}) {
  const t = useUiTranslation();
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
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, {
    label: `sign out of ${appSignIn.appName}`,
  });
  const [pending, setPending] = useState<SourceControlSignInPrompt | "starting" | null>(null);

  const showCode = (prompt: SourceControlSignInPrompt) => {
    if (!("userCode" in prompt)) return;
    void Clipboard.setStringAsync(prompt.userCode).catch(() => undefined);
    Dialog.alert(
      prompt.userCode,
      gt`Enter this code on ${{ host: "GitHub" }}, then approve ${{ app: appSignIn.appName }}. It is copied. The server finishes signing in even if you leave the app.`,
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
    );
  };

  const signIn = async () => {
    setPending("starting");
    const started = await start({ environmentId, input });
    if (started._tag !== "Success") {
      setPending(null);
      Dialog.alert(t("Could not start the sign-in"), t(failureMessage(started.cause, m)));
      return;
    }
    const prompt = started.value;
    attempt.current = prompt;
    setPending(prompt);
    showCode(prompt);
    const finished = await wait({ environmentId, input });
    if (attempt.current !== prompt) return;
    attempt.current = null;
    setPending(null);
    if (finished._tag !== "Success") {
      Dialog.alert(t("Sign-in did not finish"), t(failureMessage(finished.cause, m)));
    }
  };

  const signOut = () =>
    void updateSettings({
      environmentId,
      // Send the whole map; other hosts' redaction markers preserve their sessions.
      input: {
        patch: {
          sourceControlHosts: { [definition.kind]: { signIns: { ...signIns, [host]: "" } } },
        },
      },
    });

  const onPress = () => {
    if (signedIn) {
      Dialog.alert(
        appSignIn.appName,
        t(
          "Signed in. GitHub requests use the app's higher rate limit, in repositories where the app is installed.",
        ),
        [
          { text: t("Install on an organization"), onPress: () => openUrl(appSignIn.installUrl) },
          { text: t("Sign out"), style: "destructive", onPress: signOut },
          { text: t("Cancel"), style: "cancel" },
        ],
      );
    } else if (pending !== null && pending !== "starting") {
      showCode(pending);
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
          ? t("Signed in")
          : pending === "starting"
            ? t("Starting…")
            : pending !== null
              ? "userCode" in pending
                ? t("Enter {code}", { code: pending.userCode })
                : t("Confirm in DaXiang")
              : t("Sign in")
      }
      disabled={props.disabled}
      onPress={onPress}
    />
  );
}
