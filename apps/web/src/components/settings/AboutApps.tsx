import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { msg, T, useGT, useMessages } from "gt-react";
import { useState, type ReactNode } from "react";

import { BETTER_T3_BUILD, BETTER_T3_URL, T3_CODE_REPOSITORY_URL } from "../../branding";
import { isElectron } from "../../env";
import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { isMacPlatform } from "../../lib/utils";
import { installBetterT3Update, useBetterT3Update } from "../../state/betterT3Update";
import { Switch } from "../ui/switch";
import { useRunningAppVersion } from "../../state/desktopUpdate";
import { BetterT3Mark } from "../BetterT3Mark";
import { T3AppIcon } from "../T3AppIcon";
import { Button, InlineButton } from "../ui/button";
import { KbdShortcut } from "../ui/kbd";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { useSettingsSearchTarget } from "./settingsLayout";

function CopyableVersion({ value, label }: { readonly value: string; readonly label: string }) {
  const gt = useGT();
  const messages = useMessages();
  const { copyToClipboard } = useCopyToClipboard<void>({
    target: {
      target: "version",
      unavailableMessage: msg("Clipboard API is unavailable while copying version."),
      failureMessage: msg("Failed to copy version to the clipboard."),
    },
    onError: (error) => {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not copy version`,
          description: thrownErrorMessage(error, messages),
        }),
      );
    },
  });
  return (
    <SharedTooltipTrigger
      render={
        <InlineButton
          tone="muted"
          aria-label={label}
          onClick={() => copyToClipboard(value, undefined)}
        >
          <code className="text-xs [overflow-wrap:anywhere]">{value}</code>
        </InlineButton>
      }
      label={<T>Copy version</T>}
    />
  );
}

function AppCard({
  id,
  mark,
  name,
  description,
  version,
  note,
  actions,
}: {
  readonly id?: string | undefined;
  readonly mark: ReactNode;
  readonly name: string;
  readonly description: ReactNode;
  readonly version: ReactNode;
  readonly note?: ReactNode;
  readonly actions: ReactNode;
}) {
  const targetRef = useSettingsSearchTarget<HTMLElement>(id);
  return (
    <article
      id={id}
      ref={targetRef}
      tabIndex={-1}
      className="group/mark flex min-w-0 flex-col rounded-2xl border border-border/70 bg-card p-5 outline-none"
    >
      <div className="flex items-center gap-4">
        <span aria-hidden className="size-14 shrink-0">
          {mark}
        </span>
        <div className="min-w-0">
          <h2 className="text-lg font-semibold tracking-tight text-foreground">{name}</h2>
          <div className="flex min-w-0 items-baseline gap-1.5 text-xs text-muted-foreground">
            {version}
          </div>
        </div>
      </div>
      <p className="mt-4 text-pretty text-sm text-muted-foreground">{description}</p>
      {note ? <div className="mt-2 text-xs text-muted-foreground">{note}</div> : null}
      <div className="mt-auto flex flex-wrap items-center gap-2 pt-5">{actions}</div>
    </article>
  );
}

function BetterT3Controls() {
  const gt = useGT();
  const status = useBetterT3Update(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  if (!status?.app) return null;
  const run = async (action: "install" | "standard" | "on" | "off") => {
    setBusy(true);
    setMessage("");
    try {
      await installBetterT3Update(action);
      if (action === "install") setMessage(gt`Up to date`);
    } catch (error) {
      setMessage(error instanceof Error ? error.message : gt`Update failed`);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="mt-3 flex flex-col gap-2">
      {status.target && (
        <span>
          {status.target === status.app ? gt`Matches T3 Code` : gt`Built for T3 Code`}{" "}
          {status.target}
        </span>
      )}
      {status.auto !== undefined && (
        <label className="flex items-center justify-between gap-2">
          {gt`Automatic updates`}
          <Switch
            disabled={busy}
            checked={status.auto}
            onCheckedChange={(on) => void run(on ? "on" : "off")}
          />
        </label>
      )}
      <div className="flex flex-wrap gap-2">
        {status.auto !== undefined && (
          <Button size="sm" variant="outline" disabled={busy} onClick={() => void run("install")}>
            {status.ready ? gt`Install update` : gt`Check and install updates`}
          </Button>
        )}
        <Button
          size="sm"
          variant="outline"
          disabled={busy}
          onClick={() => void run("standard")}
        >{gt`Use standard interface`}</Button>
      </div>
      {message && <span role="status">{message}</span>}
    </div>
  );
}

/** The app and the interface it is running, side by side. */
export function AboutApps({
  id,
  updateNote,
  updateAction,
}: {
  readonly id?: string | undefined;
  readonly updateNote?: ReactNode;
  readonly updateAction?: ReactNode;
}) {
  const gt = useGT();
  const version = useRunningAppVersion();
  return (
    <div className="@container/about">
      <div className="grid gap-3 @min-[34rem]/about:grid-cols-2">
        <AppCard
          id={id}
          mark={<T3AppIcon className="size-full rounded-xl" />}
          name="T3 Code"
          description={<T>The app itself: its server, your threads, and your agents.</T>}
          version={
            <>
              <span>
                <T>Version</T>
              </span>
              <CopyableVersion value={version} label={gt`Copy version ${{ version }}`} />
            </>
          }
          note={updateNote}
          actions={
            <>
              {updateAction}
              <Button
                size="sm"
                variant="outline"
                render={
                  <a href={T3_CODE_REPOSITORY_URL} target="_blank" rel="noreferrer noopener" />
                }
              >
                GitHub
              </Button>
            </>
          }
        />
        <AppCard
          mark={<BetterT3Mark className="size-full" />}
          name="Better T3"
          description={
            <T>
              The interface you are looking at: a calmer T3 Code for the Mac. Unofficial, and not
              made, supported or endorsed by T3 Tools, Inc.
            </T>
          }
          version={
            BETTER_T3_BUILD ? (
              <>
                <span>
                  <T context="noun, an identifier of a built app">Build</T>
                </span>
                <CopyableVersion
                  value={BETTER_T3_BUILD}
                  label={gt`Copy build ${{ build: BETTER_T3_BUILD }}`}
                />
              </>
            ) : null
          }
          note={
            isElectron && isMacPlatform(navigator.platform) ? (
              <>
                {" "}
                <T>
                  <KbdShortcut>⇧⌘F</KbdShortcut> switches to the standard interface and back.
                </T>
                <BetterT3Controls />
              </>
            ) : undefined
          }
          actions={
            <Button
              size="sm"
              variant="outline"
              render={<a href={BETTER_T3_URL} target="_blank" rel="noreferrer noopener" />}
            >
              <T>See what's different</T>
            </Button>
          }
        />
      </div>
      <p className="mt-3 text-xs text-muted-foreground">
        <T>
          Better T3 is an unofficial personal fork. It is not made, supported, or endorsed by T3
          Tools, Inc.
        </T>
      </p>
    </div>
  );
}
