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
import { T, useGT, useMessages, Var } from "gt-react";
import { KeyRoundIcon } from "lucide-react";
import { useId, useState } from "react";

import { cabricodeAccount, runAccountCommand } from "../../cloud/cabricodeAccount";
import { AuthError, AuthField, AuthForm, useAuthSubmit } from "../auth/CloudAuthForm";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Label } from "../ui/label";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { toastManager } from "../ui/toast";
import { ClerkUserProfileRow } from "./ClerkUserProfilePage";

export function ProviderCredentialsSection() {
  const result = useAtomValue(cabricodeAccount.providerCredentialsAtom);
  const refresh = useAtomRefresh(cabricodeAccount.providerCredentialsAtom);
  const saved = Option.getOrNull(AsyncResult.value(result));
  const [adding, setAdding] = useState(false);

  return (
    <section className="border-t py-4">
      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0">
          <h3 className="text-sm leading-4.5 font-medium">
            <T>AI provider keys</T>
          </h3>
          <p className="mt-1 text-xs leading-4.5 text-muted-foreground">
            <T>
              Keys are encrypted on your CabriCode Cloud account and never shown again after you
              save them. Sandboxes you launch get them automatically when their template permits it.
            </T>
          </p>
        </div>
        {saved === null || adding ? null : (
          <Button size="sm" variant="outline" onClick={() => setAdding(true)}>
            <T>Add or replace key</T>
          </Button>
        )}
      </div>

      {saved === null && result.waiting ? (
        <p className="mt-2 text-xs text-muted-foreground" role="status">
          <T>Loading…</T>
        </p>
      ) : null}
      {AsyncResult.isFailure(result) && !result.waiting ? (
        <div className="mt-2 flex items-center gap-2" role="alert">
          <p className="text-xs text-destructive">
            <T>Could not load your AI provider keys.</T>
          </p>
          <Button size="sm" variant="outline" onClick={refresh}>
            <T>Try again</T>
          </Button>
        </div>
      ) : null}

      {saved !== null && adding ? (
        <CredentialForm saved={saved} onClose={() => setAdding(false)} />
      ) : null}
      {saved?.length ? (
        <ul className="mt-2">
          {saved.map((credential) => (
            <CredentialRow key={credential.id} credential={credential} />
          ))}
        </ul>
      ) : null}
    </section>
  );
}

/** The secret lives here only, until the form closes. */
function CredentialForm({
  saved,
  onClose,
}: {
  readonly saved: ReadonlyArray<CabriCodeAccountProviderCredential>;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const providerId = useId();
  const submit = useAuthSubmit();
  const [draft, setDraft] = useState(() => newProviderCredentialDraft("anthropic", saved));
  const change = (part: Partial<ProviderCredentialDraft>) =>
    setDraft((current) => ({ ...current, ...part }));
  const replaced = replacedProviderCredential(saved, draft);

  const save = async () => {
    await runAccountCommand(
      cabricodeAccount.saveProviderCredential,
      readProviderCredentialDraft(draft, m),
    );
    change({ secret: "" });
    onClose();
    toastManager.add({ type: "success", title: gt`AI provider key saved` });
  };

  return (
    <AuthForm
      submit={submit}
      submitLabel={submit.pending ? gt`Saving…` : replaced ? gt`Replace key` : gt`Save key`}
      onSubmit={save}
      secondaryAction={
        <Button variant="outline" disabled={submit.pending} onClick={onClose}>
          <T>Cancel</T>
        </Button>
      }
    >
      <div className="space-y-2">
        <Label htmlFor={providerId}>
          <T>Provider</T>
        </Label>
        <Select
          value={draft.provider}
          onValueChange={(provider) => {
            if (provider !== null) setDraft(newProviderCredentialDraft(provider, saved));
          }}
        >
          <SelectTrigger id={providerId}>
            <SelectValue>{providerCredentialName(draft.provider, m)}</SelectValue>
          </SelectTrigger>
          <SelectPopup alignItemWithTrigger={false}>
            {PROVIDER_CREDENTIAL_KINDS.map((provider) => (
              <SelectItem key={provider} value={provider}>
                {providerCredentialName(provider, m)}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      </div>
      <AuthField
        label={gt`Label`}
        autoComplete="off"
        value={draft.label}
        onChange={(event) => change({ label: event.currentTarget.value })}
      />
      <AuthField
        label={gt`Environment variable`}
        autoComplete="off"
        autoCapitalize="characters"
        spellCheck={false}
        readOnly={PROVIDER_CREDENTIAL_PRESETS[draft.provider].envVarName !== null}
        value={draft.envVarName}
        onChange={(event) => change({ envVarName: event.currentTarget.value })}
      />
      <AuthField
        label={gt`Key`}
        type="password"
        autoComplete="off"
        // Password managers would offer to save it as the password of this site.
        data-1p-ignore
        data-lpignore="true"
        data-bwignore
        value={draft.secret}
        onChange={(event) => change({ secret: event.currentTarget.value })}
      />
      {replaced ? (
        <p className="text-xs leading-4.5 text-muted-foreground">
          <T>
            This replaces the key you saved as <Var>{replaced.label}</Var>.
          </T>
        </p>
      ) : null}
    </AuthForm>
  );
}

function CredentialRow({
  credential: { id, provider, label, envVarName, secretHint },
}: {
  readonly credential: CabriCodeAccountProviderCredential;
}) {
  const gt = useGT();
  const m = useMessages();
  const submit = useAuthSubmit();
  const [confirming, setConfirming] = useState(false);
  const remove = () => {
    setConfirming(false);
    void submit.run(async () => {
      await runAccountCommand(cabricodeAccount.deleteProviderCredential, id);
    });
  };
  return (
    <ClerkUserProfileRow icon={<KeyRoundIcon className="size-4" />}>
      <div className="flex items-start gap-4">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <h4 dir="auto" className="line-clamp-2 text-sm leading-4.5 font-medium break-words">
              {label}
            </h4>
            <Badge variant="outline">{providerCredentialName(provider, m)}</Badge>
          </div>
          <p className="mt-1 font-mono text-xs leading-4.5 break-all text-muted-foreground">
            {envVarName} · {secretHint}
          </p>
        </div>
        <Button
          size="sm"
          variant="destructive-outline"
          aria-label={gt`Delete the key ${{ label }}`}
          disabled={submit.pending}
          onClick={() => setConfirming(true)}
        >
          <T context="verb, deletes a saved key">Delete</T>
        </Button>
      </div>
      <AuthError>{submit.error}</AuthError>
      <AlertDialog open={confirming} onOpenChange={setConfirming}>
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>
              <T>
                Delete the key <Var>{label}</Var>?
              </T>
            </AlertDialogTitle>
            <AlertDialogDescription>
              <T>
                Sandboxes you launch from now on no longer get it. To use it again, you need the key
                itself.
              </T>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="outline" />}>
              <T>Cancel</T>
            </AlertDialogClose>
            <Button variant="destructive" onClick={remove}>
              <T>Delete key</T>
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </ClerkUserProfileRow>
  );
}
