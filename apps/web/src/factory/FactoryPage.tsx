import { Link } from "@tanstack/react-router";
import { msg, T, useGT, useMessages, Var } from "gt-react";
import { type ReactNode, useEffect } from "react";

import { WorkspacePageHeader } from "../components/WorkspacePageHeader";
import { SidebarInset } from "../components/ui/sidebar";
import { isElectron } from "../env";
import { useNowMinute } from "../hooks/useNowMinute";
import { useClientSettings } from "../hooks/useSettings";
import { cn } from "../lib/utils";
import { formatDateTimeTimestamp, formatRelativeTimeLabel } from "../timestampFormat";
import { type FactoryReading, useFactoryReading } from "./state";
import type { FactoryStatus, SourceHealth } from "./types";

const FACTORY_NAME = "Infinite Arch Factory";
// Five missed writes: the workflow writes every two minutes.
const STALE_AFTER_MS = 10 * 60_000;

const SOURCES = [
  { id: "agents", label: msg("Chats and agents") },
  { id: "workers", label: msg("Jobs") },
  { id: "runs", label: msg("Runs") },
  { id: "crews", label: msg("Crews") },
  { id: "pullRequests", label: msg("Pull requests") },
] as const;

const PROBLEMS: Record<NonNullable<SourceHealth["errorCategory"]>, string> = {
  "not-installed": msg("Not installed on this Mac"),
  "not-configured": msg("No project list on this Mac"),
  "bad-config": msg("The project list has a mistake"),
  "needs-sign-in": msg("Needs a sign-in"),
  timeout: msg("No answer in time"),
  "too-large": msg("Answer too large to read"),
  "bad-output": msg("Answer could not be understood"),
  failed: msg("Could not be read"),
};

const ACTION =
  "-mx-2 inline-flex min-h-11 cursor-pointer items-center px-2 underline decoration-arch-gold decoration-2 underline-offset-4 hover:text-arch-gold focus-visible:outline-2 focus-visible:outline-arch-gold";

const iso = (at: number) => new Date(at).toISOString();

/**
 * Titles the window while the page is open. The app writes the title for the open thread, also
 * after this page opens, so each of those is kept for the way out and covered again.
 */
function useFactoryTitle() {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- document.title is outside React, and the app writes it too
  useEffect(() => {
    let appTitle = document.title;
    const cover = () => {
      if (document.title === FACTORY_NAME) return;
      appTitle = document.title;
      document.title = FACTORY_NAME;
    };
    cover();
    const observer = new MutationObserver(cover);
    const element = document.querySelector("title");
    if (element !== null) observer.observe(element, { childList: true });
    return () => {
      observer.disconnect();
      document.title = appTitle;
    };
  }, []);
}

export function FactoryPage() {
  useFactoryTitle();
  const { reading, refresh } = useFactoryReading();
  const m = useMessages();
  const now = Date.parse(`${useNowMinute()}:00Z`);
  const { timestampFormat } = useClientSettings();
  const status = reading.state === "ready" ? reading.status : null;
  return (
    <SidebarInset className="h-dvh min-h-0 overflow-hidden overscroll-y-none">
      <div
        data-factory-page=""
        className="flex min-h-0 flex-1 flex-col bg-arch-cream font-arch-body text-arch-forest tabular-nums scheme-light"
      >
        <WorkspacePageHeader electron={isElectron} />
        <div className="min-h-0 flex-1 scrollbar-gutter-both overflow-y-auto">
          <div className="mx-auto w-full max-w-5xl px-5 pb-16 sm:px-10">
            <h1 className="font-arch-display text-5xl font-semibold text-balance sm:text-6xl">
              {FACTORY_NAME}
            </h1>
            <div className="mt-5 grid gap-8 border-t-4 border-double border-arch-forest pt-5 md:grid-cols-[12rem_minmax(0,1fr)] md:gap-12">
              {status === null ? null : (
                <div className="flex flex-col items-start gap-1 text-sm">
                  <p className="font-medium wrap-break-word">{status.mac.label}</p>
                  <p>
                    <T>
                      Written <Var>{formatRelativeTimeLabel(iso(status.capturedAt), now, m)}</Var>
                    </T>
                  </p>
                  <p className="text-arch-forest/75">
                    <time dateTime={iso(status.capturedAt)}>
                      {formatDateTimeTimestamp(iso(status.capturedAt), timestampFormat)}
                    </time>
                  </p>
                  <ReadAgain refresh={refresh} />
                </div>
              )}
              <div
                className={cn(
                  "flex min-w-0 flex-col",
                  status === null ? "md:col-span-full" : "md:col-start-2",
                )}
              >
                {/* Always here, so a screen reader hears each notice that arrives in it. */}
                <div role="status">
                  <FactoryNotice reading={reading} now={now} />
                </div>
                {status === null ? (
                  <div className="text-base">
                    <ReadAgain refresh={refresh} />
                  </div>
                ) : (
                  <SourceLedger status={status} now={now} />
                )}
              </div>
            </div>
          </div>
        </div>
      </div>
    </SidebarInset>
  );
}

function ReadAgain({ refresh }: { readonly refresh: () => void }) {
  return (
    <button type="button" onClick={refresh} className={ACTION}>
      <T>Read again</T>
    </button>
  );
}

function FactoryNotice({
  reading,
  now,
}: {
  readonly reading: FactoryReading;
  readonly now: number;
}) {
  const gt = useGT();
  const m = useMessages();
  switch (reading.state) {
    case "waiting":
      return (
        <Notice title={gt`Reading the factory`}>
          <T>Waiting for this Mac to answer.</T>
        </Notice>
      );
    case "no-access":
      return (
        <Notice title={gt`No access to this Mac's files`}>
          <T>
            This device can connect, but it may not read files on the Mac. Pair it again with file
            access to see the factory.
          </T>
        </Notice>
      );
    case "empty":
      return (
        <Notice title={gt`Nothing written yet`} action="labs">
          <T>
            The factory-status workflow writes a reading every two minutes. Install it on this Mac,
            then turn on Workflows in Labs.
          </T>
        </Notice>
      );
    case "failed":
      return (
        <Notice title={gt`The reading could not be opened`}>
          <T>
            Check that this Mac is awake and connected. This page tries again every minute while it
            is in view.
          </T>
        </Notice>
      );
    case "unreadable":
      return (
        <Notice title={gt`This reading does not fit the app`} action="workflows">
          <T>
            The workflow and the app may come from different versions. Update both. The first
            mismatch is at <Var>{reading.paths[0]}</Var>.
          </T>
        </Notice>
      );
    case "ready": {
      const { capturedAt, synthetic } = reading.status;
      if (synthetic === true) {
        return (
          <Notice title={gt`Sample data`}>
            <T>This reading is made up for testing. Nothing in it is real.</T>
          </Notice>
        );
      }
      if (now - capturedAt > STALE_AFTER_MS) {
        return (
          <Notice title={gt`This reading is out of date`} action="workflows">
            <T>
              It was written <Var>{formatRelativeTimeLabel(iso(capturedAt), now, m)}</Var>, and a
              new one is due every two minutes. The factory-status workflow has likely stopped.
            </T>
          </Notice>
        );
      }
      return reading.refreshFailed ? (
        <Notice title={gt`Showing the last reading`}>
          <T>This Mac did not answer just now. This page tries again every minute.</T>
        </Notice>
      ) : null;
    }
  }
}

function Notice({
  title,
  action,
  children,
}: {
  readonly title: string;
  readonly action?: "labs" | "workflows";
  readonly children: ReactNode;
}) {
  return (
    <section className="max-w-prose">
      <h2 className="font-arch-display text-3xl font-semibold text-balance">{title}</h2>
      <p className="mt-2 text-base text-pretty wrap-break-word">{children}</p>
      {action === "labs" ? (
        <Link to="/settings/labs" className={ACTION}>
          <T>Open Labs</T>
        </Link>
      ) : null}
      {action === "workflows" ? (
        <Link to="/workflows" className={ACTION}>
          <T>Open Workflows</T>
        </Link>
      ) : null}
    </section>
  );
}

const rowsIn = (status: FactoryStatus, id: (typeof SOURCES)[number]["id"]) => {
  if (id === "crews") return { kept: status.crews.length, omitted: 0 };
  return {
    kept:
      id === "pullRequests"
        ? status.projects.reduce((sum, project) => sum + project.pullRequests.length, 0)
        : status[id].length,
    omitted: status.omitted[id],
  };
};

function SourceLedger({ status, now }: { readonly status: FactoryStatus; readonly now: number }) {
  const m = useMessages();
  return (
    <section className="[[role=status]:not(:empty)+&]:mt-10">
      <h2 className="font-arch-display text-3xl font-semibold">
        <T>Where this comes from</T>
      </h2>
      <table className="mt-3 w-full text-left text-sm">
        <thead className="arch-label text-base text-arch-gold">
          <tr className="border-b border-arch-forest">
            <th scope="col" className="py-1 pr-4 font-medium">
              <T context="where a list of data comes from">Source</T>
            </th>
            <th scope="col" className="py-1 pr-4 text-right font-medium">
              <T context="how many rows a list holds">Entries</T>
            </th>
            <th scope="col" className="py-1 font-medium">
              <T context="when a source was last read, and whether it worked">Last read</T>
            </th>
          </tr>
        </thead>
        <tbody>
          {SOURCES.map(({ id, label }) => {
            const { ok, at, errorCategory } = status.sources[id];
            const { kept, omitted } = rowsIn(status, id);
            return (
              <tr key={id} className="border-b border-arch-forest/25 align-baseline">
                <th scope="row" className="py-3 pr-4 font-medium">
                  {m(label)}
                </th>
                <td className="py-3 pr-4 text-right">
                  {ok || kept > 0 ? (
                    kept + omitted
                  ) : (
                    <span className="text-arch-forest/75">
                      <T context="a count that is not known">Unknown</T>
                    </span>
                  )}
                </td>
                <td className="py-3">
                  {formatRelativeTimeLabel(iso(at), now, m)}
                  {ok ? null : (
                    <span className="block font-medium text-arch-gold">
                      {m(PROBLEMS[errorCategory ?? "failed"])}
                    </span>
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </section>
  );
}
