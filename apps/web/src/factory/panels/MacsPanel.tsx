import { msg, T, useMessages, Var } from "gt-react";
import type { ReactNode } from "react";

import { useClientSettings } from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import { formatDateTimeTimestamp, formatRelativeTimeLabel } from "../../timestampFormat";
import { Section } from "../almanac/Section";
import { isNotRead } from "../emptyStatus";
import type { SourceHealth } from "../types";
import { ageOf, differences, isStale, type MacRecord, type ParityField } from "./macs/parity";
import { EmptyNote } from "./EmptyNote";
import type { PanelProps } from "./types";

const iso = (at: number) => new Date(at).toISOString();

const PROBLEMS: Record<NonNullable<SourceHealth["errorCategory"]>, string> = {
  "not-installed": msg("GitHub tools are not installed on this Mac"),
  "not-configured": msg("No other Macs are listed on this Mac"),
  "bad-config": msg("GitHub settings have a mistake"),
  "needs-sign-in": msg("GitHub needs a sign-in on this Mac"),
  timeout: msg("GitHub did not answer in time"),
  "too-large": msg("GitHub's answer was too large to read"),
  "bad-output": msg("GitHub's answer could not be understood"),
  failed: msg("GitHub could not be read"),
};

/** Shown for any fact a Mac has not given. Never a guess. */
function NotCollected() {
  return (
    <span className="text-arch-forest/75">
      <T>Not collected yet</T>
    </span>
  );
}

/** A flag: its word first, then a ruled left bar. Red is for a failure, gold for age. */
function Flag({
  tone,
  role,
  children,
}: {
  readonly tone: "failed" | "stale";
  readonly role: "alert" | "status";
  readonly children: ReactNode;
}) {
  return (
    <p
      role={role}
      className={cn(
        "mt-2 border-l-2 pl-2 text-sm font-medium text-pretty",
        tone === "failed" ? "border-arch-alert text-arch-alert" : "border-arch-gold text-arch-gold",
      )}
    >
      {children}
    </p>
  );
}

function Differs({ labels }: { readonly labels: ReadonlyArray<string> }) {
  if (labels.length === 0) return null;
  return (
    <span className="mt-1 block border-l-4 border-double border-arch-gold pl-2 text-sm font-medium">
      <T>
        Differs from <Var>{labels.join(", ")}</Var>
      </T>
    </span>
  );
}

function Fact({
  term,
  differs = [],
  children,
}: {
  readonly term: ReactNode;
  readonly differs?: ReadonlyArray<string> | undefined;
  readonly children: ReactNode;
}) {
  return (
    <div className="grid grid-cols-[minmax(0,8rem)_minmax(0,1fr)] gap-x-4 border-b border-arch-forest/25 py-2">
      <dt className="arch-label text-sm">{term}</dt>
      <dd className="min-w-0 text-base tabular-nums wrap-break-word">
        {children}
        <Differs labels={differs} />
      </dd>
    </div>
  );
}

/** The four parity facts. Facts a Mac did not report collapse into one line. */
function Parity({
  mac,
  flags,
}: {
  readonly mac: MacRecord;
  readonly flags?: ReadonlyMap<ParityField, ReadonlyArray<string>>;
}) {
  const flag = (field: ParityField) => flags?.get(field);
  const kit = mac.kitCommit !== null;
  const install = mac.installDone !== null;
  const crews = mac.crewsSignedIn !== null;
  const orca = mac.orcaVersion !== null;
  const missing = [kit, install, crews, orca].filter((known) => !known).length;
  return (
    <>
      {missing >= 2 ? (
        <p className="mt-2 text-base">
          <NotCollected />
        </p>
      ) : null}
      <dl className="mt-2">
        {kit || missing < 2 ? (
          <Fact term={<T>Kit commit</T>} differs={flag("kitCommit")}>
            {kit ? <span>{mac.kitCommit}</span> : <NotCollected />}
          </Fact>
        ) : null}
        {install || missing < 2 ? (
          <Fact term={<T>Install</T>} differs={flag("installDone")}>
            {!install ? <NotCollected /> : mac.installDone ? <T>Done</T> : <T>Not done</T>}
          </Fact>
        ) : null}
        {crews || missing < 2 ? (
          <Fact term={<T>Crews signed in</T>} differs={flag("crewsSignedIn")}>
            {mac.crewsSignedIn === null ? (
              <NotCollected />
            ) : mac.crewsSignedIn.length === 0 ? (
              <T>None</T>
            ) : (
              <span>{mac.crewsSignedIn.join(", ")}</span>
            )}
          </Fact>
        ) : null}
        {orca || missing < 2 ? (
          <Fact term={<T>Orca version</T>} differs={flag("orcaVersion")}>
            {orca ? <span>{mac.orcaVersion}</span> : <NotCollected />}
          </Fact>
        ) : null}
      </dl>
    </>
  );
}

function Heading({ label }: { readonly label: string }) {
  return <h3 className="font-arch-display text-2xl font-semibold wrap-break-word">{label}</h3>;
}

function LiveEntry({ status }: Pick<PanelProps, "status">) {
  const own = status.macs?.find((mac) => mac.label === status.mac.label);
  return (
    <article className="min-w-0 py-3">
      <Heading label={status.mac.label} />
      <p className="mt-1 text-sm">
        <T>Live: this Mac, read now</T>
      </p>
      {own === undefined ? (
        <p className="mt-2 text-base">
          <NotCollected />
        </p>
      ) : (
        <Parity mac={{ ...own, ageMs: null }} />
      )}
    </article>
  );
}

function MacEntry({
  mac,
  flags,
  now,
  source,
}: {
  readonly mac: MacRecord;
  readonly flags: ReadonlyMap<ParityField, ReadonlyArray<string>>;
  readonly now: number;
  readonly source: PanelProps["status"]["otherMacsSource"];
}) {
  const m = useMessages();
  const { timestampFormat } = useClientSettings();
  const age = ageOf(mac, source, now);
  const stale = isStale(age);
  const publishedAt = age === null ? null : now - age;
  return (
    <article className="min-w-0 py-3">
      <Heading label={mac.label} />
      {publishedAt === null ? null : (
        <p className="mt-1 text-sm tabular-nums">
          <T>
            Snapshot{" "}
            <time dateTime={iso(publishedAt)}>
              <Var>{formatRelativeTimeLabel(iso(publishedAt), now, m)}</Var>
            </time>
          </T>
          <span className="block text-arch-forest/75">
            {formatDateTimeTimestamp(iso(publishedAt), timestampFormat)}
          </span>
        </p>
      )}
      {stale ? (
        <Flag tone="stale" role="status">
          {publishedAt === null ? (
            <T>
              Stale: this Mac has not said when it last published. What follows is its last word.
            </T>
          ) : (
            <T>
              Stale: last published <Var>{formatRelativeTimeLabel(iso(publishedAt), now, m)}</Var>.
              This Mac may be asleep or its factory may be stopped. What follows is its last word.
            </T>
          )}
        </Flag>
      ) : null}
      <Parity mac={mac} flags={flags} />
    </article>
  );
}

export function MacsPanel({ status, now }: PanelProps) {
  const m = useMessages();
  const { otherMacs, otherMacsSource: source } = status;
  const own = status.macs?.find((mac) => mac.label === status.mac.label);
  const flags = differences(
    own === undefined ? undefined : { ...own, ageMs: null },
    otherMacs ?? [],
  );
  const hidden = (status.otherMacsOmitted ?? 0) + (status.otherMacsUnlisted ?? 0);
  if (isNotRead(status)) {
    return (
      <Section id="macs" label={<T>Macs</T>}>
        <EmptyNote>
          <T>
            No Macs yet. This Mac appears here once its status is read, and each other Mac after it
            publishes a snapshot.
          </T>
        </EmptyNote>
      </Section>
    );
  }
  return (
    <Section id="macs" label={<T>Macs</T>}>
      <p className="mt-2 text-sm text-pretty text-arch-forest/75">
        <T>
          This Mac, then the others as each last published. Read only. This page refreshes every
          five minutes.
        </T>
      </p>
      {source !== undefined && !source.ok ? (
        <Flag tone="failed" role="alert">
          <T>Failed:</T>
          <span> {m(PROBLEMS[source.errorCategory ?? "failed"])}.</span>
          {otherMacs !== undefined && otherMacs.length > 0 ? (
            <span>
              {" "}
              <T>Showing the last snapshots.</T>
            </span>
          ) : null}
        </Flag>
      ) : null}
      <div className="divide-y divide-arch-forest/25">
        <LiveEntry status={status} />
        {otherMacs === undefined || otherMacs.length === 0 ? (
          <p className="py-3 text-base text-pretty">
            {otherMacs === undefined || source?.ok === false ? (
              <>
                <T>Other Macs:</T> <NotCollected />
              </>
            ) : (
              <T>No other Mac has published a snapshot yet.</T>
            )}
          </p>
        ) : (
          otherMacs.map((mac) => (
            <MacEntry
              key={mac.label}
              mac={mac}
              flags={flags.get(mac.label) ?? new Map()}
              now={now}
              source={source}
            />
          ))
        )}
      </div>
      {hidden > 0 ? (
        <p className="mt-2 text-sm text-pretty text-arch-forest/75">
          <T>
            <Var>{hidden}</Var> more were left out: not on this Mac&apos;s list, or too large for
            the page.
          </T>
        </p>
      ) : null}
    </Section>
  );
}
