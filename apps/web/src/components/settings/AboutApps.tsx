import t3CodeIconUrl from "../../../../../assets/prod/t3-black-web-apple-touch-180.png";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { msg, T, useGT, useMessages } from "gt-react";
import { useState, type ReactNode } from "react";

import { BETTER_T3_BUILD, BETTER_T3_URL, T3_CODE_REPOSITORY_URL } from "../../branding";
import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { installBetterT3Update, useBetterT3Update } from "../../state/betterT3Update";
import { Switch } from "../ui/switch";
import { useRunningAppVersion } from "../../state/desktopUpdate";
import { BetterT3Mark } from "../BetterT3Mark";
import { T3Wordmark } from "../T3Wordmark";
import { Button, InlineButton } from "../ui/button";
import { KbdShortcut } from "../ui/kbd";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { SettingsRow, SettingsSection, useSettingsSearchTarget } from "./settingsLayout";

const BETTER_T3_NAME = "Better T3";

const COPY_TEXT = {
  version: {
    tooltip: msg("Copy version"),
    errorTitle: msg("Could not copy version"),
    target: {
      target: "version",
      unavailableMessage: msg("Clipboard API is unavailable while copying version."),
      failureMessage: msg("Failed to copy version to the clipboard."),
    },
  },
  build: {
    tooltip: msg("Copy build"),
    errorTitle: msg("Could not copy build"),
    target: {
      target: "build",
      unavailableMessage: msg("Clipboard API is unavailable while copying build."),
      failureMessage: msg("Failed to copy build to the clipboard."),
    },
  },
} as const;

function CopyableVersion({
  value,
  label,
  kind = "version",
}: {
  readonly value: string;
  readonly label: string;
  readonly kind?: keyof typeof COPY_TEXT;
}) {
  const messages = useMessages();
  const text = COPY_TEXT[kind];
  const { copyToClipboard } = useCopyToClipboard<void>({
    target: text.target,
    onError: (error) => {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: messages(text.errorTitle),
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
      label={messages(text.tooltip)}
    />
  );
}

const CardWordmark = () => (
  <T3Wordmark role="img" aria-label="T3" className="h-[1cap] w-auto shrink-0 text-foreground" />
);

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
  readonly name: ReactNode;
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
          <h2 className="flex items-baseline gap-1.5 text-xl font-medium tracking-tight text-muted-foreground">
            {name}
          </h2>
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

function useBetterT3Action() {
  const gt = useGT();
  const [busy, setBusy] = useState(false);
  const run = async (action: "install" | "standard" | "on" | "off") => {
    setBusy(true);
    const error = await installBetterT3Update(action).then(
      () => null,
      (reason: unknown) => (reason instanceof Error ? reason.message : String(reason)),
    );
    setBusy(false);
    if (error === null) return true;
    toastManager.add(
      stackedThreadToast({ type: "error", title: gt`Update failed`, description: error }),
    );
    return false;
  };
  return { busy, run };
}

function BetterT3Card() {
  const gt = useGT();
  const status = useBetterT3Update(null);
  const { busy, run } = useBetterT3Action();
  const [checked, setChecked] = useState(false);
  const updateLabel = busy
    ? gt`Checking…`
    : status?.ready
      ? gt`Update now`
      : checked
        ? gt`Up to date`
        : gt`Check for updates`;
  return (
    <AppCard
      mark={<BetterT3Mark className="size-full" />}
      name={
        <>
          {/* oxlint-disable-next-line t3code/no-untranslated-copy -- product wordmark */}
          {"Better"}
          <CardWordmark />
        </>
      }
      description={<T>The interface you are looking at: a calmer T3 Code for the Mac.</T>}
      version={
        BETTER_T3_BUILD ? (
          <>
            <span>
              <T context="noun, an identifier of a built app">Build</T>
            </span>
            <CopyableVersion
              kind="build"
              value={BETTER_T3_BUILD}
              label={gt`Copy build ${{ build: BETTER_T3_BUILD }}`}
            />
          </>
        ) : null
      }
      note={
        status?.target && status.target !== status.app ? (
          <>
            {gt`Built for T3 Code`} {status.target}
          </>
        ) : undefined
      }
      actions={
        <>
          {status?.auto !== undefined && (
            <Button
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={() => void run("install").then(setChecked)}
            >
              {updateLabel}
            </Button>
          )}
          <Button
            size="sm"
            variant="outline"
            render={<a href={BETTER_T3_URL} target="_blank" rel="noreferrer noopener" />}
          >
            <T>See what's different</T>
          </Button>
        </>
      }
    />
  );
}

/** Only where Better T3's background helper answers: the Mac app. */
export function BetterT3Section() {
  const gt = useGT();
  const status = useBetterT3Update(null);
  const { busy, run } = useBetterT3Action();
  if (!status?.app) return null;
  return (
    <SettingsSection title={BETTER_T3_NAME}>
      {status.auto !== undefined && (
        <SettingsRow
          title={gt`Automatic updates`}
          description={gt`Installs new versions of Better T3 while you're away.`}
          control={
            <Switch
              aria-label={gt`Automatic updates`}
              disabled={busy}
              checked={status.auto}
              onCheckedChange={(on) => void run(on ? "on" : "off")}
            />
          }
        />
      )}
      <SettingsRow
        title={gt`Standard interface`}
        description={
          <T>
            <KbdShortcut>⇧⌘F</KbdShortcut> switches to the standard interface and back.
          </T>
        }
        control={
          <Button
            size="sm"
            variant="outline"
            disabled={busy}
            onClick={() => void run("standard")}
          >{gt`Switch`}</Button>
        }
      />
    </SettingsSection>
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
          mark={<img src={t3CodeIconUrl} alt="" className="size-full rounded-xl" />}
          name={
            <>
              <CardWordmark />
              {/* oxlint-disable-next-line t3code/no-untranslated-copy -- product wordmark */}
              {"Code"}
            </>
          }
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
        <BetterT3Card />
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
