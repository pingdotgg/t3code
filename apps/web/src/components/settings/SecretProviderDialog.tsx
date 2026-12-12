import type { EnvironmentId, SecretProviderConfig, SecretProviderId } from "@t3tools/contracts";
import * as Result from "effect/Result";
import { useState } from "react";

import { t } from "~/i18n";
import { useUpdateEnvironmentSettings } from "../../hooks/useSettings";
import { Button, InlineButton } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import {
  authLabel,
  draftFromSecretProvider,
  secretProviderFromDraft,
  type SecretProviderAuth,
  type SecretProviderDraft,
} from "./SecretProviderDialog.logic";

/** Mounted per open, so each open starts from a fresh draft. */
export function SecretProviderDialog({
  onClose,
  environmentId,
  environmentLabel,
  serviceAccount,
  existingIds,
  existing,
}: {
  readonly onClose: () => void;
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly serviceAccount: Exclude<SecretProviderAuth, "desktop"> | undefined;
  readonly existingIds: ReadonlySet<string>;
  readonly existing?: { readonly id: SecretProviderId; readonly config: SecretProviderConfig };
}) {
  const updateSettings = useUpdateEnvironmentSettings(environmentId);
  const initialDraft = draftFromSecretProvider(existing?.config);
  const [draft, setDraft] = useState(initialDraft);
  const [submitted, setSubmitted] = useState(false);
  const serviceAuth =
    serviceAccount ??
    (initialDraft.auth === "service-account" ? "service-account" : "linux-service-account");
  const authUnavailable =
    draft.auth !== "desktop" && draft.auth !== serviceAccount && draft.auth !== initialDraft.auth;
  const result = secretProviderFromDraft(
    draft,
    existingIds,
    existing ? { mode: "edit", id: existing.id } : { mode: "add" },
  );
  const issues = Result.isFailure(result) ? result.failure : {};
  const nameError = submitted ? issues.name : undefined;
  const accountError = submitted ? issues.account : undefined;

  const update = (patch: Partial<SecretProviderDraft>) => setDraft({ ...draft, ...patch });
  const save = () => {
    setSubmitted(true);
    if (authUnavailable || Result.isFailure(result)) return;
    updateSettings({ secretProviders: { [result.success.id]: result.success.config } });
    onClose();
  };

  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      <DialogPopup className="max-w-md">
        <DialogHeader>
          <DialogTitle>
            {existing
              ? t("Edit {name}", { name: existing.config.label })
              : t("Add a 1Password provider")}
          </DialogTitle>
          <DialogDescription>
            {t(
              "Provider variables on {environment} can read values from it by name. Values are read with the op CLI on that server when a provider starts.",
              { environment: environmentLabel },
            )}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <form
            id="secret-provider-form"
            className="grid gap-4"
            onSubmit={(event) => {
              event.preventDefault();
              save();
            }}
          >
            <div className="grid gap-1.5">
              <Label htmlFor="secret-provider-name">{t("Name")}</Label>
              <Input
                id="secret-provider-name"
                placeholder={t("Personal")}
                value={draft.name}
                onChange={(event) => update({ name: event.target.value })}
                maxLength={64}
                aria-invalid={nameError !== undefined}
                aria-describedby={
                  nameError !== undefined ? "secret-provider-name-error" : undefined
                }
                autoFocus
              />
              {nameError !== undefined ? (
                <p
                  id="secret-provider-name-error"
                  role="alert"
                  className="text-xs text-destructive-foreground"
                >
                  {nameError}
                </p>
              ) : null}
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor="secret-provider-auth">{t("Authentication method")}</Label>
              <Select<SecretProviderAuth>
                value={draft.auth}
                onValueChange={(auth) => {
                  if (auth !== null) update({ auth });
                }}
              >
                <SelectTrigger
                  id="secret-provider-auth"
                  aria-invalid={authUnavailable}
                  aria-describedby="secret-provider-auth-help"
                >
                  <SelectValue>{authLabel(draft.auth)}</SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  <SelectItem value="desktop">{authLabel("desktop")}</SelectItem>
                  <SelectItem
                    value={serviceAuth}
                    disabled={!serviceAccount && initialDraft.auth !== serviceAuth}
                  >
                    {authLabel(serviceAuth)}
                  </SelectItem>
                  {initialDraft.auth !== "desktop" && initialDraft.auth !== serviceAuth ? (
                    <SelectItem value={initialDraft.auth}>
                      {authLabel(initialDraft.auth)}
                    </SelectItem>
                  ) : null}
                </SelectPopup>
              </Select>
              <p id="secret-provider-auth-help" className="text-xs text-muted-foreground">
                {draft.auth === "desktop"
                  ? serviceAccount === undefined
                    ? t(
                        "This server only supports desktop integration. The 1Password app may ask you to unlock or approve reads.",
                      )
                    : t("The 1Password desktop app may ask you to unlock or approve reads.")
                  : draft.auth !== serviceAccount
                    ? t("This server cannot use the saved service account method.")
                    : draft.auth === "service-account"
                      ? t(
                          "For unattended reads, store a read-only service account token in the server’s macOS Keychain or Windows DPAPI store. Use references from its vault.",
                        )
                      : t(
                          "Ask the host administrator to set up a 1Password service account and allow the fields CodeShip may read without prompts.",
                        )}
                {draft.auth === "service-account" && draft.auth === serviceAccount ? (
                  <>
                    {" "}
                    <InlineButton
                      render={
                        <a
                          href="https://github.com/GigaZoro/CodeShip/blob/main/docs/user/secrets-1password-service-account.md"
                          target="_blank"
                          rel="noreferrer noopener"
                        />
                      }
                    >
                      {t("Read the guide")}
                    </InlineButton>
                  </>
                ) : null}
              </p>
            </div>
            {draft.auth === "desktop" ? (
              <div className="grid gap-1.5">
                <Label htmlFor="secret-provider-account">{t("Account")}</Label>
                <Input
                  id="secret-provider-account"
                  placeholder={"my.1password.com"}
                  value={draft.account}
                  onChange={(event) => update({ account: event.target.value })}
                  maxLength={253}
                  spellCheck={false}
                  aria-invalid={accountError !== undefined}
                  aria-describedby={
                    accountError !== undefined ? "secret-provider-account-error" : undefined
                  }
                />
                {accountError !== undefined ? (
                  <p
                    id="secret-provider-account-error"
                    role="alert"
                    className="text-xs text-destructive-foreground"
                  >
                    {accountError}
                  </p>
                ) : null}
                <p className="text-xs text-muted-foreground">
                  {t(
                    "The account shorthand, sign-in address without https://, or ID that op account list shows.",
                  )}
                </p>
              </div>
            ) : null}
          </form>
        </DialogPanel>
        <DialogFooter variant="bare">
          <Button variant="outline" onClick={onClose}>
            {t("Cancel")}
          </Button>
          <Button
            type="submit"
            form="secret-provider-form"
            disabled={authUnavailable || (submitted && Result.isFailure(result))}
          >
            {existing ? t("Save changes") : t("Add provider")}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
