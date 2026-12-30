import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { qrCodePath } from "@t3tools/client-runtime/qr-code-path";
import type { CabriCodeMfaSetup } from "@t3tools/contracts/cabricodeSignIn";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { Linking, View } from "react-native";
import Svg, { Path } from "react-native-svg";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { ErrorBanner } from "../../components/ui/ErrorBanner";
import { FormField } from "../../components/ui/FormSection";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListRowLayout } from "../../components/ui/ListRowLayout";
import { ListSection } from "../../components/ui/ListSection";
import { copyTextWithHaptic } from "../../lib/copyTextWithHaptic";
import { cabricodeAccount, runAccountCommand, useRequest } from "./cabricodeAccount";

export function MfaCodeField(props: {
  readonly value: string;
  readonly onChange: (code: string) => void;
  readonly editable: boolean;
  readonly onSubmit: () => void;
}) {
  const gt = useGT();
  return (
    <FormField
      label={gt`Authentication code`}
      accessibilityLabel={gt`Authentication code`}
      placeholder={gt`Authentication code`}
      value={props.value}
      onChangeText={props.onChange}
      editable={props.editable}
      maxLength={16}
      autoCapitalize="characters"
      autoComplete="one-time-code"
      autoCorrect={false}
      textContentType="oneTimeCode"
      returnKeyType="done"
      onSubmitEditing={props.onSubmit}
    />
  );
}

/** The secret and the backup codes live here only: the cloud never shows them again. */
type Step =
  | { readonly name: "password" | "renew" | "disable" }
  | { readonly name: "scan"; readonly setup: CabriCodeMfaSetup }
  | { readonly name: "saved"; readonly backupCodes: ReadonlyArray<string> };

export function TwoFactorSettings() {
  const gt = useGT();
  const result = useAtomValue(cabricodeAccount.mfaStatusAtom);
  const refresh = useAtomRefresh(cabricodeAccount.mfaStatusAtom);
  const status = Option.getOrNull(AsyncResult.value(result));
  const [step, setStep] = useState<Step | null>(null);

  if (step?.name === "saved") {
    return <BackupCodes backupCodes={step.backupCodes} onDone={() => setStep(null)} />;
  }
  if (step !== null) return <StepForm key={step.name} step={step} onStep={setStep} />;
  const orgs = status?.requiredByOrgs.join(", ") ?? "";
  const failed = status === null && AsyncResult.isFailure(result) && !result.waiting;
  return (
    <ListSection
      title={gt`Two-factor authentication`}
      footer={
        orgs === ""
          ? gt`Ask for a code from an authenticator app whenever someone signs in with your password.`
          : gt`Required for people who sign in with a password by: ${{ orgs }}.`
      }
      separated
    >
      {failed ? (
        <ListActionRow
          icon="arrow.clockwise"
          label={gt`Try again`}
          description={gt`Could not load your two-factor settings.`}
          onPress={refresh}
        />
      ) : null}
      {status === null && !failed ? <ListRowLayout label={gt`Loading…`} disabled /> : null}
      {status?.enabled === false ? (
        <ListActionRow
          icon="checkmark.shield"
          label={gt`Set up two-factor authentication`}
          onPress={() => setStep({ name: "password" })}
        />
      ) : null}
      {status?.enabled ? (
        <ListActionRow
          icon="arrow.clockwise"
          label={gt`New backup codes`}
          description={gt`Unused backup codes: ${{ count: status.remainingBackupCodes }}`}
          onPress={() => setStep({ name: "renew" })}
        />
      ) : null}
      {status?.enabled ? (
        <ListActionRow
          icon="xmark.circle"
          tone="danger"
          label={gt`Turn off two-factor authentication`}
          onPress={() => setStep({ name: "disable" })}
        />
      ) : null}
    </ListSection>
  );
}

function StepForm(props: {
  readonly step: Exclude<Step, { readonly name: "saved" }>;
  readonly onStep: (step: Step | null) => void;
}) {
  const gt = useGT();
  const { step, onStep } = props;
  const { pending, problem, run } = useRequest();
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const asksPassword = step.name === "password" || step.name === "disable";
  const asksCode = step.name !== "password";
  const ready = (!asksPassword || password !== "") && (!asksCode || code.trim().length >= 6);

  const send = async (): Promise<Step | null> => {
    switch (step.name) {
      case "password":
        return {
          name: "scan",
          setup: await runAccountCommand(cabricodeAccount.setupMfa, password),
        };
      case "scan":
        return {
          name: "saved",
          ...(await runAccountCommand(cabricodeAccount.verifyMfa, code)),
        };
      case "renew":
        return {
          name: "saved",
          ...(await runAccountCommand(cabricodeAccount.regenerateBackupCodes, code)),
        };
      case "disable":
        await runAccountCommand(cabricodeAccount.disableMfa, { currentPassword: password, code });
        return null;
    }
  };
  const submit = () => {
    if (ready) void run(async () => onStep(await send()));
  };
  const texts = {
    password: {
      about: gt`Enter your password to set up an authenticator app.`,
      action: gt`Continue`,
    },
    scan: {
      about: gt`Add this account to your authenticator app, then type the six digits that the app shows.`,
      action: gt`Verify and turn on`,
    },
    renew: {
      about: gt`The backup codes you have now stop working.`,
      action: gt`Create new codes`,
    },
    disable: {
      about: gt`Enter your password, and a code from your authenticator app or a backup code.`,
      action: gt`Turn off two-factor authentication`,
    },
  }[step.name];

  return (
    <View className="gap-3">
      <Text accessibilityRole="header" className="text-lg font-t3-bold">
        {gt`Two-factor authentication`}
      </Text>
      <Text className="text-sm text-foreground-muted">{texts.about}</Text>
      {step.name === "scan" ? <SetupKey setup={step.setup} /> : null}
      {asksPassword ? (
        <FormField
          label={gt`Current password`}
          accessibilityLabel={gt`Current password`}
          placeholder={gt`Current password`}
          value={password}
          onChangeText={setPassword}
          editable={!pending}
          secureTextEntry
          autoCapitalize="none"
          autoComplete="current-password"
          autoCorrect={false}
          textContentType="password"
          returnKeyType="done"
          onSubmitEditing={submit}
        />
      ) : null}
      {asksCode ? (
        <MfaCodeField value={code} onChange={setCode} editable={!pending} onSubmit={submit} />
      ) : null}
      {problem ? <ErrorBanner message={problem} /> : null}
      <Button
        label={texts.action}
        tone={step.name === "disable" ? "danger" : "primary"}
        fullWidth
        disabled={!ready}
        loading={pending}
        onPress={submit}
      />
      <Button
        label={gt`Cancel`}
        tone="text"
        fullWidth
        disabled={pending}
        onPress={() => onStep(null)}
      />
    </View>
  );
}

function SetupKey({ setup }: { readonly setup: CabriCodeMfaSetup }) {
  const gt = useGT();
  const { path, size } = qrCodePath(setup.otpauthUri, "M", 2);
  return (
    <>
      <View
        accessible
        accessibilityRole="image"
        accessibilityLabel={gt`Setup code for your authenticator app`}
        className="self-center overflow-hidden rounded-2xl bg-white p-2"
      >
        <Svg width={184} height={184} viewBox={`0 0 ${size} ${size}`}>
          <Path d={path} fill="#000" />
        </Svg>
      </View>
      <ListSection separated>
        <ListActionRow
          icon="arrow.up.right"
          label={gt`Open in an authenticator app`}
          onPress={() => {
            // Rejects when no app takes such links; the key below still works.
            Linking.openURL(setup.otpauthUri).catch(() => undefined);
          }}
        />
        <ListActionRow
          icon="doc.on.doc"
          label={gt`Copy setup key`}
          description={setup.secret}
          onPress={() => copyTextWithHaptic(setup.secret, { target: "setup key" })}
        />
      </ListSection>
    </>
  );
}

function BackupCodes(props: {
  readonly backupCodes: ReadonlyArray<string>;
  readonly onDone: () => void;
}) {
  const gt = useGT();
  const codes = props.backupCodes.join("\n");
  return (
    <View className="gap-3">
      <Text accessibilityRole="header" className="text-lg font-t3-bold">
        {gt`Save your backup codes`}
      </Text>
      <Text className="text-sm text-foreground-muted">
        {gt`Each one signs you in once if you lose your authenticator app. They are not shown again, so keep them somewhere safe, such as a password manager.`}
      </Text>
      <Text selectable className="text-center font-mono text-base text-foreground">
        {codes}
      </Text>
      <Button
        label={gt`Copy codes`}
        fullWidth
        onPress={() => copyTextWithHaptic(codes, { target: "backup codes" })}
      />
      <Button label={gt`I saved them`} tone="primary" fullWidth onPress={props.onDone} />
    </View>
  );
}
