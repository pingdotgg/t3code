import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { MemberProviderAuthKind } from "@t3tools/contracts/teamMesh";
import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg, T, useGT } from "gt-react";
import { KeyRoundIcon, PlusIcon, Trash2Icon } from "lucide-react";
import { useState } from "react";

import { teamMeshEnvironment } from "~/state/teamMesh";
import { useAtomCommand } from "~/state/use-atom-command";
import { m } from "~/t4/messages";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { stackedThreadToast, toastManager } from "../ui/toast";

const PRESETS = [
  { driver: "claudeAgent", label: "Claude (Anthropic)", envVar: "ANTHROPIC_API_KEY" },
  { driver: "codex", label: "Codex (OpenAI)", envVar: "OPENAI_API_KEY" },
  { driver: "opencode", label: "OpenCode", envVar: "OPENROUTER_API_KEY" },
  { driver: "cursor", label: "Cursor", envVar: "CURSOR_API_KEY" },
] as const;

/** Lets teammates attach their own API keys or subscription tokens (BYOS) on a shared machine. */
export function MemberProvidersSection(props: { readonly environmentId: EnvironmentId }) {
  const accountsAtom = teamMeshEnvironment.memberProviders({
    environmentId: props.environmentId,
    input: {},
  });
  const result = useAtomValue(accountsAtom);
  const refreshAccounts = useAtomRefresh(accountsAtom);
  const removeAccount = useAtomCommand(teamMeshEnvironment.removeMemberProvider, {
    label: "remove BYOS provider",
  });
  const [adding, setAdding] = useState(false);
  const gt = useGT();

  const accounts = AsyncResult.getOrElse(result, () => null)?.accounts ?? [];

  const handleRemove = async (accountId: (typeof accounts)[number]["id"]) => {
    const res = await removeAccount({
      environmentId: props.environmentId,
      input: { accountId },
    });
    if (res._tag === "Failure") {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: m(msg("Could not remove subscription")),
          description: String(squashAtomCommandFailure(res)),
        }),
      );
      return;
    }
    refreshAccounts();
  };

  return (
    <div className="flex flex-col gap-3 rounded-lg border border-border/70 bg-background/60 p-3">
      <div className="flex flex-wrap items-center gap-2">
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <div className="flex items-center gap-1.5">
            <KeyRoundIcon className="size-3.5 text-muted-foreground" aria-hidden />
            <span className="text-sm font-medium">
              <T>Bring Your Own Subscription (BYOS)</T>
            </span>
          </div>
          <span className="text-xs text-muted-foreground">
            <T>
              Attach your own provider API key or token so your threads bill to your subscription
              instead of the machine owner's quota.
            </T>
          </span>
        </div>
        <Button size="xs" variant="outline" onClick={() => setAdding(true)}>
          <PlusIcon aria-hidden />
          <T>Add my key</T>
        </Button>
      </div>

      {accounts.length > 0 ? (
        <div className="flex flex-col gap-1.5">
          {accounts.map((account) => (
            <div
              key={account.id}
              className="flex items-center gap-2 rounded-md border border-border/60 bg-background px-2.5 py-2 text-xs"
            >
              <span className="min-w-0 flex-1 truncate font-medium">{account.displayName}</span>
              <Badge variant="secondary">{account.driver}</Badge>
              <span className="font-mono text-muted-foreground">{account.envVarName}</span>
              <Button
                size="icon-xs"
                variant="ghost"
                aria-label={gt`Remove subscription`}
                onClick={() => void handleRemove(account.id)}
              >
                <Trash2Icon aria-hidden />
              </Button>
            </div>
          ))}
        </div>
      ) : (
        <p className="text-xs text-muted-foreground">
          <T>No personal keys attached yet. Your threads currently use this machine's providers.</T>
        </p>
      )}

      {adding ? (
        <AddMemberProviderDialog
          environmentId={props.environmentId}
          onSaved={refreshAccounts}
          onClose={() => setAdding(false)}
        />
      ) : null}
    </div>
  );
}

function AddMemberProviderDialog(props: {
  readonly environmentId: EnvironmentId;
  readonly onSaved: () => void;
  readonly onClose: () => void;
}) {
  const saveProvider = useAtomCommand(teamMeshEnvironment.saveMemberProvider, {
    label: "save BYOS provider",
  });
  const [driver, setDriver] = useState<string>(PRESETS[0].driver);
  const [displayName, setDisplayName] = useState("My Claude");
  const [envVarName, setEnvVarName] = useState<string>(PRESETS[0].envVar);
  const [authKind, setAuthKind] = useState<MemberProviderAuthKind>("api_key");
  const [secretValue, setSecretValue] = useState("");
  const [saving, setSaving] = useState(false);
  const gt = useGT();

  const pickPreset = (preset: (typeof PRESETS)[number]) => {
    setDriver(preset.driver);
    setEnvVarName(preset.envVar);
    setDisplayName(`My ${preset.label.split(" ")[0]}`);
  };

  const submit = async () => {
    if (secretValue.trim() === "" || displayName.trim() === "" || saving) return;
    setSaving(true);
    const res = await saveProvider({
      environmentId: props.environmentId,
      input: {
        driver: ProviderDriverKind.make(driver),
        displayName: displayName.trim(),
        authKind,
        envVarName: envVarName.trim(),
        secretValue: secretValue.trim(),
      },
    });
    setSaving(false);
    if (res._tag === "Failure") {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: m(msg("Could not save credential")),
          description: String(squashAtomCommandFailure(res)),
        }),
      );
      return;
    }
    toastManager.add(
      stackedThreadToast({
        type: "success",
        title: m(msg("Subscription connected")),
        description: m(msg("Your provider instance is now selectable in the model picker.")),
      }),
    );
    props.onSaved();
    props.onClose();
  };

  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next) props.onClose();
      }}
    >
      <DialogPopup className="max-w-md">
        <DialogHeader>
          <DialogTitle>
            <T>Add your own subscription or API key</T>
          </DialogTitle>
          <DialogDescription>
            <T>
              Stored in this machine's secret store under your account and exposed as your own
              selectable provider instance.
            </T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="flex flex-col gap-3">
            <div className="flex flex-wrap gap-1.5">
              {PRESETS.map((preset) => (
                <Button
                  key={preset.driver}
                  size="xs"
                  type="button"
                  variant={driver === preset.driver ? "default" : "outline"}
                  onClick={() => pickPreset(preset)}
                >
                  {preset.label}
                </Button>
              ))}
            </div>

            <div className="flex flex-col gap-1.5">
              <Label htmlFor="byos-name">
                <T>Display name</T>
              </Label>
              <Input
                id="byos-name"
                value={displayName}
                onChange={(event) => setDisplayName(event.target.value)}
              />
            </div>

            <div className="flex flex-col gap-1.5">
              <Label>
                <T>Credential type</T>
              </Label>
              <ToggleGroup
                className="w-full *:flex-1"
                value={[authKind]}
                onValueChange={(next) => {
                  const v = next[0];
                  if (v === "api_key" || v === "oauth_token") setAuthKind(v);
                }}
              >
                <Toggle value="api_key">
                  <T>API key</T>
                </Toggle>
                <Toggle value="oauth_token">
                  <T>Subscription token</T>
                </Toggle>
              </ToggleGroup>
            </div>

            <div className="flex flex-col gap-1.5">
              <Label htmlFor="byos-env-var">
                <T>Environment variable</T>
              </Label>
              <Input
                id="byos-env-var"
                value={envVarName}
                onChange={(event) => setEnvVarName(event.target.value)}
              />
            </div>

            <div className="flex flex-col gap-1.5">
              <Label htmlFor="byos-secret">
                <T>Key or token</T>
              </Label>
              <Input
                id="byos-secret"
                type="password"
                autoComplete="off"
                placeholder={gt`sk-...`}
                value={secretValue}
                onChange={(event) => setSecretValue(event.target.value)}
              />
            </div>
          </div>
        </DialogPanel>
        <DialogFooter>
          <DialogClose render={<Button variant="outline" size="sm" />}>
            <T context="verb">Cancel</T>
          </DialogClose>
          <Button
            size="sm"
            disabled={secretValue.trim() === "" || displayName.trim() === "" || saving}
            onClick={() => void submit()}
          >
            {saving ? <T>Saving…</T> : <T>Connect subscription</T>}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
