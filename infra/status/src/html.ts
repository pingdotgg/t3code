import * as DateTime from "effect/DateTime";

/** Markup that is already safe to send. Everything else is escaped when interpolated. */
export class Html {
  readonly value: string;
  constructor(value: string) {
    this.value = value;
  }
}

type Interpolation = Html | string | number | false | null | ReadonlyArray<Html>;

const ESCAPES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

const render = (value: Interpolation): string => {
  if (value instanceof Html) return value.value;
  if (typeof value === "string") return value.replaceAll(/[&<>"']/g, (char) => ESCAPES[char] ?? "");
  if (typeof value === "number") return String(value);
  return value ? value.map((item) => item.value).join("") : "";
};

export const html = (strings: TemplateStringsArray, ...values: ReadonlyArray<Interpolation>) =>
  new Html(
    strings.reduce((markup, string, index) => {
      const value = values[index - 1];
      return markup + (value === undefined ? "" : render(value)) + string;
    }),
  );

/** The same tag under the name the formatter knows. */
export const css = html;

type Mark = "problems" | "down" | "clear" | "unknown";

// Shape as well as color tells the states apart.
const MARKS: Record<Mark, Html> = {
  problems: html`<path
      d="M10 1.2 19.4 18H.6z"
      fill="#fbb315"
      stroke="#fbb315"
      stroke-width="1.4"
      stroke-linejoin="round"
    /><path d="M10 7v5.2M10 15v.2" stroke="#000" stroke-width="2.2" stroke-linecap="round" />`,
  down: html`<path d="M6.1.6h7.8l5.5 5.5v7.8l-5.5 5.5H6.1L.6 13.9V6.1z" fill="#dc3c3d" /><path
      d="m6.6 6.6 6.8 6.8m0-6.8-6.8 6.8"
      stroke="#000"
      stroke-width="2.2"
      stroke-linecap="round"
    />`,
  clear: html`<circle cx="10" cy="10" r="8.6" fill="none" stroke="#a3a3a3" stroke-width="2" /><path
      d="m6.2 10.3 2.6 2.6 5-5.4"
      fill="none"
      stroke="#a3a3a3"
      stroke-width="2"
      stroke-linecap="round"
      stroke-linejoin="round"
    />`,
  unknown: html`<circle
      cx="10"
      cy="10"
      r="8.6"
      fill="none"
      stroke="#a3a3a3"
      stroke-width="2"
      stroke-dasharray="3.4 2.6"
    /><path
      d="M7.6 7.8c.2-3 5-2.8 4.8 0-.1 1.7-2.4 1.8-2.4 3.5M10 14.2v.2"
      fill="none"
      stroke="#a3a3a3"
      stroke-width="1.9"
      stroke-linecap="round"
    />`,
};

export const mark = (name: Mark) =>
  html`<svg class="mark" viewBox="0 0 20 20" aria-hidden="true">${MARKS[name]}</svg>`;

const LOGO = html`<svg class="logo" viewBox="0 0 128 128" aria-hidden="true">
  <path
    fill="#fff"
    d="M33.4509 93V47.56H15.5309V37H64.3309V47.56H46.4109V93H33.4509ZM86.7253 93.96C82.832 93.96 78.9653 93.4533 75.1253 92.44C71.2853 91.3733 68.032 89.88 65.3653 87.96L70.4053 78.04C72.5386 79.5867 75.0186 80.8133 77.8453 81.72C80.672 82.6267 83.5253 83.08 86.4053 83.08C89.6586 83.08 92.2186 82.44 94.0853 81.16C95.952 79.88 96.8853 78.12 96.8853 75.88C96.8853 73.7467 96.0586 72.0667 94.4053 70.84C92.752 69.6133 90.0853 69 86.4053 69H80.4853V60.44L96.0853 42.76L97.5253 47.4H68.1653V37H107.365V45.4L91.8453 63.08L85.2853 59.32H89.0453C95.9253 59.32 101.125 60.8667 104.645 63.96C108.165 67.0533 109.925 71.0267 109.925 75.88C109.925 79.0267 109.099 81.9867 107.445 84.76C105.792 87.48 103.259 89.6933 99.8453 91.4C96.432 93.1067 92.0586 93.96 86.7253 93.96Z"
  />
</svg>`;

const STYLE = css`
  * {
    box-sizing: border-box;
  }
  :root {
    color-scheme: dark;
  }
  body {
    margin: 0;
    background: #000;
    color: #f5f5f5;
    font:
      400 16px/1.55 -apple-system,
      BlinkMacSystemFont,
      "Segoe UI",
      Inter,
      system-ui,
      sans-serif;
  }
  main {
    max-width: 680px;
    margin: 0 auto;
    padding: 32px 20px 72px;
  }
  h1,
  h2,
  h3,
  p,
  ul,
  dl {
    margin: 0;
  }
  a {
    color: inherit;
    text-underline-offset: 3px;
  }
  :focus-visible {
    outline: 2px solid #fff;
    outline-offset: 3px;
    border-radius: 4px;
  }
  .brand {
    display: flex;
    align-items: center;
    gap: 10px;
    font-weight: 600;
    font-size: 15px;
  }
  .logo {
    width: 26px;
    height: 26px;
    border: 1px solid #333;
    border-radius: 6px;
  }
  .mark {
    width: 1em;
    height: 1em;
    flex: none;
    margin-top: 0.08em;
  }
  .now {
    display: flex;
    gap: 14px;
    align-items: flex-start;
    font-size: clamp(26px, 6vw, 36px);
    line-height: 1.15;
    font-weight: 700;
    letter-spacing: -0.025em;
    text-wrap: balance;
    overflow-wrap: anywhere;
  }
  .incident {
    margin-top: 44px;
  }
  .say {
    margin-top: 14px;
    font-size: 17px;
    color: #d4d4d4;
  }
  .quiet {
    margin-top: 8px;
    font-size: 14px;
    color: #a3a3a3;
  }
  h3 {
    margin-top: 28px;
    font-size: 15px;
    font-weight: 600;
  }
  h3 + p {
    margin-top: 6px;
    color: #d4d4d4;
  }
  ul {
    margin-top: 6px;
    padding-left: 1.15em;
    color: #d4d4d4;
  }
  .log {
    margin-top: 10px;
  }
  .log div {
    display: grid;
    grid-template-columns: 84px 1fr;
    gap: 12px;
    padding: 11px 0;
    border-top: 1px solid #262626;
  }
  .log dt {
    color: #a3a3a3;
    font-variant-numeric: tabular-nums;
  }
  .log dd {
    margin: 0;
    white-space: pre-line;
    overflow-wrap: anywhere;
  }
  .past {
    margin-top: 64px;
  }
  .past h2 {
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
    overflow-wrap: anywhere;
  }
  summary span {
    display: block;
    color: #a3a3a3;
    font-size: 14px;
    margin-left: 1.05em;
  }
  footer {
    margin-top: 56px;
    color: #a3a3a3;
    font-size: 14px;
    display: flex;
    flex-wrap: wrap;
    gap: 6px 20px;
  }
`;

export const page = (input: {
  readonly title: string;
  readonly head?: Html;
  readonly body: Html;
}): string =>
  html`<!doctype html>
    <html lang="en">
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <title>${input.title}</title>
        <link
          rel="icon"
          href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 20 20'%3E%3Crect width='20' height='20' rx='4'/%3E%3Cpath d='M4 10h3l2-4 3 8 2-4h2' fill='none' stroke='%23fff' stroke-width='1.6'/%3E%3C/svg%3E"
        />
        <style>
          ${STYLE}
        </style>
        ${input.head ?? null}
      </head>
      <body>
        <main>
          <div class="brand">${LOGO}T3 Code status</div>
          ${input.body}
        </main>
      </body>
    </html> `.value;

const CONTENT_SECURITY_POLICY =
  "default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; frame-ancestors 'none'";

export const pageHeaders = (formAction: "'none'" | "'self'") => ({
  "content-type": "text/html; charset=utf-8",
  "content-security-policy": `${CONTENT_SECURITY_POLICY}; form-action ${formAction}`,
  "x-content-type-options": "nosniff",
  // Under "no-referrer" browsers send `Origin: null` with our own forms, which the admin refuses.
  "referrer-policy": "same-origin",
});

/** `21:06`, in UTC. */
export const clock = (at: number) =>
  DateTime.formatUtc(DateTime.makeUnsafe(at), {
    locale: "en-GB",
    hour: "2-digit",
    minute: "2-digit",
  });

/** `27 Dec 2026`, in UTC. */
export const day = (at: number) =>
  DateTime.formatUtc(DateTime.makeUnsafe(at), {
    locale: "en-GB",
    day: "numeric",
    month: "short",
    year: "numeric",
  });

/** The time alone for today, the day and time otherwise. */
export const moment = (at: number, now: number) =>
  day(at) === day(now) ? clock(at) : `${day(at)}, ${clock(at)}`;
