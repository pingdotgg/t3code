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

type Mark = "working" | "problems" | "down" | "clear" | "unknown";

// Shape as well as color tells the states apart.
const MARKS: Record<Mark, Html> = {
  working: html`<circle cx="10" cy="10" r="9.5" fill="currentColor" /><path
      class="cut"
      d="m5.8 10.4 2.8 2.8 5.6-6"
    />`,
  problems: html`<path d="M10 .6 19.8 18.6H.2z" fill="currentColor" /><path
      class="cut"
      d="M10 7v5.2M10 15v.2"
    />`,
  down: html`<path d="M6.1.6h7.8l5.5 5.5v7.8l-5.5 5.5H6.1L.6 13.9V6.1z" fill="currentColor" /><path
      class="cut"
      d="m6.6 6.6 6.8 6.8m0-6.8-6.8 6.8"
    />`,
  clear: html`<circle class="line" cx="10" cy="10" r="8.6" /><path
      class="line"
      d="m6.2 10.3 2.6 2.6 5-5.4"
    />`,
  unknown: html`<circle class="line" cx="10" cy="10" r="8.6" stroke-dasharray="3.4 2.6" /><path
      class="line"
      d="M7.6 7.8c.2-3 5-2.8 4.8 0-.1 1.7-2.4 1.8-2.4 3.5M10 14.2v.2"
    />`,
};

export const mark = (name: Mark) =>
  html`<svg class="mark ${name}" viewBox="0 0 20 20" aria-hidden="true">${MARKS[name]}</svg>`;

const T3_PATH =
  "M33.4509 93V47.56H15.5309V37H64.3309V47.56H46.4109V93H33.4509ZM86.7253 93.96C82.832 93.96 78.9653 93.4533 75.1253 92.44C71.2853 91.3733 68.032 89.88 65.3653 87.96L70.4053 78.04C72.5386 79.5867 75.0186 80.8133 77.8453 81.72C80.672 82.6267 83.5253 83.08 86.4053 83.08C89.6586 83.08 92.2186 82.44 94.0853 81.16C95.952 79.88 96.8853 78.12 96.8853 75.88C96.8853 73.7467 96.0586 72.0667 94.4053 70.84C92.752 69.6133 90.0853 69 86.4053 69H80.4853V60.44L96.0853 42.76L97.5253 47.4H68.1653V37H107.365V45.4L91.8453 63.08L85.2853 59.32H89.0453C95.9253 59.32 101.125 60.8667 104.645 63.96C108.165 67.0533 109.925 71.0267 109.925 75.88C109.925 79.0267 109.099 81.9867 107.445 84.76C105.792 87.48 103.259 89.6933 99.8453 91.4C96.432 93.1067 92.0586 93.96 86.7253 93.96Z";

const WORDMARK = html`<svg viewBox="15.5309 37 94.3941 56.96" aria-hidden="true">
  <path fill="currentColor" d="${T3_PATH}" />
</svg>`;

/** `assets/prod/logo.svg`, inline because the page may load nothing else. */
const FAVICON = `data:image/svg+xml,${encodeURIComponent(
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128"><rect width="128" height="128" rx="10"/><path fill="#fff" d="${T3_PATH}"/></svg>`,
)}`;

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
    align-items: baseline;
    gap: 6px;
    font-size: 18px;
    line-height: 1.2;
    font-weight: 500;
    letter-spacing: -0.015em;
  }
  .brand svg {
    height: 13px;
  }
  .mark {
    width: 1em;
    height: 1em;
    flex: none;
    margin-top: 0.08em;
  }
  .mark path,
  .mark circle {
    stroke-linecap: round;
    stroke-linejoin: round;
  }
  .cut,
  .line {
    fill: none;
    stroke: var(--cut, #000);
    stroke-width: 2.2;
  }
  .line {
    stroke: currentColor;
    stroke-width: 2;
  }
  .mark.working {
    color: #0aac23;
  }
  .mark.problems {
    color: #fbb315;
  }
  .mark.down {
    color: #dc3c3d;
  }
  .mark.clear,
  .mark.unknown {
    color: #a3a3a3;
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
  .quiet {
    margin-top: 8px;
    font-size: 14px;
    color: #a3a3a3;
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
        <link rel="icon" href="${FAVICON}" />
        <style>
          ${STYLE}
        </style>
        ${input.head ?? null}
      </head>
      <body>
        <main>
          <div class="brand" role="img" aria-label="T3 Code Status">
            ${WORDMARK}<span>Code Status</span>
          </div>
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
