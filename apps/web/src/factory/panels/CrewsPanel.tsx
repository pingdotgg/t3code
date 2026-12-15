import { msg, T, useGT, useMessages, Var } from "gt-react";
import { type ReactNode, useState } from "react";

import { cn } from "../../lib/utils";
import { formatDateTimeTimestamp, formatRelativeTimeLabel } from "../../timestampFormat";
import { useCheckNowAction } from "../actions";
import { Section } from "../almanac/Section";
import { isNotRead } from "../emptyStatus";
import type { FactoryStatus } from "../types";
import { EmptyNote } from "./EmptyNote";
import type { PanelProps } from "./types";

const STALE_AFTER_MS = 30 * 60_000;
const TIMESTAMP_FORMAT = "locale" as const;

const ACTION =
  "arch-label -mx-2 inline-flex min-h-11 shrink-0 cursor-pointer touch-manipulation items-center self-start px-2 text-sm underline decoration-arch-gold decoration-2 underline-offset-4 hover:text-arch-gold focus-visible:outline-2 focus-visible:outline-arch-gold disabled:cursor-not-allowed disabled:text-arch-forest/65 disabled:no-underline";

const CREW_ROSTER = [
  { id: "claude", aliases: ["claude"], label: msg("Claude Max") },
  { id: "grok", aliases: ["grok"], label: msg("Grok Build") },
  { id: "opencode", aliases: ["opencode"], label: msg("OpenCode Go Plus") },
  {
    id: "free-lane",
    aliases: ["free", "freelane", "opencodefree"],
    label: msg("The free lane"),
  },
  { id: "codex", aliases: ["codex"], label: msg("Codex") },
  { id: "copilot", aliases: ["copilot"], label: msg("Copilot") },
  {
    id: "antigravity",
    aliases: ["antigravity", "antigravityclaude", "antigravityclaudepool"],
    label: msg("Antigravity Claude pool"),
  },
] as const;

const OFF_TEAM = [
  { id: "cursor", name: msg("Cursor"), reason: msg("Never launched") },
  { id: "devin", name: msg("Devin"), reason: msg("Cancelled") },
  {
    id: "gemini-antigravity",
    name: msg("Gemini through Antigravity"),
    reason: msg("Cancelled"),
  },
] as const;

const STATE_LABELS = {
  live: msg("Live"),
  capped: msg("Capped"),
  "needs-sign-in": msg("Needs sign-in"),
  "needs-top-up": msg("Needs top-up"),
  "not-installed": msg("Not installed"),
  "off-team": msg("Off the team"),
  error: msg("Probe failed"),
};

const PROBE_PROBLEMS = {
  "not-installed": msg("Capacity probe is not installed on this Mac"),
  "not-configured": msg("Capacity probe is not configured"),
  "bad-config": msg("Capacity probe configuration has a mistake"),
  "needs-sign-in": msg("Needs a sign-in"),
  timeout: msg("No answer in time"),
  "too-large": msg("Answer too large to read"),
  "bad-output": msg("Answer could not be understood"),
  failed: msg("Could not be read"),
};

type Crew = FactoryStatus["crews"][number];

const iso = (at: number) => new Date(at).toISOString();
const normalizedId = (id: string) => id.toLowerCase().replace(/[^a-z0-9]/g, "");

function DataLine({ label, value }: { readonly label: ReactNode; readonly value?: ReactNode }) {
  return (
    <p className="mt-1.5 text-sm leading-6 wrap-break-word">
      <span className="arch-label mr-2 text-sm text-arch-forest/70">{label}:</span>{" "}
      {value ?? <T>Not collected yet</T>}
    </p>
  );
}

function CrewRow({
  name,
  crew,
  now,
}: {
  readonly name: string;
  readonly crew?: Crew | undefined;
  readonly now: number;
}) {
  const m = useMessages();
  if (crew === undefined) {
    return (
      <li className="border-b border-arch-forest/25 py-4">
        <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
          <h3
            translate="no"
            className="font-arch-display text-2xl font-semibold text-balance wrap-break-word"
          >
            {name}
          </h3>
          <p className="arch-label text-sm text-arch-forest/70">
            <T>Not collected yet</T>
          </p>
        </div>
      </li>
    );
  }
  const checkedAt = crew.checkedAt > 0 ? crew.checkedAt : null;
  const resetsAt = crew.resetsAt !== null && crew.resetsAt > 0 ? crew.resetsAt : null;
  const detail = crew.detail || undefined;
  const usage = crew.usage || undefined;
  const limits = crew.limits || undefined;
  const missing: Array<string> = [];
  if (detail === undefined) missing.push(m(msg("Probe note")));
  if (usage === undefined) missing.push(m(msg("Usage")));
  if (limits === undefined) missing.push(m(msg("Limits")));
  if (checkedAt === null) missing.push(m(msg("Checked")));
  if (crew.state === "capped" && resetsAt === null && detail === undefined) {
    missing.push(m(msg("Reset time")));
  }
  return (
    <li
      className={cn(
        "border-b border-arch-forest/25 py-4",
        crew.state === "error" && "border-l-2 border-error pl-3 text-error",
      )}
      data-state={crew.state}
    >
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <h3
          translate="no"
          className="font-arch-display text-2xl font-semibold text-balance wrap-break-word"
        >
          {name}
        </h3>
        <p
          className={cn(
            "arch-label text-sm",
            crew.state === "error" ? "text-error" : "text-arch-gold",
          )}
        >
          {m(STATE_LABELS[crew.state])}
        </p>
      </div>
      {detail === undefined ? null : <DataLine label={<T>Probe note</T>} value={detail} />}
      {crew.state === "capped" && resetsAt !== null ? (
        <p className="mt-1.5 text-sm leading-6">
          <T>
            Resets <Var>{formatDateTimeTimestamp(iso(resetsAt), TIMESTAMP_FORMAT)}</Var>
          </T>
        </p>
      ) : null}
      {usage === undefined ? null : <DataLine label={<T>Usage</T>} value={usage} />}
      {limits === undefined ? null : <DataLine label={<T>Limits</T>} value={limits} />}
      {checkedAt === null ? null : (
        <DataLine
          label={<T>Checked</T>}
          value={
            <time dateTime={iso(checkedAt)}>{formatRelativeTimeLabel(iso(checkedAt), now, m)}</time>
          }
        />
      )}
      {missing.length === 0 ? null : <DataLine label={missing.join(", ")} />}
    </li>
  );
}

export function CrewsPanel({ status, now }: PanelProps) {
  const m = useMessages();
  const gt = useGT();
  const checkNow = useCheckNowAction();
  const [checkFailed, setCheckFailed] = useState(false);
  const source = status.sources.crews;
  const checkedAt = source.at > 0 ? source.at : null;
  const stale = checkedAt !== null && now - checkedAt > STALE_AFTER_MS;
  const collected = status.crews.filter((crew) => crew.state !== "off-team");
  const canonical = CREW_ROSTER.map((entry) => ({
    ...entry,
    crew: collected.find((crew) => entry.aliases.some((alias) => alias === normalizedId(crew.id))),
  }));
  const extras = collected.filter(
    (crew) =>
      !CREW_ROSTER.some((entry) => entry.aliases.some((alias) => alias === normalizedId(crew.id))),
  );
  const actionNote = !checkNow.available
    ? gt`Check now is not available yet.`
    : checkNow.pending
      ? gt`Checking crew conditions.`
      : checkFailed
        ? gt`The probe could not be started. Try again later.`
        : null;

  const runCheck = async () => {
    setCheckFailed(false);
    const result = await checkNow.run({});
    setCheckFailed(!result.ok);
  };

  if (isNotRead(status)) {
    return (
      <Section id="crews" label={<T>Crews</T>}>
        <EmptyNote>
          <T>
            No crew readings yet. Each crew's capacity and reset date appear here after the first
            probe.
          </T>
        </EmptyNote>
      </Section>
    );
  }

  return (
    <Section id="crews" label={<T>Crews</T>}>
      <div className="mt-4 border-b border-arch-forest/40 pb-4">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
          <h3 className="font-arch-display text-3xl font-semibold text-balance">
            <T>Day's conditions</T>
          </h3>
          <button
            type="button"
            className={ACTION}
            disabled={!checkNow.available || checkNow.pending}
            aria-busy={checkNow.pending}
            aria-describedby={actionNote === null ? undefined : "crew-check-note"}
            onClick={() => void runCheck()}
          >
            {checkNow.pending ? <T>Checking…</T> : <T>Check now</T>}
          </button>
        </div>
        <div className="mt-2 flex flex-wrap items-baseline gap-x-3 gap-y-1 text-sm">
          <span className="arch-label text-sm text-arch-forest/70">
            <T>Last checked</T>
          </span>{" "}
          {checkedAt === null ? (
            <T>Not collected yet</T>
          ) : (
            <>
              <span>{formatRelativeTimeLabel(iso(checkedAt), now, m)}</span>
              <time className="text-sm text-arch-forest/70" dateTime={iso(checkedAt)}>
                {formatDateTimeTimestamp(iso(checkedAt), TIMESTAMP_FORMAT)}
              </time>
            </>
          )}
        </div>
        {actionNote === null ? null : (
          <p id="crew-check-note" role="status" className="mt-2 text-sm text-arch-forest/70">
            {actionNote}
          </p>
        )}
      </div>

      {!source.ok ? (
        <div role="alert" className="mt-4 border-l-2 border-error pl-3 text-sm">
          <p className="font-medium text-error">
            <T>Capacity probe failed</T>
          </p>
          <p className="mt-1">{m(PROBE_PROBLEMS[source.errorCategory ?? "failed"])}</p>
          <p className="mt-1 text-arch-forest/75">
            {collected.length > 0 ? (
              <T>Showing the last collected crew answers.</T>
            ) : (
              <T>No new crew answers were collected.</T>
            )}{" "}
            <T>The next scheduled probe will try again.</T>
          </p>
        </div>
      ) : null}
      {stale ? (
        <div role="status" className="mt-4 border-l-2 border-error pl-3 text-sm">
          <p className="font-medium text-error">
            <T>Crew reading is stale</T>
          </p>
          <p className="mt-1 text-arch-forest/75">
            <T>The capacity probe usually runs every 15 minutes.</T>
          </p>
        </div>
      ) : null}
      {collected.length === 0 ? (
        <p className="mt-4 text-sm font-medium">
          <T>No crew readings yet</T>
        </p>
      ) : null}

      <ol aria-label={gt`Crew conditions`} className="mt-2">
        {canonical.map((entry) => (
          <CrewRow key={entry.id} name={m(entry.label)} crew={entry.crew} now={now} />
        ))}
        {extras.map((crew) => (
          <CrewRow key={crew.id} name={crew.name} crew={crew} now={now} />
        ))}
      </ol>

      <div className="mt-8">
        <h3 className="font-arch-display text-2xl font-semibold">
          <T>Off the team</T>
        </h3>
        <ol aria-label={gt`Off the team`} className="mt-2">
          {OFF_TEAM.map((entry) => (
            <li
              key={entry.id}
              data-state="off-team"
              className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 border-b border-arch-forest/20 py-3 text-arch-forest/65"
            >
              <p translate="no" className="font-medium">
                {m(entry.name)}
              </p>
              <p className="text-sm">{m(entry.reason)}</p>
            </li>
          ))}
        </ol>
      </div>
    </Section>
  );
}
