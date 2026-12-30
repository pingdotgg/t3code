import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as UrlParams from "effect/http/UrlParams";

import { clock, css, html, mark, moment, page, pageHeaders } from "./html.ts";
import * as Incidents from "./Incidents.ts";

const Text = (max: number) => Schema.Trim.check(Schema.isMaxLength(max));
const RequiredText = Text(1_000).check(Schema.isNonEmpty());
const IncidentId = Schema.NumberFromString.check(Schema.isInt());

const Report = Schema.Struct({
  service: Incidents.Service,
  level: Incidents.Level,
  title: Text(100),
  body: Text(1_000),
});
const Post = Schema.Struct({
  incidentId: IncidentId,
  level: Incidents.Level,
  body: RequiredText,
});
const Resolve = Schema.Struct({ incidentId: IncidentId, body: Text(1_000) });

class InvalidForm extends Schema.TaggedError<InvalidForm>()("InvalidForm", {
  problem: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return this.problem;
  }
}

const CONNECT_MESSAGES = {
  problems:
    "Connecting to your machines from another device may be slow or fail. We're looking into it.",
  down: "Connecting to your machines from another device is failing. We're working on it.",
} satisfies Record<typeof Incidents.Level.Type, string>;

const STYLE = css`
  main {
    max-width: 480px;
  }
  form {
    margin-top: 18px;
    display: grid;
    gap: 18px;
  }
  fieldset {
    border: 0;
    margin: 0;
    padding: 0;
    min-width: 0;
  }
  legend,
  .field {
    font-size: 15px;
    font-weight: 600;
    padding: 0;
  }
  .choices {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 8px;
    margin-top: 8px;
  }
  .choices label {
    position: relative;
    display: grid;
    place-items: center;
    min-height: 48px;
    padding: 8px;
    border: 1px solid #3a3a3a;
    border-radius: 11px;
    background: #161616;
    font-weight: 600;
    text-align: center;
    cursor: pointer;
  }
  .choices label:has(:checked) {
    border-color: #f5f5f5;
    box-shadow: inset 0 0 0 1px #f5f5f5;
  }
  .choices label:has(:focus-visible) {
    outline: 2px solid #fff;
    outline-offset: 3px;
  }
  .choices input {
    position: absolute;
    opacity: 0;
    inset: 0;
    margin: 0;
    cursor: pointer;
  }
  input,
  textarea,
  button {
    font: inherit;
  }
  /* iOS zooms into fields below 16px. */
  [type="text"],
  textarea {
    display: block;
    width: 100%;
    margin-top: 8px;
    padding: 11px 13px;
    border: 1px solid #3a3a3a;
    border-radius: 11px;
    background: #161616;
    color: #f5f5f5;
    font-weight: 400;
    font-size: 16px;
  }
  textarea {
    min-height: 108px;
    resize: vertical;
  }
  ::placeholder {
    color: #a3a3a3;
    opacity: 1;
  }
  .hint {
    display: block;
    margin-top: 6px;
    font-size: 14px;
    font-weight: 400;
    color: #a3a3a3;
  }
  button,
  .panel > summary {
    min-height: 50px;
    padding: 12px;
    border: 1px solid #3a3a3a;
    border-radius: 11px;
    background: #1b1b1b;
    color: #f5f5f5;
    font-weight: 600;
    text-align: center;
    cursor: pointer;
  }
  button,
  .panel.main:not([open]) > summary {
    background: #f5f5f5;
    border-color: #f5f5f5;
    color: #0b0b0b;
  }
  .panel {
    margin-top: 12px;
  }
  .panel > summary {
    list-style: none;
  }
  .panel > summary::-webkit-details-marker {
    display: none;
  }
  .panel[open] > summary {
    background: none;
    border-color: #262626;
  }
  .now {
    font-size: 26px;
  }
  .error {
    margin-top: 28px;
    padding: 13px 15px;
    border: 1px solid #dc3c3d;
    border-radius: 11px;
  }
  .report {
    margin-top: 44px;
  }
`;

const levels = (selected: typeof Incidents.Level.Type) =>
  html` <fieldset>
    <legend>How bad is it?</legend>
    <div class="choices">
      <label
        ><input
          type="radio"
          name="level"
          value="problems"
          ${selected === "problems" && html` checked`}
        />Problems</label
      >
      <label
        ><input
          type="radio"
          name="level"
          value="down"
          ${selected === "down" && html` checked`}
        />Down</label
      >
    </div>
  </fieldset>`;

/** The fields of a submitted form, as typed. */
type Draft = ReturnType<typeof UrlParams.toReadonlyRecord>;

const written = (draft: Draft | undefined, name: string) => {
  const value = draft?.[name];
  return typeof value === "string" ? value : "";
};

const levelIn = (draft: Draft | undefined, fallback: typeof Incidents.Level.Type) =>
  written(draft, "level") === "problems"
    ? "problems"
    : written(draft, "level") === "down"
      ? "down"
      : fallback;

/** `draft` is a refused report about this incident; it opens the update form with it filled in. */
const incidentPanel = (incident: Incidents.Incident, now: number, draft: Draft | undefined) =>
  html` <section class="incident">
    <h1 class="now">${mark(incident.level)}<span>${incident.title}</span></h1>
    <p class="quiet">Started ${moment(incident.startedAt, now)} UTC</p>
    <dl class="log">
      ${incident.updates.map(
        ({ at, body }) =>
          html`<div>
            <dt>${moment(at, now)}</dt>
            <dd>${body}</dd>
          </div>`,
      )}
    </dl>
    <details class="panel main" ${draft !== undefined && html` open`}>
      <summary>Post an update</summary>
      <form method="post" action="/post">
        <input type="hidden" name="incidentId" value="${incident.id}" />
        ${levels(levelIn(draft, incident.level))}
        <label class="field"
          >Message<textarea name="body" required maxlength="1000">
${written(draft, "body")}</textarea>
        </label>
        <button>Publish update</button>
      </form>
    </details>
    <details class="panel">
      <summary>Resolve</summary>
      <form method="post" action="/resolve">
        <input type="hidden" name="incidentId" value="${incident.id}" />
        <label class="field"
          >Message<textarea name="body" maxlength="1000" placeholder="This is fixed."></textarea>
        </label>
        <button>Resolve and publish</button>
      </form>
    </details>
  </section>`;

/** A refused report comes back as `draft`, so nobody retypes it in the middle of an outage. */
const reportForm = (open: ReadonlyArray<Incidents.Incident>, draft: Draft | undefined) => {
  const isMain = open.length === 0;
  const connectIsOpen = open.some((incident) => incident.service === "connect");
  const other = written(draft, "service") === "other";
  // T3 Connect can only have one open incident, so a second report is always about something else.
  const service = connectIsOpen
    ? html`<input type="hidden" name="service" value="other" />`
    : html`<fieldset>
        <legend>What's affected?</legend>
        <div class="choices">
          <label
            ><input type="radio" name="service" value="connect" ${!other && html` checked`} />T3
            Connect</label
          >
          <label
            ><input type="radio" name="service" value="other" ${other && html` checked`} />Something
            else</label
          >
        </div>
      </fieldset>`;
  const hint = (text: string) => !connectIsOpen && html`<span class="hint">${text}</span>`;
  const required = connectIsOpen && html` required`;
  return html` <details class="panel${isMain && html` main`}" ${draft !== undefined && html` open`}>
    <summary>${connectIsOpen ? "Report another problem" : "Report a problem"}</summary>
    <form method="post" action="/report">
      ${service} ${levels(levelIn(draft, "down"))}
      <label class="field"
        >Title<input
          type="text"
          name="title"
          maxlength="100"
          autocomplete="off"
          value="${written(draft, "title")}"
          ${required}
        />${hint('For T3 Connect you can leave this empty. It then says "T3 Connect is down" or "is having problems".')}</label
      >
      <label class="field"
        >Message<textarea name="body" maxlength="1000" ${required}>
${written(draft, "body")}</textarea
        >${hint("For T3 Connect you can leave this empty to use the standard message.")}</label
      >
      <button>Publish report</button>
    </form>
  </details>`;
};

const adminPage = (input: {
  readonly incidents: ReadonlyArray<Incidents.Incident>;
  readonly now: number;
  readonly author: string;
  readonly problem?: string | undefined;
  readonly draft?: Draft | undefined;
}) => {
  const open = input.incidents.filter(({ resolvedAt }) => resolvedAt === null);
  // Someone else reported T3 Connect first, so what this person typed becomes an update to that.
  const isUpdate = (incident: Incidents.Incident) =>
    incident.service === "connect" && written(input.draft, "service") === "connect";
  return page({
    title: "T3 Code Status admin",
    head: html`<style>
      ${STYLE}
    </style>`,
    body: html` ${input.problem !== undefined && html`<p class="error" role="alert">${input.problem}</p>`}
      ${
        open.length > 0
          ? open.map((incident) =>
              incidentPanel(incident, input.now, isUpdate(incident) ? input.draft : undefined),
            )
          : html`<section class="incident">
              <h1 class="now">${mark("clear")}<span>No open incident</span></h1>
            </section>`
      }
      <section class="report">
        ${reportForm(open, open.some(isUpdate) ? undefined : input.draft)}
      </section>
      <footer>
        <span>Signed in as ${input.author}</span><span>As of ${clock(input.now)} UTC</span
        ><span>The public page follows within 15 seconds.</span>
      </footer>`,
  });
};

const decodeForm = <A, I>(schema: Schema.Codec<A, I>, form: Draft, problem: string) =>
  Schema.decodeUnknownEffect(schema)(form).pipe(
    Effect.mapError((cause) => new InvalidForm({ problem, cause })),
  );

const write = Effect.fn("StatusAdmin.write")(function* (
  action: string,
  form: Draft,
  author: string,
) {
  const incidents = yield* Incidents.Incidents;
  switch (action) {
    case "/report": {
      const input = yield* decodeForm(Report, form, "Choose what's affected and how bad it is.");
      const connect = input.service === "connect";
      if (!connect && (input.title === "" || input.body === "")) {
        return yield* new InvalidForm({
          problem: '"Something else" needs a title and a message.',
        });
      }
      return yield* incidents.report({
        ...input,
        title: input.title || null,
        body: input.body || CONNECT_MESSAGES[input.level],
        author,
      });
    }
    case "/post":
      return yield* incidents.post({
        ...(yield* decodeForm(Post, form, "Write a message first.")),
        author,
      });
    default: {
      const input = yield* decodeForm(Resolve, form, "That message is too long.");
      return yield* incidents.resolve({ ...input, body: input.body || "This is fixed.", author });
    }
  }
});

const ACTIONS = new Set(["/report", "/post", "/resolve"]);

/**
 * Cloudflare Access already stopped everyone who isn't on the maintainer list. `author` is who it
 * says is calling, or undefined when the request did not come through Access.
 */
export const handle = Effect.fn("StatusAdmin.handle")(function* (author: string | undefined) {
  if (author === undefined) {
    return HttpServerResponse.text("Sign in required", { status: 403 });
  }
  const request = yield* HttpServerRequest.HttpServerRequest;
  const { origin, pathname } = new URL(request.originalUrl);
  const respond = Effect.fnUntraced(function* (
    status: number,
    refused?: { readonly problem: string; readonly draft?: Draft | undefined },
  ) {
    const incidents = yield* Incidents.Incidents;
    const markup = adminPage({
      incidents: yield* incidents.list,
      now: yield* Clock.currentTimeMillis,
      author,
      ...refused,
    });
    return HttpServerResponse.text(markup, {
      status,
      headers: { ...pageHeaders("'self'"), "cache-control": "no-store" },
    });
  });

  const answer = Effect.gen(function* () {
    if (request.method === "GET" && pathname === "/") return yield* respond(200);
    if (request.method !== "POST" || !ACTIONS.has(pathname)) {
      return HttpServerResponse.text("Not found", { status: 404 });
    }
    // The sign-in cookie comes along with a form another site submits, so only accept our own.
    if (request.headers.origin !== origin) {
      return HttpServerResponse.text("Cross-site request refused", { status: 403 });
    }
    const form = UrlParams.toReadonlyRecord(yield* request.urlParamsBody);
    const draft = pathname === "/report" ? form : undefined;
    return yield* write(pathname, form, author).pipe(
      Effect.as(HttpServerResponse.redirect("/", { status: 303 })),
      Effect.catchTags({
        InvalidForm: (error) => respond(400, { problem: error.message, draft }),
        IncidentAlreadyOpen: (error) => respond(409, { problem: error.message, draft }),
        IncidentNotOpen: (error) => respond(409, { problem: error.message }),
      }),
    );
  });
  return yield* answer.pipe(
    Effect.tapError((error) => Effect.logError(error.message, { cause: error.cause })),
    Effect.catchTags({
      HttpServerError: () =>
        Effect.succeed(HttpServerResponse.text("Could not read that form.", { status: 400 })),
      IncidentsStorageError: () =>
        Effect.succeed(
          HttpServerResponse.text(
            "The status database isn't answering, so nothing was saved. Try again, or pin a GitHub issue instead.",
            { status: 503, headers: { "cache-control": "no-store" } },
          ),
        ),
    }),
  );
});
