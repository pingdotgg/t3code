import type { BrowserPasskey, DesktopPreviewBridge } from "@t3tools/contracts/ipc";
import { T, useGT } from "gt-react";
import { GlobeIcon, KeyRoundIcon, MoreVertical, RefreshCwIcon } from "lucide-react";
import {
  Dialog,
  DialogPopup,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogPanel,
} from "../ui/dialog";
import { Menu, MenuTrigger, MenuPopup, MenuItem } from "../ui/menu";
import { Badge } from "../ui/badge";
import { useState } from "react";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { isMacPlatform, isWindowsPlatform } from "~/lib/utils";
import { useFormattingLocale } from "~/i18n/I18nProvider";
import { readLocalApi } from "~/localApi";
import { toastManager } from "../ui/toast";
import { SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

export function BrowserPasskeysSetting({
  bridge,
}: {
  readonly bridge: Pick<DesktopPreviewBridge, "listBrowserPasskeys" | "deleteBrowserPasskey">;
}) {
  const gt = useGT();
  const locale = useFormattingLocale();
  const searchableSetting = useSearchableSetting();
  const [open, setOpen] = useState(false);
  const [rows, setRows] = useState<ReadonlyArray<BrowserPasskey> | null>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const [search, setSearch] = useState("");
  if (!isMacPlatform(navigator.platform)) {
    const windows = isWindowsPlatform(navigator.platform);
    const description = windows
      ? gt`Manage passkeys saved on Windows 11 in Settings → Accounts → Passkeys.`
      : gt`To remove a passkey, use the password manager or security key app where you saved it.`;
    return (
      <SettingsRow
        {...searchableSetting("browser-passkeys")}
        description={description}
        control={
          windows ? (
            <Button
              size="sm"
              variant="outline"
              onClick={() => {
                void readLocalApi()
                  ?.shell.openSystemSettings("passkeys")
                  .catch(() => {
                    toastManager.add({
                      type: "error",
                      title: gt`Could not open System Settings`,
                      description,
                    });
                  });
              }}
            >{gt`Open settings`}</Button>
          ) : null
        }
      />
    );
  }
  const update = async (selected?: string) => {
    if (busy) return;
    setBusy(true);
    setError(false);
    try {
      if (!selected || (await bridge.deleteBrowserPasskey(selected))) {
        setRows(await bridge.listBrowserPasskeys());
      }
    } catch {
      setRows(undefined);
      setError(true);
    }
    setBusy(false);
  };
  const filter = search.trim().toLowerCase();
  const matches = rows?.filter((row) =>
    [row.site, row.account, row.fingerprint].some((value) => value?.toLowerCase().includes(filter)),
  );
  return (
    <SettingsRow
      {...searchableSetting("browser-passkeys")}
      description={gt`Manage Touch ID passkeys for all browser profiles on this Mac.`}
      control={
        <>
          <Button
            size="sm"
            variant="outline"
            disabled={busy}
            onClick={() => {
              setSearch("");
              setRows(undefined);
              setOpen(true);
              void update();
            }}
          >{gt`Manage`}</Button>
          <Dialog open={open} onOpenChange={setOpen}>
            <DialogPopup className="max-w-lg">
              <DialogHeader>
                <DialogTitle>
                  <span className="inline-flex items-center gap-2">
                    {gt`Saved passkeys`}
                    {rows && <Badge variant="secondary">{rows.length}</Badge>}
                  </span>
                </DialogTitle>
                <DialogDescription>{gt`Manage Touch ID passkeys for all browser profiles on this Mac.`}</DialogDescription>
              </DialogHeader>
              <DialogPanel>
                <div className="flex items-center gap-2">
                  <div className="min-w-0 flex-1">
                    <Input
                      type="search"
                      aria-label={gt`Search passkeys`}
                      placeholder={gt`Search by site, account or fingerprint`}
                      value={search}
                      onChange={(event) => setSearch(event.target.value)}
                    />
                  </div>
                  <Button
                    size="icon"
                    variant="outline"
                    disabled={busy}
                    aria-label={gt`Refresh`}
                    onClick={() => void update()}
                  >
                    <RefreshCwIcon />
                  </Button>
                </div>
                {busy && !rows && (
                  <p role="status" className="text-sm text-muted-foreground">{gt`Loading…`}</p>
                )}
                {error && (
                  <p role="alert" className="text-sm text-destructive">
                    <T>Could not access the Keychain. Refresh to check your passkeys.</T>
                  </p>
                )}
                {rows === null && (
                  <p className="text-sm text-muted-foreground">
                    <T>This build does not support Touch ID passkey management.</T>
                  </p>
                )}
                {rows?.length === 0 && (
                  <p role="status" className="text-sm text-muted-foreground">
                    <T>No saved Touch ID passkeys found.</T>
                  </p>
                )}

                {rows && rows.length > 0 && matches?.length === 0 && (
                  <p role="status" className="text-sm text-muted-foreground">
                    <T>No matching passkeys.</T>
                  </p>
                )}
                {matches && matches.length > 0 && (
                  <ul className="divide-y divide-border rounded-lg border border-border px-3">
                    {matches.map((row) => {
                      const site = row.site ?? `${gt`Unknown site`} · ${row.fingerprint.slice(-8)}`;
                      const Icon = row.site ? GlobeIcon : KeyRoundIcon;
                      return (
                        <li key={row.fingerprint} className="py-3">
                          <div className="flex items-center gap-3">
                            <Icon className="size-4 shrink-0 text-muted-foreground" />
                            <div className="min-w-0 flex-1">
                              <div className="truncate text-sm font-medium">
                                <bdi>{site}</bdi>
                              </div>
                              {row.account && (
                                <div dir="auto" className="truncate text-xs text-muted-foreground">
                                  {row.account}
                                </div>
                              )}
                              {row.created !== null && (
                                <div className="text-xs text-muted-foreground">{gt`Created ${{ date: new Date(row.created).toLocaleDateString(locale, { dateStyle: "medium" }) }}`}</div>
                              )}
                            </div>
                            <Menu>
                              <MenuTrigger
                                render={
                                  <Button
                                    size="icon-xs"
                                    variant="ghost-muted"
                                    disabled={busy}
                                    aria-label={gt`${{ name: row.account ?? site }} options`}
                                  />
                                }
                              >
                                <MoreVertical />
                              </MenuTrigger>
                              <MenuPopup align="end">
                                <MenuItem
                                  variant="destructive"
                                  onClick={() => void update(row.fingerprint)}
                                >
                                  <T>Delete…</T>
                                </MenuItem>
                              </MenuPopup>
                            </Menu>
                          </div>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </DialogPanel>
            </DialogPopup>
          </Dialog>
        </>
      }
    />
  );
}
