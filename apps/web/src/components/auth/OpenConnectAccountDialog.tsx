import type { OpenConnectPasskeySummary } from "@t3tools/contracts/openconnect";
import { T, useGT, useMessages } from "gt-react";
import { KeyRoundIcon, LogOutIcon, Trash2Icon, UserIcon } from "lucide-react";
import { useEffect, useState } from "react";

import { type OpenConnectAccountPageUrl, useCloudAuth } from "../../cloud/openConnectAuth";
import { cn } from "../../lib/utils";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { Dialog, DialogPanel, DialogPopup, DialogTitle } from "../ui/dialog";
import { toastManager } from "../ui/toast";
import {
  OpenConnectProfilePage,
  OpenConnectProfileRefreshButton,
  OpenConnectProfileRow,
} from "./OpenConnectProfilePage";
import { T3_CONNECT_ACCOUNT_PAGES } from "./T3ConnectAccountPages";

const dateFormatter = new Intl.DateTimeFormat(undefined, { dateStyle: "medium" });

function formatOptionalDate(iso: string | null): string | null {
  if (!iso) return null;
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? null : dateFormatter.format(date);
}

function OpenConnectAccountOverviewPage() {
  const { account, signOut, listPasskeys, deletePasskey, deleteAccount } = useCloudAuth();
  const gt = useGT();
  const [passkeys, setPasskeys] = useState<ReadonlyArray<OpenConnectPasskeySummary> | null>(null);
  const [passkeysRefreshing, setPasskeysRefreshing] = useState(false);
  const [passkeysError, setPasskeysError] = useState<string | null>(null);
  const [deletingPasskeyId, setDeletingPasskeyId] = useState<string | null>(null);
  const [confirmDeleteOpen, setConfirmDeleteOpen] = useState(false);
  const [deletingAccount, setDeletingAccount] = useState(false);

  const loadPasskeys = async () => {
    setPasskeysRefreshing(true);
    setPasskeysError(null);
    try {
      const list = await listPasskeys();
      setPasskeys(list);
    } catch (error) {
      setPasskeysError(error instanceof Error ? error.message : gt("Could not load passkeys."));
    } finally {
      setPasskeysRefreshing(false);
    }
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fetches registered passkeys from the relay when the Account overview tab mounts
  useEffect(() => {
    let cancelled = false;
    void listPasskeys()
      .then((list) => {
        if (!cancelled) setPasskeys(list);
      })
      .catch((error: unknown) => {
        if (!cancelled) {
          setPasskeysError(error instanceof Error ? error.message : gt("Could not load passkeys."));
          setPasskeys([]);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [gt, listPasskeys]);

  const handleDeletePasskey = async (credentialId: string) => {
    if (deletingPasskeyId) return;
    setDeletingPasskeyId(credentialId);
    try {
      await deletePasskey(credentialId);
      setPasskeys((current) =>
        current ? current.filter((item) => item.credentialId !== credentialId) : current,
      );
      toastManager.add({ type: "success", title: gt("Passkey removed") });
    } catch (error) {
      toastManager.add({
        type: "error",
        title: gt("Could not remove passkey"),
        description: error instanceof Error ? error.message : undefined,
      });
    } finally {
      setDeletingPasskeyId(null);
    }
  };

  const handleDeleteAccount = async () => {
    if (deletingAccount) return;
    setDeletingAccount(true);
    try {
      await deleteAccount();
      toastManager.add({ type: "success", title: gt("Account deleted") });
    } catch (error) {
      toastManager.add({
        type: "error",
        title: gt("Could not delete account"),
        description: error instanceof Error ? error.message : undefined,
      });
    } finally {
      setDeletingAccount(false);
    }
  };

  if (!account) return null;

  return (
    <OpenConnectProfilePage
      title={gt("Account")}
      description={gt("Manage your OpenConnect identity, passkeys, and session.")}
      action={
        <div className="flex items-center gap-2">
          <OpenConnectProfileRefreshButton
            isPending={passkeysRefreshing || passkeys === null}
            onClick={() => void loadPasskeys()}
          />
          <Button size="sm" variant="outline" onClick={() => void signOut()}>
            <LogOutIcon className="size-3.5" />
            <T>Sign out</T>
          </Button>
        </div>
      }
    >
      <ul className="border-t">
        <OpenConnectProfileRow icon={<UserIcon className="size-4" />}>
          <div className="min-w-0">
            <h3 className="truncate text-sm leading-4.5 font-medium text-foreground">
              {account.displayName ?? account.email ?? account.id}
            </h3>
            {account.email && account.displayName ? (
              <p className="mt-0.5 truncate text-xs leading-4.5 text-muted-foreground">
                {account.email}
              </p>
            ) : null}
            {account.linkedProviders.length > 0 ? (
              <div className="mt-2 flex flex-wrap gap-1.5">
                {account.linkedProviders.map((provider) => (
                  <Badge key={provider} variant="outline">
                    {provider}
                  </Badge>
                ))}
              </div>
            ) : null}
          </div>
        </OpenConnectProfileRow>

        <OpenConnectProfileRow icon={<KeyRoundIcon className="size-4" />}>
          <div className="space-y-3">
            <div>
              <h3 className="text-sm leading-4.5 font-medium text-foreground">
                <T>Passkeys</T>
              </h3>
              <p className="mt-0.5 text-xs leading-4.5 text-muted-foreground">
                <T>Registered passkeys for signing in to this account.</T>
              </p>
            </div>
            {passkeysError ? (
              <p className="text-xs text-destructive-foreground" role="alert">
                {passkeysError}
              </p>
            ) : passkeys === null ? (
              <p className="text-xs text-muted-foreground">
                <T>Loading passkeys…</T>
              </p>
            ) : passkeys.length === 0 ? (
              <p className="text-xs text-muted-foreground">
                <T>No passkeys registered.</T>
              </p>
            ) : (
              <ul className="divide-y rounded-lg border">
                {passkeys.map((passkey) => {
                  const created = formatOptionalDate(passkey.createdAt);
                  const lastUsed = formatOptionalDate(passkey.lastUsedAt);
                  return (
                    <li
                      key={passkey.credentialId}
                      className="flex items-center justify-between gap-3 px-3 py-2.5"
                    >
                      <div className="min-w-0">
                        <p className="truncate text-xs font-medium text-foreground">
                          {passkey.label}
                        </p>
                        <p className="text-2xs text-muted-foreground">
                          {created ? gt("Added {date}", { date: created }) : ""}
                          {created && lastUsed ? " · " : ""}
                          {lastUsed ? gt("Last used {date}", { date: lastUsed }) : ""}
                        </p>
                      </div>
                      <Button
                        size="xs"
                        variant="ghost"
                        disabled={deletingPasskeyId !== null}
                        onClick={() => void handleDeletePasskey(passkey.credentialId)}
                      >
                        <Trash2Icon className="size-3.5" />
                        <T>Remove</T>
                      </Button>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        </OpenConnectProfileRow>

        <OpenConnectProfileRow icon={<Trash2Icon className="size-4" />}>
          <Collapsible open={confirmDeleteOpen} onOpenChange={setConfirmDeleteOpen}>
            <div className="flex items-start justify-between gap-4">
              <div className="min-w-0">
                <h3 className="text-sm leading-4.5 font-medium text-foreground">
                  <T>Delete account</T>
                </h3>
                <p className="mt-1 text-xs leading-4.5 text-muted-foreground">
                  <T>Permanently remove this OpenConnect account and revoke linked devices.</T>
                </p>
              </div>
              <CollapsibleTrigger
                render={
                  <Button size="sm" variant="destructive-outline" disabled={deletingAccount}>
                    <T>Delete account</T>
                  </Button>
                }
              />
            </div>
            <CollapsiblePanel>
              <div className="pt-3">
                <div className="rounded-lg border border-input bg-muted/32 px-5 py-4 shadow-xs/5">
                  <h4 className="text-sm leading-4.5 font-semibold text-foreground">
                    <T>Confirm account deletion</T>
                  </h4>
                  <p className="mt-1 text-xs leading-4.5 text-muted-foreground">
                    <T>
                      All passkeys, OAuth links, mobile device registrations, and OpenConnect
                      environment links on this account will be deleted.
                    </T>
                  </p>
                  <div className="mt-4 flex justify-end gap-2">
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={deletingAccount}
                      onClick={() => setConfirmDeleteOpen(false)}
                    >
                      <T>Cancel</T>
                    </Button>
                    <Button
                      size="sm"
                      variant="destructive"
                      disabled={deletingAccount}
                      onClick={() => void handleDeleteAccount()}
                    >
                      {deletingAccount ? <T>Deleting…</T> : <T>Delete account</T>}
                    </Button>
                  </div>
                </div>
              </div>
            </CollapsiblePanel>
          </Collapsible>
        </OpenConnectProfileRow>
      </ul>
    </OpenConnectProfilePage>
  );
}

export function OpenConnectAccountDialog() {
  const { accountOpen, setAccountOpen, accountPage, setAccountPage, isSignedIn } = useCloudAuth();
  const gt = useGT();
  const m = useMessages();

  const pages: ReadonlyArray<{
    readonly url: OpenConnectAccountPageUrl;
    readonly label: string;
    readonly icon: React.ReactNode;
    readonly content: React.ReactNode;
  }> = [
    {
      url: "account",
      label: gt("Account"),
      icon: <UserIcon className="size-4" />,
      content: <OpenConnectAccountOverviewPage />,
    },
    ...T3_CONNECT_ACCOUNT_PAGES.map((page) => ({
      url: page.url,
      label: m(page.label),
      icon: page.icon,
      content: page.content,
    })),
  ];

  const activePage = pages.find((page) => page.url === accountPage) ?? pages[0]!;

  return (
    <Dialog open={accountOpen && Boolean(isSignedIn)} onOpenChange={(open) => setAccountOpen(open)}>
      <DialogPopup className="max-w-3xl">
        <DialogTitle className="sr-only">
          <T>OpenConnect account</T>
        </DialogTitle>
        <div className="flex min-h-[26rem] max-h-[80dvh] flex-col overflow-hidden rounded-[inherit] sm:flex-row">
          <aside className="shrink-0 border-b bg-muted/24 p-3 sm:w-52 sm:border-r sm:border-b-0">
            <nav aria-label={gt("Account sections")} className="flex flex-row gap-1 sm:flex-col">
              {pages.map((page) => {
                const isActive = page.url === activePage.url;
                return (
                  <button
                    key={page.url}
                    aria-current={isActive ? "page" : undefined}
                    className={cn(
                      "flex cursor-pointer items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-xs font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                      isActive
                        ? "bg-accent text-accent-foreground"
                        : "text-muted-foreground hover:bg-accent/50 hover:text-foreground",
                    )}
                    onClick={() => setAccountPage(page.url)}
                    type="button"
                  >
                    <span className="shrink-0">{page.icon}</span>
                    <span className="truncate">{page.label}</span>
                  </button>
                );
              })}
            </nav>
          </aside>

          <div className="min-w-0 flex-1">
            <DialogPanel>{activePage.content}</DialogPanel>
          </div>
        </div>
      </DialogPopup>
    </Dialog>
  );
}
