import type { DesktopVaultBridge } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { CopyIcon, EyeIcon, EyeOffIcon, PlusIcon, Trash2Icon } from "lucide-react";
import { useEffect, useState } from "react";

import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { SettingsRow, SettingsSection } from "./settingsLayout";

type VaultListing = Awaited<ReturnType<DesktopVaultBridge["list"]>>;

const MASK = "••••••••";

/**
 * Secrets kept on this computer by the desktop app, each encrypted by the OS keychain. Values
 * stay hidden until revealed one at a time.
 */
export function LocalVaultSection() {
  const vault = window.desktopBridge?.vault;
  const gt = useGT();
  if (vault === undefined) {
    return (
      <SettingsSection id="local-vault" title={gt`Local vault`}>
        <p className="px-4 py-3 text-sm text-muted-foreground">
          <T>The local vault is available in the desktop app.</T>
        </p>
      </SettingsSection>
    );
  }
  return <LocalVault vault={vault} />;
}

function LocalVault(props: { readonly vault: DesktopVaultBridge }) {
  const { vault } = props;
  const gt = useGT();
  const [listing, setListing] = useState<VaultListing | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [revealed, setRevealed] = useState<Readonly<Record<string, string>>>({});
  const [confirming, setConfirming] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [value, setValue] = useState("");

  const report = (cause: unknown) =>
    setError(cause instanceof Error ? cause.message : gt`The local vault failed.`);
  const refresh = () => vault.list().then(setListing, report);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the vault lives in the desktop app's main process; its listing is read once when the page opens
  useEffect(() => {
    void vault
      .list()
      .then(setListing, (cause: unknown) =>
        setError(cause instanceof Error ? cause.message : String(cause)),
      );
  }, [vault]);

  const save = () => {
    const trimmed = name.trim();
    if (trimmed.length === 0 || value.length === 0) return;
    setError(null);
    void vault.set(trimmed, value).then(() => {
      setName("");
      setValue("");
      setRevealed(({ [trimmed]: _stale, ...rest }) => rest);
      return refresh();
    }, report);
  };

  const toggleReveal = (entry: string) => {
    if (revealed[entry] !== undefined) {
      setRevealed(({ [entry]: _hidden, ...rest }) => rest);
      return;
    }
    void vault.reveal(entry).then((secret) => {
      if (secret !== null) setRevealed((current) => ({ ...current, [entry]: secret }));
    }, report);
  };

  const remove = (entry: string) => {
    setConfirming(null);
    void vault.remove(entry).then(() => {
      setRevealed(({ [entry]: _removed, ...rest }) => rest);
      return refresh();
    }, report);
  };

  return (
    <SettingsSection
      id="local-vault"
      title={gt`Local vault`}
      description={
        <T>
          Secrets saved on this computer only. Each value is encrypted with the system keychain and
          is never written to disk in the clear.
        </T>
      }
    >
      {listing !== null && !listing.encryptionAvailable ? (
        <p className="px-4 py-3 text-sm text-destructive-foreground">
          <T>This system offers no encryption, so the vault cannot save secrets.</T>
        </p>
      ) : null}
      {error !== null ? (
        <p className="px-4 py-3 text-sm text-destructive-foreground">{error}</p>
      ) : null}
      {listing?.entries.map((entry) => {
        const shown = revealed[entry.name];
        return (
          <SettingsRow
            key={entry.name}
            title={entry.name}
            description={
              <span className="font-mono break-all">{shown === undefined ? MASK : shown}</span>
            }
            control={
              <div className="flex items-center gap-1">
                <Button
                  size="icon-sm"
                  variant="ghost"
                  aria-label={shown === undefined ? gt`Reveal` : gt`Hide`}
                  onClick={() => toggleReveal(entry.name)}
                >
                  {shown === undefined ? <EyeIcon /> : <EyeOffIcon />}
                </Button>
                <Button
                  size="icon-sm"
                  variant="ghost"
                  aria-label={gt`Copy`}
                  onClick={() =>
                    void vault
                      .reveal(entry.name)
                      .then(
                        (secret) =>
                          secret === null ? undefined : navigator.clipboard.writeText(secret),
                        report,
                      )
                  }
                >
                  <CopyIcon />
                </Button>
                {confirming === entry.name ? (
                  <Button size="sm" variant="destructive" onClick={() => remove(entry.name)}>
                    <T>Delete</T>
                  </Button>
                ) : (
                  <Button
                    size="icon-sm"
                    variant="ghost"
                    aria-label={gt`Delete ${{ name: entry.name }}`}
                    onClick={() => setConfirming(entry.name)}
                  >
                    <Trash2Icon />
                  </Button>
                )}
              </div>
            }
          />
        );
      })}
      <form
        className="flex flex-wrap items-center gap-2 px-4 py-3"
        onSubmit={(event) => {
          event.preventDefault();
          save();
        }}
      >
        <Input
          value={name}
          onChange={(event) => setName(event.target.value)}
          placeholder={gt`Name`}
          aria-label={gt`Secret name`}
          className="w-48"
          autoComplete="off"
        />
        <Input
          type="password"
          value={value}
          onChange={(event) => setValue(event.target.value)}
          placeholder={gt`Value`}
          aria-label={gt`Secret value`}
          className="min-w-48 flex-1"
          autoComplete="new-password"
        />
        <Button
          type="submit"
          size="sm"
          disabled={
            name.trim().length === 0 ||
            value.length === 0 ||
            (listing !== null && !listing.encryptionAvailable)
          }
        >
          <PlusIcon />
          <T>Save</T>
        </Button>
      </form>
    </SettingsSection>
  );
}
