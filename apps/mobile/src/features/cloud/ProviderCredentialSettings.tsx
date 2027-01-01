import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import {
  newProviderCredentialDraft,
  PROVIDER_CREDENTIAL_KINDS,
  PROVIDER_CREDENTIAL_PRESETS,
  type ProviderCredentialDraft,
  providerCredentialName,
  readProviderCredentialDraft,
  replacedProviderCredential,
} from "@t3tools/client-runtime/state/cabricodeAccount";
import type { CabriCodeAccountProviderCredential } from "@t3tools/contracts/cabricodeCloud";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { ErrorBanner } from "../../components/ui/ErrorBanner";
import { FormField } from "../../components/ui/FormSection";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListChoiceRow } from "../../components/ui/ListChoiceRow";
import { ListRowLayout } from "../../components/ui/ListRowLayout";
import { ListSection } from "../../components/ui/ListSection";
import { SecretTextInput } from "../../components/ui/SecretTextInput";
import { cabricodeAccount, runAccountCommand, useRequest } from "./cabricodeAccount";

export function ProviderCredentialSettings() {
  const gt = useGT();
  const result = useAtomValue(cabricodeAccount.providerCredentialsAtom);
  const refresh = useAtomRefresh(cabricodeAccount.providerCredentialsAtom);
  const saved = Option.getOrNull(AsyncResult.value(result));
  const failed = AsyncResult.isFailure(result) && !result.waiting;
  const [adding, setAdding] = useState(false);

  if (saved !== null && adding) {
    return <CredentialForm saved={saved} onClose={() => setAdding(false)} />;
  }
  return (
    <ListSection
      title={gt`AI provider keys`}
      footer={gt`Keys are encrypted on your ${{ product: "CabriCode Cloud" }} account and never shown again after you save them. Sandboxes you launch get them automatically when their template permits it.`}
      separated
    >
      {saved?.map((credential) => (
        <CredentialRow key={credential.id} credential={credential} />
      ))}
      {failed ? (
        <ListActionRow
          icon="arrow.clockwise"
          label={gt`Try again`}
          description={gt`Could not load your AI provider keys.`}
          onPress={refresh}
        />
      ) : null}
      {saved !== null ? (
        <ListActionRow icon="plus" label={gt`Add or replace key`} onPress={() => setAdding(true)} />
      ) : failed ? null : (
        <ListRowLayout label={gt`Loading…`} disabled />
      )}
    </ListSection>
  );
}

/** The secret lives here only, until the form closes. */
function CredentialForm(props: {
  readonly saved: ReadonlyArray<CabriCodeAccountProviderCredential>;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { saved, onClose } = props;
  const { pending, problem, run } = useRequest();
  const [draft, setDraft] = useState(() => newProviderCredentialDraft("anthropic", saved));
  const change = (part: Partial<ProviderCredentialDraft>) =>
    setDraft((current) => ({ ...current, ...part }));
  const replaced = replacedProviderCredential(saved, draft);
  const submit = (secret: string) =>
    void run(async () => {
      await runAccountCommand(
        cabricodeAccount.saveProviderCredential,
        readProviderCredentialDraft({ ...draft, secret }, m),
      );
      change({ secret: "" });
      onClose();
    });

  return (
    <View className="gap-3">
      <ListSection title={gt`AI provider keys`} separated>
        {PROVIDER_CREDENTIAL_KINDS.map((provider) => (
          <ListChoiceRow
            key={provider}
            label={providerCredentialName(provider, m)}
            selected={provider === draft.provider}
            disabled={pending}
            onPress={() => {
              if (provider !== draft.provider)
                setDraft(newProviderCredentialDraft(provider, saved));
            }}
          />
        ))}
      </ListSection>
      <FormField
        label={gt`Label`}
        accessibilityLabel={gt`Label`}
        placeholder={gt`Label`}
        value={draft.label}
        onChangeText={(label) => change({ label })}
        editable={!pending}
        autoComplete="off"
        autoCorrect={false}
        returnKeyType="done"
      />
      <FormField
        label={gt`Environment variable`}
        accessibilityLabel={gt`Environment variable`}
        placeholder={gt`Environment variable`}
        value={draft.envVarName}
        onChangeText={(envVarName) => change({ envVarName })}
        editable={!pending && PROVIDER_CREDENTIAL_PRESETS[draft.provider].envVarName === null}
        autoCapitalize="characters"
        autoComplete="off"
        autoCorrect={false}
        spellCheck={false}
        returnKeyType="done"
      />
      <SecretTextInput
        accessibilityLabel={gt`Key`}
        placeholder={gt`Key`}
        value={draft.secret}
        onChangeText={(secret) => change({ secret })}
        editable={!pending}
        saving={pending}
        onSubmitEditing={submit}
      />
      {replaced ? (
        <Text className="text-sm text-foreground-muted">
          {gt`This replaces the key you saved as ${{ label: replaced.label }}.`}
        </Text>
      ) : null}
      {problem ? <ErrorBanner message={problem} /> : null}
      <Button
        label={replaced ? gt`Replace key` : gt`Save key`}
        tone="primary"
        fullWidth
        disabled={draft.secret === ""}
        loading={pending}
        onPress={() => submit(draft.secret)}
      />
      <Button label={gt`Cancel`} tone="text" fullWidth disabled={pending} onPress={onClose} />
    </View>
  );
}

function CredentialRow(props: { readonly credential: CabriCodeAccountProviderCredential }) {
  const gt = useGT();
  const m = useMessages();
  const { pending, problem, run } = useRequest();
  const { id, provider, label, envVarName, secretHint } = props.credential;
  const remove = () =>
    void Dialog.confirm({
      title: gt`Delete the key ${{ label }}?`,
      message: gt`Sandboxes you launch from now on no longer get it. To use it again, you need the key itself.`,
      confirmText: gt`Delete key`,
      destructive: true,
      onConfirm: () =>
        void run(() => runAccountCommand(cabricodeAccount.deleteProviderCredential, id)),
    });
  return (
    <ListRowLayout
      label={label}
      description={[providerCredentialName(provider, m), envVarName, secretHint].join(" · ")}
      problem={problem ?? undefined}
      accessory={
        <Button
          label={gt({ context: "verb, deletes a saved key" })`Delete`}
          accessibilityLabel={gt`Delete the key ${{ label }}`}
          tone="danger"
          size="compact"
          loading={pending}
          onPress={remove}
        />
      }
    />
  );
}
