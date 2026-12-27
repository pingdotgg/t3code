import * as DateTime from "effect/DateTime";

import { clock, day, html, mark, moment, page, type Html } from "./html.ts";
import type { Incident } from "./Incidents.ts";

const ADVICE = html` <h3>What still works</h3>
  <ul>
    <li>T3 Code on the machine itself</li>
    <li>Machines you paired directly</li>
    <li>Sessions already open, for up to an hour</li>
  </ul>
  <h3>What to do</h3>
  <p>Wait. You don't need to change your DNS or firewall, restart, or pair again.</p>`;

const CONNECT_IMPACT = {
  problems: "Connecting to your machines from another device may be slow or fail.",
  down: "You may not be able to connect to your machines from another device, or add a new one.",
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

const openIncident = (incident: Incident, now: number) =>
  html` <section class="incident">
    <h1 class="now">${mark(incident.level)}<span>${incident.title}</span></h1>
    ${incident.service === "connect" && html`<p class="say">${CONNECT_IMPACT[incident.level]}</p>`}
    <p class="quiet">Started ${moment(incident.startedAt, now)} UTC</p>
    ${incident.service === "connect" && ADVICE}
    <h3>Updates</h3>
    ${log(incident, now)}
  </section>`;

const lasted = ({ startedAt, resolvedAt }: Incident) => {
  const minutes = Math.max(1, Math.round(((resolvedAt ?? startedAt) - startedAt) / 60_000));
  const hours = Math.floor(minutes / 60);
  return hours === 0 ? `${minutes} min` : `${hours} h ${minutes % 60} min`;
};

const pastIncident = (incident: Incident, now: number) =>
  html` <details>
    <summary>
      ${incident.title}<span
        >${day(incident.startedAt)}, ${clock(incident.startedAt)} UTC. Lasted
        ${lasted(incident)}.</span
      >
    </summary>
    ${log(incident, now)}
  </details>`;

const publicPage = (title: string, body: Html) =>
  page({
    title,
    // People leave this page open during an outage.
    head: html`<meta http-equiv="refresh" content="60" />
      <meta name="description" content="Current problems with T3 Connect and T3 Code." />`,
    body,
  });

const isOpen = (incident: Incident) => incident.resolvedAt === null;
/** T3 Connect first, then the worst. `list` already put the newest first. */
const urgency = ({ service, level }: Incident) =>
  (service === "connect" ? 0 : 2) + (level === "down" ? 0 : 1);

export const renderIncidents = (incidents: ReadonlyArray<Incident>, now: number): string => {
  const open = incidents.filter(isOpen).toSorted((a, b) => urgency(a) - urgency(b));
  const past = incidents.filter((incident) => !isOpen(incident));
  return publicPage(
    open[0] ? `${open[0].title} - T3 Code status` : "T3 Code status",
    html` ${
        open.length > 0
          ? open.map((incident) => openIncident(incident, now))
          : html`<section class="incident">
              <h1 class="now">${mark("clear")}<span>No problems reported</span></h1>
              <p class="say">We post here when T3 Connect or another part of T3 Code breaks.</p>
            </section>`
      }
      ${
        past.length > 0 &&
        html`<section class="past">
          <h2>Past incidents</h2>
          ${past.map((incident) => pastIncident(incident, now))}
        </section>`
      }
      <footer>
        <span>As of ${clock(now)} UTC</span><a href="/status.json">status.json</a
        ><a href="https://github.com/pingdotgg/t3code/issues">GitHub issues</a>
      </footer>`,
  );
};

export const renderUnknown = (now: number): string =>
  publicPage(
    "T3 Code status",
    html` <section class="incident">
        <h1 class="now">${mark("unknown")}<span>We can't confirm the current status</span></h1>
        <p class="say">
          This page can't load its own data right now. T3 Connect may still be working.
        </p>
      </section>
      <footer>
        <span>As of ${clock(now)} UTC</span
        ><a href="https://github.com/pingdotgg/t3code/issues">GitHub issues</a>
      </footer>`,
  );

const iso = (at: number) => DateTime.formatIso(DateTime.makeUnsafe(at));

/** What the apps read. `unknown` is "nobody has said otherwise", never "working". */
export const statusJson = (incidents: ReadonlyArray<Incident>) => {
  const open = incidents.filter(isOpen);
  const connect = open.find(({ service }) => service === "connect");
  return {
    connect: {
      state: connect?.level ?? ("unknown" as const),
      since: connect ? iso(connect.startedAt) : null,
      checkedAt: null,
    },
    incidents: open.map(({ service, level, title, startedAt }) => ({
      service,
      level,
      title,
      since: iso(startedAt),
    })),
  };
};
