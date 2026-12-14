import { useAtomValue } from "@effect/atom-react";
import {
  AuthAccessWriteScope,
  AuthPreviewOperateScope,
  type BrowserImportSource,
  type EnvironmentId,
  type ExternalBrowserHostSummary,
} from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { useState } from "react";

import { useOpenInSystemBrowser } from "~/browser/useOpenInSystemBrowser";
import { environmentIdsKey } from "~/state/environmentAtomList";
import { useEnvironments } from "~/state/environments";
import { useExternalBrowserSnapshots } from "~/state/preview";
import { preparedConnectionsAtom, useEnvironmentsWithScope } from "~/state/session";

import {
  createExternalBrowserPairingLink,
  isReachableByExternalBrowser,
} from "../ExternalBrowserBridge";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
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
import { toastManager } from "../ui/toast";
import { addBrowserExtensionExtraLinks, resolveBrowserExtensionPairingUrl } from "./pairingUrls";
import { settingsScopeEnvironmentLabel } from "./settingsScopeAxis";

/** Whether a paired browser is this installed one: "Chrome" is "Google Chrome", "Brave" is "Brave Browser". */
function isSameBrowser(installedName: string, pairedBrowserName: string): boolean {
  const installed = installedName.toLowerCase();
  const paired = pairedBrowserName.toLowerCase();
  return installed.includes(paired) || paired.includes(installed);
}

/** Whether this computer's browser serves the environment; on this computer's own one, only through loopback. */
export function isBrowserConnected(
  source: BrowserImportSource,
  hosts: ReadonlyArray<ExternalBrowserHostSummary>,
  local: boolean,
): boolean {
  return hosts.some(
    (host) => (!local || host.loopbackShared) && isSameBrowser(source.name, host.browserName),
  );
}

/**
 * Asks which environments a browser on this computer pairs with, then opens one page there that
 * pairs them all. The page is this computer's own `/pair-browser`, so it always pairs here too;
 * the extension takes the other environments' links only from a page on loopback.
 */
export function PairBrowserDialog({
  localEnvironmentId,
  source,
  open,
  onOpenChange,
}: {
  readonly localEnvironmentId: EnvironmentId;
  readonly source: BrowserImportSource;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
}) {
  const [busy, setBusy] = useState(false);
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next && busy) return;
        onOpenChange(next);
      }}
    >
      {open ? (
        <PairBrowserDialogPopup
          localEnvironmentId={localEnvironmentId}
          source={source}
          busy={busy}
          setBusy={setBusy}
          onDone={() => onOpenChange(false)}
        />
      ) : null}
    </Dialog>
  );
}

function PairBrowserDialogPopup({
  localEnvironmentId,
  source,
  busy,
  setBusy,
  onDone,
}: {
  readonly localEnvironmentId: EnvironmentId;
  readonly source: BrowserImportSource;
  readonly busy: boolean;
  readonly setBusy: (busy: boolean) => void;
  readonly onDone: () => void;
}) {
  const gt = useGT();
  const openInSystemBrowser = useOpenInSystemBrowser(localEnvironmentId);
  const { environments: all } = useEnvironments();
  const environments = all
    .filter((environment) => environment.connection.phase === "connected")
    .toSorted(
      (a, b) =>
        Number(b.environmentId === localEnvironmentId) -
        Number(a.environmentId === localEnvironmentId),
    );
  const ids = environments.map((environment) => environment.environmentId);
  const prepared = useAtomValue(preparedConnectionsAtom(environmentIdsKey(ids)));
  const snapshots = useExternalBrowserSnapshots(ids);
  const canShare = useEnvironmentsWithScope(environments, AuthAccessWriteScope);
  const canOperate = useEnvironmentsWithScope(environments, AuthPreviewOperateScope);
  // Only what the user changed; the rest follows each environment's state as it arrives.
  const [picked, setPicked] = useState<ReadonlyMap<EnvironmentId, boolean>>(new Map());

  const rows = environments.map((environment, index) => {
    const id = environment.environmentId;
    const local = id === localEnvironmentId;
    const connected = isBrowserConnected(source, snapshots[index]?.hosts ?? [], local);
    const blocked = !isReachableByExternalBrowser(prepared[index]!)
      ? gt`Not available over T3 Connect yet.`
      : !(canShare.has(id) && canOperate.has(id))
        ? gt`You need access to share and to operate previews here. Ask its owner for a pairing link, then paste it in the extension's popup.`
        : null;
    // The page opens from this computer, so it always pairs here. Elsewhere a browser of the same
    // name may be another machine's, so a connected one is only unchecked, not ruled out.
    const fixed = local || blocked !== null;
    return {
      environment,
      local,
      connected,
      blocked,
      fixed,
      checked: fixed ? local && !connected && blocked === null : (picked.get(id) ?? !connected),
    };
  });
  const extra = rows.filter((row) => !row.local && row.checked);
  const localRow = rows.find((row) => row.local);
  const canSubmit = localRow?.blocked === null && (localRow.checked || extra.length > 0);

  const pair = async () => {
    if (busy || !canSubmit) return;
    setBusy(true);
    // The extension skips an environment it already serves, so the page carries a local token
    // even when only the other environments are new.
    const [page, ...links] = await Promise.all([
      createExternalBrowserPairingLink(localEnvironmentId, resolveBrowserExtensionPairingUrl),
      ...extra.map((row) => createExternalBrowserPairingLink(row.environment.environmentId)),
    ]);
    if (page === null || page === undefined) {
      setBusy(false);
      toastManager.add({ type: "error", title: gt`Could not create a pairing link` });
      return;
    }
    extra.forEach((row, index) => {
      if (links[index] !== null) return;
      toastManager.add({
        type: "warning",
        title: gt`Could not pair with ${{ environment: row.environment.label }}`,
      });
    });
    const link = addBrowserExtensionExtraLinks(
      page,
      links.filter((entry): entry is string => entry !== null),
    );
    const opened =
      (await window.desktopBridge?.preview.openUrlInBrowser(source.id, link).catch(() => false)) ??
      false;
    if (!opened) {
      await openInSystemBrowser(link).then(
        () =>
          toastManager.add({
            type: "info",
            title: gt`Opened in your default browser`,
            description: gt`T3 Code could not open ${{ browser: source.name }} directly.`,
          }),
        (error: unknown) =>
          toastManager.add({
            type: "error",
            title: gt`Could not open the pairing link`,
            ...(error instanceof Error ? { description: error.message } : {}),
          }),
      );
    }
    setBusy(false);
    onDone();
  };

  return (
    <DialogPopup className="max-w-md">
      <DialogHeader>
        <DialogTitle>{gt`Pair ${{ browser: source.name }} with your environments`}</DialogTitle>
        <DialogDescription>
          {gt`Agents on the checked environments can open tabs in ${{ browser: source.name }}. On supervised threads, you approve each new site.`}
        </DialogDescription>
      </DialogHeader>
      <DialogPanel>
        <ul className="max-h-72 divide-y overflow-y-auto rounded-lg border">
          {rows.map(({ environment, local, connected, blocked, fixed, checked }) => (
            <li key={environment.environmentId}>
              <label className="flex cursor-pointer items-start gap-2.5 px-3 py-2 text-sm has-data-disabled:cursor-default">
                <Checkbox
                  className="mt-0.5"
                  checked={checked}
                  disabled={busy || fixed}
                  onCheckedChange={(next) =>
                    setPicked((current) =>
                      new Map(current).set(environment.environmentId, next === true),
                    )
                  }
                />
                <span className="min-w-0 flex-1">
                  <span className="block truncate font-medium">
                    {settingsScopeEnvironmentLabel(environment, environments)}
                  </span>
                  {blocked !== null ? (
                    <span className="block text-xs text-muted-foreground">{blocked}</span>
                  ) : connected ? (
                    <span className="block text-xs text-muted-foreground">
                      {gt({ context: "state of a connected browser" })`Connected`}
                    </span>
                  ) : local ? (
                    <span className="block text-xs text-muted-foreground">
                      <T>This computer. The pairing page opens from here.</T>
                    </span>
                  ) : null}
                </span>
              </label>
            </li>
          ))}
        </ul>
      </DialogPanel>
      <DialogFooter variant="bare">
        <DialogClose disabled={busy} render={<Button variant="outline" type="button" />}>
          <T>Cancel</T>
        </DialogClose>
        <Button disabled={busy || !canSubmit} onClick={() => void pair()}>
          {gt({ context: "verb, pairs a browser with environments" })`Pair`}
        </Button>
      </DialogFooter>
    </DialogPopup>
  );
}
