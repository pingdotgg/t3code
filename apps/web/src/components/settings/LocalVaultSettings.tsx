import type { DesktopVaultBridge } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { CopyIcon, EyeIcon, EyeOffIcon, PlusIcon, Trash2Icon } from "lucide-react";
import { useEffect, useState } from "react";

import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Textarea } from "../ui/textarea";
import {
  decodeVaultCredential,
  encodeVaultCredential,
  type VaultCredential,
} from "../../vaultCredential";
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
  const [revealed, setRevealed] = useState<Readonly<Record<string, VaultCredential>>>({});
  const [confirming, setConfirming] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [url, setUrl] = useState("");
  const [notes, setNotes] = useState("");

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
    if (trimmed.length === 0 || password.length === 0) return;
    setError(null);
    const value = encodeVaultCredential({
      username: username.trim(),
      password,
      url: url.trim(),
      notes: notes.trim(),
    });
    void vault.set(trimmed, value).then(() => {
      setName("");
      setUsername("");
      setPassword("");
      setUrl("");
      setNotes("");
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
      if (secret !== null) {
        setRevealed((current) => ({ ...current, [entry]: decodeVaultCredential(secret) }));
      }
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
          Logins and keys saved on this computer only, encrypted with the system keychain and never
          written to disk in the clear. Values stay hidden until you reveal one.
        </T>
      }
    >
      <div className="space-y-1.5 px-4 py-3 text-xs text-muted-foreground">
        <p className="font-medium text-foreground">
          <T>How an agent uses a saved login</T>
        </p>
        <p>
          <T>
            Agents cannot read the vault. Ask the agent to request the login, for example: “Sign in
            to the Infomaniak manager; ask me for the credentials with request_secret.” A private
            card appears in the thread. Click Fill from vault, pick the entry, then Save securely.
            The values reach the agent's tools without entering the chat.
          </T>
        </p>
      </div>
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
              shown === undefined ? (
                <span className="font-mono">{MASK}</span>
              ) : (
                <RevealedCredential credential={shown} />
              )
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
                  aria-label={gt`Copy password`}
                  onClick={() =>
                    void vault
                      .reveal(entry.name)
                      .then(
                        (secret) =>
                          secret === null
                            ? undefined
                            : navigator.clipboard.writeText(decodeVaultCredential(secret).password),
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
        className="grid gap-2 px-4 py-3 sm:grid-cols-2"
        onSubmit={(event) => {
          event.preventDefault();
          save();
        }}
      >
        <Input
          value={name}
          onChange={(event) => setName(event.target.value)}
          placeholder={gt`Name, e.g. Infomaniak manager`}
          aria-label={gt`Entry name`}
          autoComplete="off"
        />
        <Input
          value={url}
          onChange={(event) => setUrl(event.target.value)}
          placeholder={gt`Website (optional)`}
          aria-label={gt`Website`}
          autoComplete="off"
        />
        <Input
          value={username}
          onChange={(event) => setUsername(event.target.value)}
          placeholder={gt`Username or email (optional)`}
          aria-label={gt`Username`}
          autoComplete="off"
          data-1p-ignore
          data-lpignore="true"
        />
        <Input
          type="password"
          value={password}
          onChange={(event) => setPassword(event.target.value)}
          placeholder={gt`Password, token or key`}
          aria-label={gt`Password`}
          autoComplete="new-password"
        />
        <div className="sm:col-span-2">
          <Textarea
            value={notes}
            onChange={(event) => setNotes(event.target.value)}
            placeholder={gt`Notes (optional)`}
            aria-label={gt`Notes`}
            rows={2}
          />
        </div>
        <div className="flex justify-end sm:col-span-2">
          <Button
            type="submit"
            size="sm"
            disabled={
              name.trim().length === 0 ||
              password.length === 0 ||
              (listing !== null && !listing.encryptionAvailable)
            }
          >
            <PlusIcon />
            <T>Save</T>
          </Button>
        </div>
      </form>
    </SettingsSection>
  );
}

function RevealedCredential(props: { readonly credential: VaultCredential }) {
  const { credential } = props;
  return (
    <span className="flex flex-col gap-0.5 break-all">
      {credential.url ? <span>{credential.url}</span> : null}
      {credential.username ? <span className="font-mono">{credential.username}</span> : null}
      <span className="font-mono">{credential.password}</span>
      {credential.notes ? <span className="whitespace-pre-wrap">{credential.notes}</span> : null}
    </span>
  );
}
