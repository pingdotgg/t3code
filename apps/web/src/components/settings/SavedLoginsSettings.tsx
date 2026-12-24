import { useAtomValue } from "@effect/atom-react";
import type { ConnectionTarget } from "@t3tools/client-runtime/connection";
import { browserImportFailureMessage } from "@t3tools/client-runtime/contract-labels";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
} from "@t3tools/client-runtime/state/runtime";
import type {
  BrowserCredential,
  BrowserCredentialImportEntry,
  BrowserCredentialImportResult,
  BrowserCredentialManagerStatus,
} from "@t3tools/contracts/browserCredential";
import type {
  BrowserImportSource,
  BrowserImportSourceProfile,
} from "@t3tools/contracts/browserImport";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { msg, part, plural, T, useGT, Var } from "gt-react";
import { Trash2Icon } from "lucide-react";
import { useRef, useState } from "react";

import { previewBridge } from "~/components/preview/previewBridge";
import { isElectron } from "~/env";
import { m } from "~/t4/messages";
import { browserCredentialEnvironment } from "~/state/browserCredentials";
import { formatEnvironmentQueryError, useEnvironmentQuery } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";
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
import { Input } from "../ui/input";
import {
  Menu,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuPopup,
  MenuSeparator,
  MenuTrigger,
} from "../ui/menu";
import { importFailureReason } from "./browserImportWizard.logic";
import {
  filterSavedLogins,
  offersBrowserPasswordImport,
  parsePasswordCsv,
  passwordManagerStatusCopy,
  savedLoginHost,
} from "./savedLogins.logic";
import { useSettingsScope } from "./SettingsScopeContext";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

const FILTER_THRESHOLD = 8;
const MAX_RENDERED_LOGINS = 200;
const MAX_CSV_BYTES = 20 * 1024 * 1024;

type Notice = { readonly tone: "error" | "info"; readonly text: string } | null;

function failureNotice(result: AtomCommandResult<unknown, unknown>): Notice {
  if (result._tag === "Success" || isAtomCommandInterrupted(result)) return null;
  return { tone: "error", text: formatEnvironmentQueryError(result.cause, m) };
}

function countNotice(action: "imported" | "synced", result: BrowserCredentialImportResult): Notice {
  const count = result.imported;
  const skipped = result.skipped;
  const text =
    action === "imported"
      ? m(
          msg`${plural(
            { count },
            {
              one: part`Imported ${{ count }} login`,
              other: part`Imported ${{ count }} logins`,
            },
          )} (${{ skipped }} skipped)`,
        )
      : m(
          msg`${plural(
            { count },
            {
              one: part`Synced ${{ count }} login`,
              other: part`Synced ${{ count }} logins`,
            },
          )} (${{ skipped }} skipped)`,
        );
  return { tone: "info", text };
}

function noticeText(notice: Notice) {
  if (notice === null) return null;
  return (
    <p
      role={notice.tone === "error" ? "alert" : "status"}
      className={notice.tone === "error" ? "text-destructive" : undefined}
    >
      {notice.text}
    </p>
  );
}

export function SavedLoginsSettings() {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const { environment } = useSettingsScope();
  const search = searchableSetting("browser-saved-logins");
  return (
    <SettingsSection id="saved-logins" title={search.title}>
      {environment === null ? (
        <SettingsRow
          {...search}
          description={gt`Connect to an environment to manage its saved logins.`}
        />
      ) : (
        <SavedLoginsControls
          key={environment.environmentId}
          environmentId={environment.environmentId}
          target={environment.entry.target}
        />
      )}
    </SettingsSection>
  );
}

function SavedLoginsControls({
  environmentId,
  target,
}: {
  readonly environmentId: EnvironmentId;
  readonly target: ConnectionTarget;
}) {
  const list = useEnvironmentQuery(browserCredentialEnvironment.list({ environmentId, input: {} }));
  const managers = list.data?.managers ?? null;
  return (
    <>
      <LoginsRow
        environmentId={environmentId}
        target={target}
        credentials={list.data?.credentials ?? null}
        error={list.error}
      />
      <OnePasswordRow environmentId={environmentId} status={managers?.one_password ?? null} />
      <BitwardenRow environmentId={environmentId} status={managers?.bitwarden ?? null} />
    </>
  );
}

function LoginsRow({
  environmentId,
  target,
  credentials,
  error,
}: {
  readonly environmentId: EnvironmentId;
  readonly target: ConnectionTarget;
  readonly credentials: ReadonlyArray<BrowserCredential> | null;
  readonly error: string | null;
}) {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const canImport = useAtomValue(browserCredentialEnvironment.import.permissionAtom(environmentId));
  const canRemove = useAtomValue(browserCredentialEnvironment.remove.permissionAtom(environmentId));
  const runImport = useAtomCommand(browserCredentialEnvironment.import, { reportFailure: false });
  const runRemove = useAtomCommand(browserCredentialEnvironment.remove, { reportFailure: false });
  const [filter, setFilter] = useState("");
  const [pending, setPending] = useState<"import" | "remove" | null>(null);
  const busy = pending !== null;
  const [notice, setNotice] = useState<Notice>(null);
  const [confirmRemoveAll, setConfirmRemoveAll] = useState(false);
  const importOffered = canImport && offersBrowserPasswordImport(previewBridge !== null, target);

  const importFrom = async (source: BrowserImportSource, profile: BrowserImportSourceProfile) => {
    const bridge = previewBridge;
    if (bridge === null || busy) return;
    setPending("import");
    setNotice(null);
    const entries = await bridge
      .readBrowserPasswords({ sourceId: source.id, sourceProfileDirectory: profile.directory })
      .catch((cause: unknown) => {
        setNotice({
          tone: "error",
          text: browserImportFailureMessage(importFailureReason(cause), m),
        });
        return null;
      });
    if (entries === null) {
      setPending(null);
      return;
    }
    await submitImport(`${source.name} (${profile.name})`, entries);
  };

  const csvInput = useRef<HTMLInputElement>(null);
  const importCsv = async (file: File) => {
    if (busy) return;
    setNotice(null);
    if (file.size > MAX_CSV_BYTES) {
      setNotice({
        tone: "error",
        text: m(msg("That file is too large to be a password export.")),
      });
      return;
    }
    setPending("import");
    const entries = parsePasswordCsv(await file.text());
    if (entries === null || entries.length === 0) {
      setPending(null);
      setNotice({
        tone: "error",
        text:
          entries === null
            ? m(
                msg(
                  "That file has no url and password columns. Export passwords as CSV from your browser or password manager.",
                ),
              )
            : m(msg("No logins with a site and password were found in that file.")),
      });
      return;
    }
    // Re-importing a file with the same name replaces its earlier logins.
    await submitImport(`CSV (${file.name})`, entries);
  };

  const submitImport = async (
    sourceName: string,
    entries: ReadonlyArray<BrowserCredentialImportEntry>,
  ) => {
    const result = await runImport({
      environmentId,
      input: { sourceName: sourceName.slice(0, 128), entries },
    });
    setPending(null);
    setNotice(
      result._tag === "Success" ? countNotice("imported", result.value) : failureNotice(result),
    );
  };

  const remove = async (credentialIds: ReadonlyArray<BrowserCredential["id"]>) => {
    setPending("remove");
    setNotice(null);
    const result = await runRemove({ environmentId, input: { credentialIds } });
    setPending(null);
    setConfirmRemoveAll(false);
    setNotice(failureNotice(result));
  };

  const filtered = credentials === null ? [] : filterSavedLogins(credentials, filter);
  const visible = filtered.slice(0, MAX_RENDERED_LOGINS);

  return (
    <SettingsRow
      {...searchableSetting("browser-saved-logins")}
      title={gt({ context: "noun" })`Logins`}
      description={gt`Agents can fill these logins on the matching site without seeing the password.`}
      status={
        error !== null
          ? noticeText({ tone: "error", text: error })
          : notice !== null
            ? noticeText(notice)
            : isElectron && canImport && !importOffered
              ? gt`Select this machine's environment to import logins from a browser.`
              : null
      }
      control={
        canImport || (canRemove && credentials !== null && credentials.length > 0) ? (
          <>
            {canImport ? (
              <>
                <input
                  ref={csvInput}
                  type="file"
                  accept=".csv,text/csv"
                  className="sr-only"
                  tabIndex={-1}
                  aria-hidden
                  onChange={(event) => {
                    const file = event.target.files?.[0];
                    event.target.value = "";
                    if (file) void importCsv(file);
                  }}
                />
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busy}
                  onClick={() => csvInput.current?.click()}
                >
                  <T>Import CSV</T>
                </Button>
              </>
            ) : null}
            {importOffered ? (
              <BrowserPasswordImportMenu
                disabled={busy}
                importing={pending === "import"}
                onImport={(source, profile) => void importFrom(source, profile)}
              />
            ) : null}
            {canRemove && credentials !== null && credentials.length > 0 ? (
              <Button
                size="sm"
                variant="destructive-outline"
                disabled={busy}
                onClick={() => setConfirmRemoveAll(true)}
              >
                <T>Remove all</T>
              </Button>
            ) : null}
          </>
        ) : null
      }
    >
      <div className="mt-2 mb-2 space-y-2">
        {credentials !== null && credentials.length > FILTER_THRESHOLD ? (
          <Input
            type="search"
            size="sm"
            placeholder={gt`Filter by site, username, or source`}
            aria-label={gt`Filter saved logins`}
            value={filter}
            onChange={(event) => setFilter(event.target.value)}
          />
        ) : null}
        {credentials === null ? (
          error === null ? (
            <p role="status" className="text-xs text-muted-foreground">
              <T>Loading saved logins…</T>
            </p>
          ) : null
        ) : credentials.length === 0 ? (
          <p className="text-xs text-muted-foreground">
            <T>No saved logins yet.</T>
          </p>
        ) : filtered.length === 0 ? (
          <p className="text-xs text-muted-foreground">
            <T>
              No logins match “<Var>{filter.trim()}</Var>”.
            </T>
          </p>
        ) : (
          <div className="max-h-96 overflow-y-auto rounded-lg border border-border/60">
            {visible.map((credential, index) => {
              const host = savedLoginHost(credential.origin);
              return (
                <div
                  key={credential.id}
                  className={
                    index > 0
                      ? "flex items-center gap-3 border-t border-border/60 px-3 py-2"
                      : "flex items-center gap-3 px-3 py-2"
                  }
                >
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm text-foreground">{host}</p>
                    <p className="truncate text-xs text-muted-foreground">
                      {credential.username || <T>No username</T>}
                      {" · "}
                      {credential.sourceName}
                    </p>
                  </div>
                  {canRemove ? (
                    <Button
                      size="icon-xs"
                      variant="ghost-muted"
                      disabled={busy}
                      aria-label={
                        credential.username
                          ? gt`Remove ${{ username: credential.username }} for ${{ host }}`
                          : gt`Remove login for ${{ host }}`
                      }
                      onClick={() => void remove([credential.id])}
                    >
                      <Trash2Icon />
                    </Button>
                  ) : null}
                </div>
              );
            })}
          </div>
        )}
        {filtered.length > visible.length ? (
          <p className="text-xs text-muted-foreground">
            <T>
              Showing <Var>{visible.length.toLocaleString()}</Var> of{" "}
              <Var>{filtered.length.toLocaleString()}</Var>.
            </T>{" "}
            <T>Filter to find others.</T>
          </p>
        ) : null}
      </div>
      <AlertDialog
        open={confirmRemoveAll}
        onOpenChange={(open) => {
          if (!open && !busy) setConfirmRemoveAll(false);
        }}
      >
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>
              <T>Remove all saved logins?</T>
            </AlertDialogTitle>
            <AlertDialogDescription>
              <T>Agents can no longer fill them.</T>{" "}
              <T>
                Imported passwords are deleted from this environment; items in 1Password and
                Bitwarden stay in their vaults and can be synced again.
              </T>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose disabled={busy} render={<Button variant="outline" disabled={busy} />}>
              <T context="verb">Cancel</T>
            </AlertDialogClose>
            <Button
              variant="destructive"
              disabled={busy || credentials === null}
              onClick={() => {
                if (credentials !== null) void remove(credentials.map((entry) => entry.id));
              }}
            >
              {pending === "remove" ? <T>Removing…</T> : <T>Remove all</T>}
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </SettingsRow>
  );
}

function BrowserPasswordImportMenu({
  disabled,
  importing,
  onImport,
}: {
  readonly disabled: boolean;
  readonly importing: boolean;
  readonly onImport: (source: BrowserImportSource, profile: BrowserImportSourceProfile) => void;
}) {
  const [sources, setSources] = useState<ReadonlyArray<BrowserImportSource> | null>(null);
  const loadSources = () => {
    void previewBridge
      ?.listBrowserImportSources()
      .then(setSources)
      .catch(() => setSources((previous) => previous ?? []));
  };
  const importable = (sources ?? []).filter(
    (source) =>
      source.profiles.length > 0 &&
      source.unavailable !== "notInstalled" &&
      source.unavailable !== "unsupportedPlatform",
  );
  return (
    <Menu onOpenChange={(open) => open && loadSources()}>
      <MenuTrigger render={<Button size="sm" variant="outline" disabled={disabled} />}>
        {importing ? <T>Importing…</T> : <T>Import from browser</T>}
      </MenuTrigger>
      <MenuPopup align="end">
        {sources === null ? (
          <MenuItem disabled>
            <T>Looking for browsers…</T>
          </MenuItem>
        ) : importable.length === 0 ? (
          <MenuItem disabled>
            <T>No supported browsers found</T>
          </MenuItem>
        ) : (
          importable.map((source, index) => (
            <MenuGroup key={source.id}>
              {index > 0 ? <MenuSeparator /> : null}
              <MenuGroupLabel>{source.name}</MenuGroupLabel>
              {source.profiles.map((profile) => (
                <MenuItem key={profile.directory} onClick={() => onImport(source, profile)}>
                  {profile.name}
                </MenuItem>
              ))}
            </MenuGroup>
          ))
        )}
      </MenuPopup>
    </Menu>
  );
}

function OnePasswordRow({
  environmentId,
  status,
}: {
  readonly environmentId: EnvironmentId;
  readonly status: BrowserCredentialManagerStatus | null;
}) {
  const gt = useGT();
  const canSync = useAtomValue(browserCredentialEnvironment.sync.permissionAtom(environmentId));
  const runSync = useAtomCommand(browserCredentialEnvironment.sync, { reportFailure: false });
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<Notice>(null);

  const sync = async () => {
    setBusy(true);
    setNotice(null);
    const result = await runSync({ environmentId, input: { manager: "one_password" } });
    setBusy(false);
    setNotice(
      result._tag === "Success" ? countNotice("synced", result.value) : failureNotice(result),
    );
  };

  return (
    <SettingsRow
      title="1Password"
      description={
        status === null ? gt`Checking…` : passwordManagerStatusCopy("one_password", status)
      }
      status={noticeText(notice)}
      control={
        status === "ready" && canSync ? (
          <Button size="sm" variant="outline" disabled={busy} onClick={() => void sync()}>
            {busy ? <T>Syncing…</T> : <T>Sync from 1Password</T>}
          </Button>
        ) : null
      }
    />
  );
}

function BitwardenRow({
  environmentId,
  status,
}: {
  readonly environmentId: EnvironmentId;
  readonly status: BrowserCredentialManagerStatus | null;
}) {
  const gt = useGT();
  const canUnlock = useAtomValue(
    browserCredentialEnvironment.unlockBitwarden.permissionAtom(environmentId),
  );
  const canLock = useAtomValue(
    browserCredentialEnvironment.lockBitwarden.permissionAtom(environmentId),
  );
  const canSync = useAtomValue(browserCredentialEnvironment.sync.permissionAtom(environmentId));
  const runUnlock = useAtomCommand(browserCredentialEnvironment.unlockBitwarden, {
    reportFailure: false,
  });
  const runLock = useAtomCommand(browserCredentialEnvironment.lockBitwarden, {
    reportFailure: false,
  });
  const runSync = useAtomCommand(browserCredentialEnvironment.sync, { reportFailure: false });
  const [masterPassword, setMasterPassword] = useState("");
  const [pending, setPending] = useState<"unlock" | "lock" | "sync" | null>(null);
  const [notice, setNotice] = useState<Notice>(null);

  const unlock = async () => {
    if (masterPassword === "" || pending !== null) return;
    const input = { masterPassword };
    setMasterPassword("");
    setPending("unlock");
    setNotice(null);
    const result = await runUnlock({ environmentId, input });
    setPending(null);
    setNotice(failureNotice(result));
  };

  const lock = async () => {
    setPending("lock");
    setNotice(null);
    const result = await runLock({ environmentId, input: {} });
    setPending(null);
    setNotice(failureNotice(result));
  };

  const sync = async () => {
    setPending("sync");
    setNotice(null);
    const result = await runSync({ environmentId, input: { manager: "bitwarden" } });
    setPending(null);
    setNotice(
      result._tag === "Success" ? countNotice("synced", result.value) : failureNotice(result),
    );
  };

  return (
    <SettingsRow
      title={gt`Bitwarden`}
      description={status === null ? gt`Checking…` : passwordManagerStatusCopy("bitwarden", status)}
      status={noticeText(notice)}
      control={
        status === "locked" && canUnlock ? (
          <form
            className="flex w-full items-center gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              void unlock();
            }}
          >
            <div className="min-w-0 flex-1 @min-[32rem]/settings-row:w-48 @min-[32rem]/settings-row:flex-none">
              <Input
                type="password"
                size="sm"
                autoComplete="off"
                placeholder={gt`Master password`}
                aria-label={gt`Bitwarden master password`}
                disabled={pending !== null}
                value={masterPassword}
                onChange={(event) => setMasterPassword(event.target.value)}
              />
            </div>
            <Button type="submit" size="sm" disabled={pending !== null || masterPassword === ""}>
              {pending === "unlock" ? <T>Unlocking…</T> : <T context="verb">Unlock</T>}
            </Button>
          </form>
        ) : status === "ready" && (canSync || canLock) ? (
          <>
            {canSync ? (
              <Button
                size="sm"
                variant="outline"
                disabled={pending !== null}
                onClick={() => void sync()}
              >
                {pending === "sync" ? <T>Syncing…</T> : <T>Sync from Bitwarden</T>}
              </Button>
            ) : null}
            {canLock ? (
              <Button
                size="sm"
                variant="outline"
                disabled={pending !== null}
                onClick={() => void lock()}
              >
                {pending === "lock" ? <T>Locking…</T> : <T context="verb">Lock</T>}
              </Button>
            ) : null}
          </>
        ) : null
      }
    />
  );
}
