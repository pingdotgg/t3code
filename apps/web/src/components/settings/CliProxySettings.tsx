import type { CliProxyConnection, EnvironmentId } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { useId, useState } from "react";

import { useUpdateEnvironmentSettings } from "../../hooks/useSettings";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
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
import { parseCliProxyAddresses } from "./cliProxySettings.logic";
import { SecretInput } from "./SecretInput";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

export function CliProxySettings({
  environmentId,
  connection,
  readOnly,
}: {
  readonly environmentId: EnvironmentId;
  readonly connection: CliProxyConnection | undefined;
  readonly readOnly: boolean;
}) {
  const gt = useGT();
  const setting = useSearchableSetting();
  const updateSettings = useUpdateEnvironmentSettings(environmentId);
  const [dialog, setDialog] = useState<"edit" | "remove" | null>(null);
  const [removing, setRemoving] = useState(false);
  const addresses = connection?.addresses ?? [];
  const configured = addresses.length > 0;

  return (
    <>
      <SettingsSection {...setting("cli-proxy")}>
        <SettingsRow
          title={configured ? gt("Proxy addresses") : gt("No CLI proxy configured")}
          description={
            configured ? (
              <span className="[overflow-wrap:anywhere]">{addresses.join(", ")}</span>
            ) : (
              gt(
                "Connect an existing CLI proxy for Claude and manually configured Codex instances.",
              )
            )
          }
          status={
            configured ? (
              <span>{connection?.apiKey ? gt("Client key saved") : gt("No client key saved")}</span>
            ) : undefined
          }
          control={
            !readOnly ? (
              <div className="flex gap-2">
                <Button size="xs" variant="outline" onClick={() => setDialog("edit")}>
                  {configured ? gt("Edit CLI proxy") : gt("Add CLI proxy")}
                </Button>
                {configured ? (
                  <Button size="xs" variant="ghost" onClick={() => setDialog("remove")}>
                    <T>Remove CLI proxy</T>
                  </Button>
                ) : null}
              </div>
            ) : null
          }
        />
      </SettingsSection>
      {!readOnly && dialog === "edit" ? (
        <CliProxyConnectionDialog
          connection={connection}
          onClose={() => setDialog(null)}
          onSave={(next, onFailed) =>
            updateSettings({ cliProxy: next }, { onFailed, onSaved: () => setDialog(null) })
          }
        />
      ) : null}
      <AlertDialog
        open={!readOnly && dialog === "remove"}
        onOpenChange={(open) => {
          if (!open && !removing) setDialog(null);
        }}
      >
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>
              <T>Remove CLI proxy?</T>
            </AlertDialogTitle>
            <AlertDialogDescription>
              <T>
                This removes the addresses and client key. Instances set to use the CLI proxy won't
                start until you reconnect it or turn off their switches.
              </T>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="outline" disabled={removing} />}>
              <T>Cancel</T>
            </AlertDialogClose>
            <Button
              variant="destructive"
              disabled={removing}
              onClick={() => {
                setRemoving(true);
                updateSettings(
                  { cliProxy: { addresses: [], apiKey: "" } },
                  {
                    onFailed: () => setRemoving(false),
                    onSaved: () => {
                      setRemoving(false);
                      setDialog(null);
                    },
                  },
                );
              }}
            >
              <T>Remove CLI proxy</T>
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </>
  );
}

function CliProxyConnectionDialog({
  connection,
  onSave,
  onClose,
}: {
  readonly connection: CliProxyConnection | undefined;
  readonly onSave: (next: CliProxyConnection, onFailed: () => void) => void;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const id = useId();
  const [addressDraft, setAddressDraft] = useState(connection?.addresses.join(", ") ?? "");
  const [keyDraft, setKeyDraft] = useState("");
  const [clearKey, setClearKey] = useState(false);
  const [saving, setSaving] = useState(false);
  const parsed = parseCliProxyAddresses(addressDraft);
  const key = keyDraft.trim();
  const needsNewKey = Boolean(
    connection?.apiKey &&
    parsed.kind === "valid" &&
    parsed.addresses.some((address) => !connection.addresses.includes(address)),
  );
  const addressError =
    parsed.kind === "too-many"
      ? gt("Enter up to four proxy addresses.")
      : parsed.kind === "invalid-address"
        ? gt("Enter HTTP or HTTPS addresses with no path other than /v1.")
        : null;
  const canSave =
    parsed.kind === "valid" &&
    parsed.addresses.length > 0 &&
    (!needsNewKey || Boolean(key) || clearKey);

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !saving) onClose();
      }}
    >
      <DialogPopup>
        <DialogHeader>
          <DialogTitle>
            {connection?.addresses.length ? gt("Edit CLI proxy") : gt("Add CLI proxy")}
          </DialogTitle>
          <DialogDescription>
            <T>
              Addresses are reached from the machine running T3 Code. Localhost means that machine.
              Changing the address list starts a fresh provider session on the next turn.
            </T>
          </DialogDescription>
        </DialogHeader>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            if (saving || !canSave) return;
            setSaving(true);
            onSave(
              {
                addresses: parsed.addresses,
                apiKey: key || (clearKey ? "" : (connection?.apiKey ?? "")),
              },
              () => setSaving(false),
            );
          }}
        >
          <DialogPanel>
            <div className="grid gap-4">
              <div className="grid gap-1.5">
                <Label htmlFor={`${id}-addresses`}>
                  <T>Proxy addresses</T>
                </Label>
                <Input
                  id={`${id}-addresses`}
                  value={addressDraft}
                  onChange={(event) => setAddressDraft(event.target.value)}
                  placeholder="http://192.168.0.101:8317, https://nas.example.ts.net:8443"
                  autoComplete="off"
                  spellCheck={false}
                  disabled={saving}
                  aria-invalid={addressError !== null}
                  aria-describedby={`${id}-address-help`}
                />
                <p
                  id={`${id}-address-help`}
                  className={
                    addressError ? "text-xs text-destructive" : "text-xs text-muted-foreground"
                  }
                  aria-live="polite"
                >
                  {addressError ??
                    gt("Separate addresses with commas, in the order you want to try them.")}
                </p>
              </div>
              <div className="grid gap-1.5">
                <Label htmlFor={`${id}-key`}>
                  <T>Client API key</T>
                </Label>
                <SecretInput
                  id={`${id}-key`}
                  value={keyDraft}
                  onChange={(event) => {
                    setKeyDraft(event.target.value);
                    if (event.target.value) setClearKey(false);
                  }}
                  configured={Boolean(connection?.apiKey) && !clearKey && !needsNewKey}
                  disabled={saving}
                  aria-describedby={`${id}-key-help`}
                />
                <p
                  id={`${id}-key-help`}
                  className="text-xs text-muted-foreground"
                  aria-live="polite"
                >
                  {clearKey
                    ? gt("The saved key will be cleared when you save.")
                    : needsNewKey
                      ? gt(
                          "You added an address. Enter the client key again to allow the proxy to use it there, or clear the saved key.",
                        )
                      : gt(
                          "Use the proxy's client key, not the management key used by Usage providers.",
                        )}
                </p>
                {connection?.apiKey && !clearKey ? (
                  <div>
                    <Button
                      type="button"
                      size="xs"
                      variant="ghost"
                      disabled={saving}
                      onClick={() => {
                        setKeyDraft("");
                        setClearKey(true);
                      }}
                    >
                      <T>Clear saved key</T>
                    </Button>
                  </div>
                ) : null}
              </div>
            </div>
          </DialogPanel>
          <DialogFooter>
            <DialogClose render={<Button type="button" variant="outline" disabled={saving} />}>
              <T>Cancel</T>
            </DialogClose>
            <Button type="submit" disabled={saving || !canSave}>
              <T>Save</T>
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}
