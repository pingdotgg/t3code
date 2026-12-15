import { msg, T, useMessages, Var } from "gt-react";
import { useEffect } from "react";

import { WorkspacePageHeader } from "../components/WorkspacePageHeader";
import { SidebarInset } from "../components/ui/sidebar";
import { isElectron } from "../env";
import { useNowMinute } from "../hooks/useNowMinute";
import { formatRelativeTimeLabel } from "../timestampFormat";
import { AlmanacHero } from "./almanac/AlmanacHero";
import { PanelGrid } from "./almanac/PanelGrid";
import { emptyStatus } from "./emptyStatus";
import { isFactoryReadingStale, type FactoryReading, useFactoryReading } from "./state";
import type { FactoryStatus, SourceHealth } from "./types";

const FACTORY_NAME = "Infinite Arch Factory";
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
  const now = Date.parse(`${useNowMinute()}:00Z`);
  return <FactoryView reading={reading} refresh={refresh} now={now} />;
}

/** The page for one reading. Every panel shows whatever the reading is, so none is ever hidden. */
export function FactoryView({
  reading,
  refresh,
  now,
}: {
  readonly reading: FactoryReading;
  readonly refresh: () => void;
  readonly now: number;
}) {
  const status = reading.state === "ready" ? reading.status : emptyStatus;
  return (
    <SidebarInset className="h-dvh min-h-0 overflow-hidden overscroll-y-none">
      <div
        data-factory-page=""
        className="flex min-h-0 flex-1 flex-col bg-arch-cream font-arch-body text-arch-forest tabular-nums scheme-light"
      >
        <WorkspacePageHeader electron={isElectron} />
        <div className="min-h-0 flex-1 scrollbar-gutter-both overflow-y-auto">
          <div className="mx-auto w-full max-w-5xl px-5 pb-16 sm:px-10">
            <h1 className="arch-label text-sm font-medium text-arch-forest/75">{FACTORY_NAME}</h1>
            <p className="mt-1 text-sm text-arch-forest/75 italic">
              <T>Every arch opens onto another path.</T>
            </p>
            <div className="mt-5">
              <AlmanacHero status={status} now={now} />
            </div>
            <StatusLine reading={reading} refresh={refresh} now={now} />
            <PanelGrid status={status} now={now} />
            {reading.state === "ready" ? (
              <div className="mt-12">
                <SourceLedger status={reading.status} now={now} />
              </div>
            ) : null}
          </div>
        </div>
      </div>
    </SidebarInset>
  );
}

/** One slim line under the hero. It says how the reading stands and never hides a panel. */
function StatusLine({
  reading,
  refresh,
  now,
}: {
  readonly reading: FactoryReading;
  readonly refresh: () => void;
  readonly now: number;
}) {
  const lead = reading.state === "ready" ? reading.status.mac.label : null;
  const failed = reading.state === "failed" || reading.state === "unreadable";
  return (
    <div
      role="status"
      className="mt-3 flex flex-wrap items-baseline gap-x-3 gap-y-1 text-sm"
      data-factory-status-line={reading.state}
    >
      {lead === null ? null : <p className="font-medium wrap-break-word">{lead}</p>}
      <p className={failed ? "font-medium text-arch-alarm" : "text-arch-forest/75"}>
        <StatusText reading={reading} now={now} />
      </p>
      {reading.state === "ready" && reading.status.synthetic === true ? (
        <p className="text-arch-forest/75">
          <T>Sample data, made up for testing.</T>
        </p>
      ) : null}
      {reading.state === "ready" && isFactoryReadingStale(reading.status.capturedAt, now) ? (
        <p className="font-medium text-arch-alarm">
          <T>Out of date, a new one is due every two minutes.</T>
        </p>
      ) : null}
      {reading.state === "ready" && reading.refreshFailed ? (
        <p className="font-medium text-arch-alarm">
          <T>This Mac did not answer just now.</T>
        </p>
      ) : null}
      {reading.state === "waiting" ? null : (
        <button type="button" onClick={refresh} className={ACTION}>
          {failed ? <T>Retry</T> : <T>Read again</T>}
        </button>
      )}
    </div>
  );
}

function StatusText({ reading, now }: { readonly reading: FactoryReading; readonly now: number }) {
  const m = useMessages();
  switch (reading.state) {
    case "waiting":
    case "empty":
      return <T>Status not read yet</T>;
    case "failed":
      return <T>Status could not be read</T>;
    case "unreadable":
      return (
        <T>
          Status could not be read. It does not fit this version of the app, first mismatch at{" "}
          <Var>{reading.paths[0]}</Var>.
        </T>
      );
    case "ready":
      return (
        <T>
          Status last read{" "}
          <Var>{formatRelativeTimeLabel(iso(reading.status.capturedAt), now, m)}</Var>
        </T>
      );
  }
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
    <section>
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
