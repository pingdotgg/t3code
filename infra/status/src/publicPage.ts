import * as DateTime from "effect/DateTime";

import { clock, css, day, html, mark, moment, page, type Html } from "./html.ts";
import type { Incident } from "./Incidents.ts";
import { HISTORY_DAYS, type Day, type ServiceUptime } from "./Uptime.ts";

const STYLE = css`
  main {
    max-width: 780px;
  }
  .banner {
    display: flex;
    gap: 12px;
    align-items: flex-start;
    padding: 17px 20px;
    border-radius: 12px;
    background: #1c1c1c;
    font-size: clamp(20px, 5vw, 24px);
    line-height: 1.25;
    font-weight: 700;
    letter-spacing: -0.015em;
    overflow-wrap: anywhere;
  }
  .banner .mark {
    color: inherit;
  }
  .banner.working {
    background: #0b6b1a;
    --cut: #0b6b1a;
  }
  .banner.problems {
    background: #fbb315;
    color: #0b0b0b;
    --cut: #fbb315;
  }
  .banner.down {
    background: #a92526;
    --cut: #a92526;
  }
  .summary {
    margin-top: 24px;
  }
  .card {
    margin-top: 12px;
    padding: 18px 20px 8px;
    border: 1px solid #333;
    border-radius: 12px;
  }
  .card h2 {
    font-size: 18px;
    line-height: 1.35;
  }
  .card p {
    margin-top: 6px;
    color: #d4d4d4;
  }
  .card .quiet {
    margin: 0;
    color: #a3a3a3;
  }
  .card h2 ~ .quiet {
    margin-top: 10px;
  }
  .services {
    margin-top: 24px;
    border: 1px solid #262626;
    border-radius: 12px;
  }
  .service {
    padding: 16px 20px 14px;
  }
  .service + .service {
    border-top: 1px solid #262626;
  }
  .service h2 {
    display: flex;
    justify-content: space-between;
    gap: 12px;
    font-size: 16px;
    font-weight: 600;
  }
  .service h2 span {
    display: inline-flex;
    gap: 8px;
    font-weight: 500;
    color: #d4d4d4;
  }
  .service .mark {
    margin-top: 0.28em;
  }
  .bars {
    display: flex;
    gap: 2px;
    height: 34px;
    margin-top: 10px;
  }
  .bars i {
    flex: 1;
    min-width: 0;
    border-radius: 2px;
    background: #0aac23;
  }
  .bars .unknown {
    background: #2c2c2c;
  }
  .bars .problems {
    background: #fbb315;
  }
  .bars .down {
    background: #dc3c3d;
  }
  .bars i:hover {
    filter: brightness(1.35);
  }
  .range {
    display: flex;
    align-items: center;
    gap: 10px;
    margin-top: 8px;
    font-size: 13px;
    color: #a3a3a3;
  }
  .source {
    margin-top: 10px;
    font-size: 13px;
    color: #a3a3a3;
  }
  .range hr {
    flex: 1;
    height: 1px;
    border: 0;
    background: #262626;
  }
  .narrow {
    display: none;
  }
  .past {
    margin-top: 48px;
  }
  .past > h2 {
    font-size: 20px;
    letter-spacing: -0.01em;
  }
  .past details {
    border-top: 1px solid #262626;
    padding: 14px 0;
  }
  .past details:first-of-type {
    margin-top: 14px;
  }
  summary {
    cursor: pointer;
    font-weight: 600;
    overflow-wrap: anywhere;
  }
  summary span {
    display: block;
    margin-left: 1.05em;
    font-size: 14px;
    font-weight: 400;
    color: #a3a3a3;
  }
  @media (max-width: 560px) {
    .bars i:nth-child(-n + ${HISTORY_DAYS / 2}) {
      display: none;
    }
    .wide {
      display: none;
    }
    .narrow {
      display: inline;
    }
  }
`;

const CONNECT_IMPACT = {
  problems: "Connecting to your machines may be slow or fail",
  down: "Connecting to your machines is failing",
} satisfies Record<Incident["level"], string>;

const log = (incident: Incident, now: number) =>
  html`<dl class="log">
    ${incident.updates.map(
      ({ at, body }) =>
        html`<div>
          <dt>${moment(at, now)}</dt>
          <dd>${body}</dd>
        </div>`,
    )}
  </dl>`;

const banner = (state: ServiceUptime["state"], text: string) =>
  html`<h1 class="banner ${state}">${mark(state)}<span>${text}</span></h1>`;

const openIncident = (incident: Incident, now: number) =>
  html` <section class="summary">
    ${banner(incident.level, incident.title)}
    <div class="card">
      ${
        incident.service === "connect" &&
        html`<h2>${CONNECT_IMPACT[incident.level]}</h2>
          <p>
            T3 Code on the machine itself and machines you paired directly still work. Sessions
            already open keep working for up to an hour. You don't need to change your DNS or
            firewall, restart, or pair again.
          </p>`
      }
      <p class="quiet">Started ${moment(incident.startedAt, now)} UTC</p>
      ${log(incident, now)}
    </div>
  </section>`;

const duration = (minutes: number) => {
  const hours = Math.floor(minutes / 60);
  if (hours >= 48) return `${Math.floor(hours / 24)} days ${hours % 24} h`;
  return hours === 0 ? `${minutes} min` : `${hours} h ${minutes % 60} min`;
};

/** Earlier T3 Connect days come from `0005_october_november_2026.sql`, which nothing measured. */
const MEASURED_SINCE = Date.UTC(2026, 11, 1);

const STATE_NAMES = {
  working: "Working",
  problems: "Problems",
  down: "Down",
  unknown: "Not checked",
} satisfies Record<ServiceUptime["state"], string>;

const dayState = ({ checks, problems, down }: Day): ServiceUptime["state"] =>
  checks === 0 ? "unknown" : down > 0 ? "down" : problems > 0 ? "problems" : "working";

/** `27 Dec`: 90 days never repeat a date. */
const shortDay = (at: number) => day(at).slice(0, -5);

const describeDay = (value: Day) => {
  const bad = [
    value.down > 0 && `down for ${duration(value.down)}`,
    value.problems > 0 && `problems for ${duration(value.problems)}`,
  ].filter((part) => part !== false);
  return `${shortDay(value.at)}: ${value.checks === 0 ? "not checked" : bad.join(", ") || "working"}`;
};

/**
 * Rounds down, so any downtime shows. Slow minutes count as up. A percentage of a few weeks swings
 * with every outage, so until the history is complete this only says when it starts.
 */
const describeUptime = (days: ReadonlyArray<Day>) => {
  const first = days.find(({ checks }) => checks > 0);
  if (first === undefined) return "No checks yet";
  if (first !== days[0]) return `Since ${shortDay(first.at)}`;
  const checks = days.reduce((sum, value) => sum + value.checks, 0);
  const down = days.reduce((sum, value) => sum + value.down, 0);
  const percent = Math.floor(((checks - down) / checks) * 10_000) / 100;
  return `${percent}% uptime over ${HISTORY_DAYS} days`;
};

const serviceRow = ({ name, days }: ServiceUptime, state: ServiceUptime["state"]) => {
  const uptime = describeUptime(days);
  return html`<section class="service">
    <h2>${name}<span>${mark(state)}${STATE_NAMES[state]}</span></h2>
    <div class="bars" role="img" aria-label="${name}, last ${HISTORY_DAYS} days: ${uptime}">
      ${days.map((value) => html`<i class="${dayState(value)}" title="${describeDay(value)}"></i>`)}
    </div>
    <div class="range">
      <span
        ><span class="wide">${HISTORY_DAYS}</span
        ><span class="narrow">${HISTORY_DAYS / 2}</span> days ago</span
      >
      <hr />
      <span>${uptime}</span>
      <hr />
      <span>Today</span>
    </div>
  </section>`;
};

const pastIncident = (incident: Incident, now: number) => {
  const { startedAt, resolvedAt } = incident;
  const ended = resolvedAt ?? startedAt;
  const minutes = Math.max(1, Math.round((ended - startedAt) / 60_000));
  return html` <details>
    <summary>
      ${incident.title}<span
        >${day(startedAt)}, ${clock(startedAt)} to ${moment(ended, startedAt)} UTC. Lasted
        ${duration(minutes)}.</span
      >
    </summary>
    ${log(incident, now)}
  </details>`;
};

const publicPage = (title: string, body: Html) =>
  page({
    title,
    // People leave this page open during an outage.
    head: html`<meta http-equiv="refresh" content="60" />
      <meta name="description" content="Uptime and current problems of T3 Connect and T3 Code." />
      <style>
        ${STYLE}
      </style>`,
    body,
  });

const isOpen = (incident: Incident) => incident.resolvedAt === null;
/** T3 Connect first, then the worst. `list` already put the newest first. */
const urgency = ({ service, level }: Incident) =>
  (service === "connect" ? 0 : 2) + (level === "down" ? 0 : 1);

const SEVERITY = ["unknown", "working", "problems", "down"] as const;

/** A person's report counts even when the checks look fine, and the other way around. */
const serviceState = (
  { service, state }: ServiceUptime,
  open: ReadonlyArray<Incident>,
): ServiceUptime["state"] => {
  const reported = service === "connect" && open.find((incident) => incident.service === "connect");
  if (!reported) return state;
  return SEVERITY.indexOf(reported.level) > SEVERITY.indexOf(state) ? reported.level : state;
};

export const renderStatus = (
  incidents: ReadonlyArray<Incident>,
  uptime: ReadonlyArray<ServiceUptime>,
  now: number,
): string => {
  const open = incidents.filter(isOpen).toSorted((a, b) => urgency(a) - urgency(b));
  const past = incidents.filter((incident) => !isOpen(incident));
  // Only a person declares a problem in the banner. Until one does, a failing or missing check
  // takes "All systems working" away without announcing an outage.
  const quiet = uptime.every(({ state }) => state === "working")
    ? banner("working", "All systems working")
    : banner("unknown", "No problems reported yet");
  return publicPage(
    open[0] ? `${open[0].title} - T3 Code status` : "T3 Code status",
    html` ${
        open.length > 0
          ? open.map((incident) => openIncident(incident, now))
          : html`<section class="summary">${quiet}</section>`
      }
      <div class="services">
        ${uptime.map((service) => serviceRow(service, serviceState(service, open)))}
      </div>
      ${
        uptime.some(({ days }) =>
          days.some(({ at, checks }) => checks > 0 && at < MEASURED_SINCE),
        ) &&
        html`<p class="source">
          T3 Connect's days before 1 December 2026 come from our incident records, not from checks.
        </p>`
      }
      ${
        past.length > 0 &&
        html`<section class="past">
          <h2>Past incidents</h2>
          ${past.map((incident) => pastIncident(incident, now))}
        </section>`
      }
      <footer>
        <span>As of ${clock(now)} UTC. Checked every minute.</span
        ><a href="/status.json">status.json</a
        ><a href="https://github.com/pingdotgg/t3code/issues">GitHub issues</a>
      </footer>`,
  );
};

export const renderUnknown = (now: number): string =>
  publicPage(
    "T3 Code status",
    html` <section class="summary">
        ${banner("unknown", "We can't confirm the current status")}
        <div class="card">
          <p>This page can't load its own data right now. T3 Connect may still be working.</p>
        </div>
      </section>
      <footer>
        <span>As of ${clock(now)} UTC</span
        ><a href="https://github.com/pingdotgg/t3code/issues">GitHub issues</a>
      </footer>`,
  );

const iso = (at: number) => DateTime.formatIso(DateTime.makeUnsafe(at));

/**
 * What the apps read. A failing check that nobody has confirmed is `unknown`: only a person's
 * report makes an app tell someone that T3 Connect has a problem.
 */
export const statusJson = (
  incidents: ReadonlyArray<Incident>,
  uptime: ReadonlyArray<ServiceUptime>,
) => {
  const open = incidents.filter(isOpen);
  const reported = open.find(({ service }) => service === "connect");
  const checked = uptime.find(({ service }) => service === "connect");
  const working = checked?.state === "working" ? ("working" as const) : ("unknown" as const);
  return {
    connect: {
      state: reported?.level ?? working,
      since: reported ? iso(reported.startedAt) : null,
      checkedAt: checked?.checkedAt ? iso(checked.checkedAt) : null,
    },
    incidents: open.map(({ service, level, title, startedAt }) => ({
      service,
      level,
      title,
      since: iso(startedAt),
    })),
  };
};
