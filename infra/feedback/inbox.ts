import * as DateTime from "effect/DateTime";
import { repo } from "./control.ts";
import { smokeAccount, type Job, type Status } from "./state.ts";

export type InboxRow = Pick<
  Job,
  "text" | "platform" | "status" | "created" | "updated" | "commitId"
> & {
  ref: string;
  username: string | null;
  smoke: number;
  claimed: number;
};
const platforms = {
  web: "Web",
  ios: "iOS",
  android: "Android",
  desktop: "Desktop",
  nitro: "Nitro",
};
const states = {
  queued: "Queued",
  working: "Preparing fix",
  verifying: "Checking",
  review: "Needs review",
  publishing: "Publishing",
  declined: "Declined",
  cancelled: "Cancelled",
  published: "On main",
  failed: "Failed",
  stale: "Main changed",
} satisfies Record<Status, string>;
const sections = { open: "Open", review: "Needs review", closed: "Closed", tests: "Tests" };
const github = `https://github.com/${repo}`;
const workflow = github + "/actions/workflows/feedback.yml";
const dispatchCommand = `gh workflow run feedback.yml --repo ${repo} --ref main`;
const escape = (value: string) =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");

const icons = {
  exit: "M10 4H4v16h6 M14 7l5 5-5 5 M19 12H8",
  refresh: "M20 10a8.2 8.2 0 1 0-1 7 M20 4v6h-6",
  search: "M17 10.5a6.5 6.5 0 1 1-13 0 6.5 6.5 0 1 1 13 0 M15 15l5 5",
  next: "M9 6l6 6-6 6",
  down: "M6 9l6 6 6-6",
  arrow: "M12 5v14 M6 13l6 6 6-6",
  close: "M6 6l12 12 M18 6 6 18",
  inbox: "M3 13l4-9h10l4 9v6H3z M3 13h5l1.5 3h5l1.5-3h5",
  external: "M14 4h6v6 M20 4l-9 9 M9 5H4v15h15v-5",
  check: "M4 12l5 5L20 6",
  branch:
    "M8 6a2 2 0 1 1-4 0 2 2 0 1 1 4 0 M6 8v9 M8 19a2 2 0 1 1-4 0 2 2 0 1 1 4 0 M20 5a2 2 0 1 1-4 0 2 2 0 1 1 4 0 M18 7c0 9-12 3-12 10",
  copy: "M9 9h11v12H9z M5 15H3V3h11v2",
  phone: "M6 4q0-2 2-2h8q2 0 2 2v16q0 2-2 2H8q-2 0-2-2z M11 18h2",
  web: "M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0 M3 12h18 M12 3Q4 12 12 21Q20 12 12 3",
  desktop: "M3 4h18v13H3z M9 21h6 M12 17v4",
  test: "M9 3h6 M10 3v7L4 19q-1 2 2 2h12q3 0 2-2l-6-9V3 M8 14h8",
};
const icon = (name: keyof typeof icons) =>
  `<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="${icons[name]}"/></svg>`;
const time = (ms: number) => {
  const iso = DateTime.formatIso(DateTime.makeUnsafe(ms));
  return `<time datetime="${iso}">${iso.slice(0, 16).replace("T", " ")} UTC</time>`;
};
const platform = (name: Job["platform"]) =>
  `<span class="platform">${icon(name === "web" || name === "desktop" ? name : "phone")}${platforms[name]}</span>`;
function badge(state: Status, test: boolean, claimed: boolean) {
  let label: string = states[state];
  if (test && state === "review") label = "Test passed";
  if (!claimed && state === "verifying") label = "Needs checks";
  if (!claimed && state === "publishing") label = "Approved";
  return `<span class="badge ${state}${test ? " test" : ""}">${label}</span>`;
}
function statusHint(state: Status, test: boolean, claimed: boolean) {
  if (state === "verifying") return claimed ? "GitHub checks running" : "Run GitHub checks";
  if (state === "publishing") return claimed ? "Publishing to main" : "Run publish workflow";
  if (state === "review") return test ? "Deployment check passed" : "Approve or decline";
  if (state === "queued") return "Waiting for sandbox";
  if (state === "working") return "Sandbox writing patch";
  if (state === "published") return "Merged to main";
  if (state === "declined") return "Closed in review";
  if (state === "cancelled") return "Cancelled";
  if (state === "stale") return "Main moved ahead";
  return "Stopped with error";
}
const feedbackText = (text: string, test: boolean) =>
  escape(test ? text.replace(/^Deployment check\. /, "") : text);

const submitter = (username: string) =>
  `<span class="submitter">@<bdi>${escape(username)}</bdi></span>`;

const pageHeaders = {
  "content-type": "text/html; charset=utf-8",
  "cache-control": "private, no-store",
  "content-security-policy":
    "default-src 'none'; style-src 'self'; script-src 'self'; connect-src 'self'; img-src 'self'; frame-ancestors 'none'; form-action 'self'; base-uri 'none'; object-src 'none'",
  // Chromium sends Origin: null on same-origin form POSTs under no-referrer.
  "referrer-policy": "same-origin",
  "x-content-type-options": "nosniff",
  "x-robots-tag": "noindex",
};
function page(body: string, status = 200) {
  return new Response(
    `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="color-scheme" content="light dark">
<title>Feedback inbox · S3 Code</title>
<link rel="icon" href="/favicon.ico" type="image/png">
<link rel="stylesheet" href="/inbox.css"><script defer src="/inbox.js"></script></head>
<body>${body}</body></html>`,
    { status, headers: pageHeaders },
  );
}

const brand = `<a class="brand" href="/review"><img src="/favicon.ico" width="24" height="24" alt="">S3 Code</a>`;

export function signInPage(run: string, denied = false) {
  const title = run ? "Review feedback" : "Feedback inbox";
  const message = denied
    ? "This account can’t read the feedback inbox. Use an sbx account that manages the t3-feedback profile."
    : "Sign in with your maintainer account to review feedback and proposed changes.";
  return page(
    `<main class="login">${brand}<h1>${title}</h1><p>${message}</p>
    <a class="button primary" href="/review${run ? "/" + run : ""}/login">${denied ? "Use another sbx account" : "Sign in with sbx"}${icon("next")}</a></main>`,
    denied ? 403 : 200,
  );
}

export function reviewError(run: string, status: number) {
  const heading =
    status === 409
      ? "The request changed"
      : status === 403
        ? "Sign in again"
        : "Review unavailable";
  const reason =
    status === 409
      ? "Another action changed this request. Check its latest status before making a decision."
      : status === 403
        ? "Your session expired or you no longer have access. Reopen the inbox with a maintainer account."
        : "We couldn’t load the latest review. Reopen the request to check its status.";
  const target = run ? `/review/${run}` : "/review";
  return page(
    `<main class="login">${brand}<h1>${heading}</h1><p>${reason}</p>
    <a class="button primary" href="${target}">${run ? "Reopen request" : "Open inbox"}</a></main>`,
    status,
  );
}

function group(row: InboxRow) {
  if (row.smoke) return "tests";
  if (row.status === "review") return "review";
  return ["queued", "working", "verifying", "publishing"].includes(row.status) ? "open" : "closed";
}

function tableRow(row: InboxRow) {
  const test = !!row.smoke;
  const claimed = !!row.claimed;
  return `<tr data-group="${group(row)}" data-platform="${row.platform}" data-updated="${row.updated}" data-commit="${row.commitId ?? ""}">
    <td class="subject"><a href="/review/${row.ref}" aria-haspopup="dialog"><span dir="auto">${feedbackText(row.text, test)}</span></a>
      <div class="byline">${test ? "" : row.username ? submitter(row.username) : "<span>Name unavailable</span>"}<code>${row.ref.slice(0, 8)}</code></div></td>
    <td class="status-cell">${badge(row.status, test, claimed)}<span class="hint">${statusHint(row.status, test, claimed)}</span></td><td>${platform(row.platform)}</td>
    <td class="date">${time(row.updated)}</td><td class="chevron">${icon("next")}</td>
  </tr>`;
}

function dispatchBanner(rows: InboxRow[]) {
  let checks = 0;
  let publish = 0;
  for (const row of rows) {
    if (row.smoke || row.claimed) continue;
    if (row.status === "verifying") checks++;
    else if (row.status === "publishing") publish++;
  }
  const total = checks + publish;
  if (!total) return "";
  const heading =
    checks && publish
      ? `${total} requests waiting for GitHub Actions`
      : checks
        ? `${checks} ${checks === 1 ? "request needs" : "requests need"} GitHub checks`
        : `${publish} approved ${publish === 1 ? "request is" : "requests are"} waiting to publish`;
  const detail = checks
    ? "The sandbox finished preparing a patch, and independent checks haven’t started yet. Open a request to preview the patch, or trigger the workflow on main (no automatic dispatcher has claimed it)."
    : "An approved change is waiting for the publish workflow to push it to main. Approvals expire after 10 minutes.";
  return `<section class="dispatch-banner" aria-label="Workflow action needed">
    <div class="dispatch-copy"><strong>${heading}</strong><p>${detail}</p></div>
    <div class="dispatch-actions">
      <a class="button primary" target="_blank" rel="noreferrer" href="${workflow}">Run S3 feedback on GitHub${icon("external")}</a>
      <div class="cmd"><code>${dispatchCommand}</code><button type="button" class="ghost" data-copy-text="${dispatchCommand}" aria-label="Copy workflow command" title="Copy command">${icon("copy")}</button></div>
    </div>
  </section>`;
}

function table(rows: InboxRow[], selected: string) {
  const counts = { open: 0, review: 0, closed: 0, tests: 0 };
  for (const row of rows) counts[group(row)]++;
  counts.open += counts.review;
  const current = rows.find((row) => row.ref === selected);
  const start = current
    ? group(current)
    : rows.length && rows.length === counts.tests
      ? "tests"
      : "open";
  return `<header class="bar"><div class="wrap">${brand}<span class="crumb">/</span>Maintainers
      <form method="post" action="/review/logout"><button class="ghost">${icon("exit")}Sign out</button></form>
    </div></header>
    <main class="wrap" id="inbox" data-start="${start}">
      <div class="title"><h1>Feedback</h1><span class="period">Last 7 days</span>
      <a class="button refresh" href="/review" aria-label="Refresh feedback" title="Refresh feedback">${icon("refresh")}<span>Refresh</span></a></div>
      <nav aria-label="Feedback views">${Object.entries(sections)
        .map(
          ([key, label]) =>
            `<button data-section="${key}" aria-pressed="${start === key}">${label}<span>${counts[key as keyof typeof counts]}</span></button>`,
        )
        .join("")}</nav>
      <div class="tools">
        <label class="search">${icon("search")}<input type="search" aria-label="Search feedback" placeholder="Search feedback" title="Search requests, usernames, run IDs, or commits" autocomplete="off"></label>
        <label class="filter"><select aria-label="Filter by platform"><option value="">All platforms</option>
        ${Object.entries(platforms)
          .map(([name, label]) => `<option value="${name}">${label}</option>`)
          .join("")}</select>${icon("down")}</label>
      </div>
      <p class="test-info" hidden>${icon("test")}Deployment checks can’t publish to main.</p>
      ${dispatchBanner(rows)}
      <div class="list"><table aria-label="Feedback requests">
        <thead><tr><th scope="col">Request</th><th scope="col">Status</th><th scope="col">Platform</th>
        <th scope="col" aria-sort="descending"><button id="sort">Updated ${icon("arrow")}</button></th><th aria-label="Open"></th></tr></thead>
        <tbody>${rows.map(tableRow).join("")}</tbody>
      </table>
      <div class="empty" hidden>${icon("inbox")}<h2></h2><p></p><button id="reset">Clear filters</button></div>
      </div>
      <footer><span role="status" id="count"></span><div class="pager" hidden><button id="prev">Previous</button><button id="next">Next</button></div></footer>
    </main>`;
}

const link = (url: string, label: string) =>
  `<a class="out" target="_blank" rel="noreferrer" href="${url}">${label}${icon("external")}</a>`;

function diff(patch: string, verified = true) {
  let added = 0;
  let removed = 0;
  // Only collapse Git's complete, matching header. Lookalike lines inside a hunk are code.
  const lines = patch
    .replace(
      /^diff --git a\/(\S+) b\/\1\nindex [\da-f]+\.\.[\da-f]+ 100644\n--- a\/\1\n\+\+\+ b\/\1$/gm,
      "diff --git $1",
    )
    .trimEnd()
    .split("\n")
    .map((line) => {
      let kind = "";
      if (line.startsWith("diff --git ")) {
        kind = "file";
        line = line.slice("diff --git ".length);
      } else if (line.startsWith("@@")) kind = "hunk";
      else if (line.startsWith("+")) {
        kind = "add";
        added++;
      } else if (line.startsWith("-")) {
        kind = "remove";
        removed++;
      }
      const content = escape(line);
      return `<span class="${kind}">${kind === "file" ? content.replaceAll("/", "/<wbr>") : content}</span>`;
    });
  const title = verified ? "Proposed changes" : "Sandbox patch (not yet checked)";
  return `<details${verified ? " open" : ""} class="diff"><summary>${icon("next")}${title} <span class="added">+${added}</span><span class="removed">−${removed}</span></summary>
    <pre tabindex="0" aria-label="Code diff"><code>${lines.join("\n")}</code></pre></details>`;
}

function pipeline(job: Job) {
  const stepStates: ReadonlyArray<["done" | "active" | "waiting" | "stopped" | "todo", string]> =
    (() => {
      const s = job.status;
      if (s === "queued" || s === "working") {
        return [
          [s === "working" ? "active" : "waiting", "1. Sandbox fix"],
          ["todo", "2. GitHub checks"],
          ["todo", "3. Review"],
          ["todo", "4. On main"],
        ];
      }
      if (s === "verifying") {
        return [
          ["done", "1. Sandbox fix"],
          [job.lease ? "active" : "waiting", "2. GitHub checks"],
          ["todo", "3. Review"],
          ["todo", "4. On main"],
        ];
      }
      if (s === "review") {
        return [
          ["done", "1. Sandbox fix"],
          ["done", "2. GitHub checks"],
          ["waiting", "3. Review"],
          ["todo", "4. On main"],
        ];
      }
      if (s === "publishing") {
        return [
          ["done", "1. Sandbox fix"],
          ["done", "2. GitHub checks"],
          ["done", "3. Review"],
          [job.lease ? "active" : "waiting", "4. On main"],
        ];
      }
      if (s === "published") {
        return [
          ["done", "1. Sandbox fix"],
          ["done", "2. GitHub checks"],
          ["done", "3. Review"],
          ["done", "4. On main"],
        ];
      }
      const sandboxDone =
        !!job.run && (!!job.patch || !!job.verifiedRun || s === "declined" || s === "stale");
      const checksDone = !!job.verifiedRun;
      return [
        [sandboxDone ? "done" : "stopped", "1. Sandbox fix"],
        [checksDone ? "done" : sandboxDone ? "stopped" : "todo", "2. GitHub checks"],
        [s === "declined" ? "stopped" : checksDone ? "stopped" : "todo", "3. Review"],
        ["todo", "4. On main"],
      ];
    })();
  return `<ol class="steps" aria-label="Request progress">${stepStates
    .map(([state, label]) => `<li class="step ${state}">${label}</li>`)
    .join("")}</ol>`;
}

function nextStep(job: Job, test: boolean) {
  if (job.status === "verifying" && !job.lease) {
    return `<div class="next-step">
      <h4>Action needed: run independent checks</h4>
      <p>The private sandbox prepared a patch, but it can’t be approved until the <b>S3 feedback</b> GitHub Actions workflow builds and verifies it into a candidate commit. No automatic dispatcher (<code>T3CODE_FEEDBACK_DISPATCH=1</code>) has claimed it yet.</p>
      <div class="next-actions">
        <a class="button primary" target="_blank" rel="noreferrer" href="${workflow}">Run S3 feedback on GitHub${icon("external")}</a>
        <div class="cmd"><code>${dispatchCommand}</code><button type="button" class="ghost" data-copy-text="${dispatchCommand}" aria-label="Copy workflow command" title="Copy command">${icon("copy")}</button></div>
      </div>
      <p class="sub">Run on branch <b>main</b> with the deployment check off. Once checks pass, this request moves to <b>Needs review</b> with Approve / Decline buttons.</p>
    </div>`;
  }
  if (job.status === "publishing" && !job.lease) {
    return `<div class="next-step">
      <h4>Action needed: run publish workflow</h4>
      <p>This verified commit is approved for <b>main</b> and waiting for the <b>S3 feedback</b> workflow to fast-forward push it. Approval expires after 10 minutes.</p>
      <div class="next-actions">
        <a class="button primary" target="_blank" rel="noreferrer" href="${workflow}">Run S3 feedback on GitHub${icon("external")}</a>
        <div class="cmd"><code>${dispatchCommand}</code><button type="button" class="ghost" data-copy-text="${dispatchCommand}" aria-label="Copy workflow command" title="Copy command">${icon("copy")}</button></div>
      </div>
    </div>`;
  }
  if (job.status === "review" && !test) {
    return `<div class="next-step ready">
      <h4>Ready for your decision</h4>
      <p>Independent checks passed on <code>${(job.commitId ?? "").slice(0, 12)}</code>. Inspect the diff below, then click <b>Approve for main</b> or <b>Decline</b>.</p>
    </div>`;
  }
  return "";
}

function decisions(job: Job, csrf: string, test: boolean) {
  if (job.status !== "review" || !job.commitId || !job.verifiedRun || !job.run) return "";
  return `<div class="actions">
    <button type="button" data-action="decline">${test ? "Dismiss test" : "Decline"}</button>
    <button type="button" class="primary" data-action="${test ? "preview" : "publish"}">${icon(test ? "test" : "check")}${test ? "Preview approval" : "Approve for main"}</button>
    </div>
    <dialog class="confirm" aria-labelledby="confirmation-title">
     <form method="post" action="/review/${job.run}">
      <input type="hidden" name="csrf" value="${csrf}"><input type="hidden" name="commit" value="${job.commitId}">
      <h2 id="confirmation-title"></h2>
      <div data-choice="decline" hidden><p>${test ? "This closes the deployment test without publishing it." : "This closes the request and discards the proposed change. This decision is final."}</p></div>
      <div data-choice="approve" hidden>
        <p>${test ? "This is a deployment test. You can inspect the approval, but it can’t change main." : "The workflow can publish only this verified commit, and only if main still matches its base. Approval expires in ten minutes."}</p>
        <div class="revision">${icon("branch")}<strong>main</strong><span>←</span><code>${job.commitId.slice(0, 12)}</code></div>
      </div>
      <div class="buttons"><button type="button" data-back>Back</button>
      <button type="submit" name="decision" value="decline" class="danger" hidden>${test ? "Dismiss test" : "Decline change"}</button>
      ${test ? '<button type="button" data-preview class="primary" hidden>Done</button>' : '<button type="submit" name="decision" value="publish" class="primary" hidden>Confirm approval</button>'}</div>
     </form>
    </dialog>`;
}

function panelContent(job: Job, csrf: string, summary: string, username: string | null) {
  const test = job.account === smokeAccount;
  const waiting = job.status === "verifying" || job.status === "publishing";
  const checked = !!(job.commitId && job.verifiedRun);
  const title = test ? "Deployment test" : "Feedback request";
  const ref = job.run ?? job.id;
  const writeup = escape(summary).replace(/\x60([^\x60\n]+)\x60/g, "<code>$1</code>");
  return `<div class="panel-head"><h2 id="panel-title">${title}</h2><code>${ref.slice(0, 8)}</code>
     <button type="button" class="ghost" data-copy aria-label="Copy link" title="Copy link">${icon("copy")}</button>
     <a class="button ghost" href="/review" data-close aria-label="Close request">${icon("close")}</a></div>
    <div class="scroll">
      <div class="meta">${badge(job.status, test, !!job.lease)}${platform(job.platform)}${time(job.created)}</div>
      <div class="submission">
        <h3 class="request" dir="auto">${feedbackText(job.text, test)}</h3>
        ${test ? "" : `<p class="author">${username ? "Submitted by " + submitter(username) : "Submitter name unavailable"}</p>`}
      </div>
      ${pipeline(job)}
      ${test ? `<p class="notice">${icon("test")}Deployment check. This change cannot be published.</p>` : ""}
      ${nextStep(job, test)}
      ${summary ? `<div class="writeup"><h4>Sandbox summary</h4><p dir="auto">${writeup}</p></div>` : ""}
      <div class="progress"><p>${escape(job.note)}</p>
        ${job.lease ? link(`${github}/actions/runs/${job.lease}`, "View running workflow") : ""}
        ${job.verifiedRun ? link(`${github}/actions/runs/${job.verifiedRun}`, "View independent checks") : ""}
        ${job.status === "published" && job.commitId ? link(`${github}/commit/${job.commitId}`, "View commit") : ""}
      </div>
      ${waiting || job.status === "working" || job.status === "queued" ? `<a class="button" href="/review/${ref}">${icon("refresh")}Refresh status</a>` : ""}
      ${job.patch ? diff(job.patch, checked) : ""}
      <details class="details"><summary>${icon("next")}Technical details</summary><dl>
        <dt>Repository</dt><dd>${repo}</dd>
        <dt>Submitted</dt><dd>${time(job.created)}</dd>
        <dt>Updated</dt><dd>${time(job.updated)}</dd>
        <dt>Base revision</dt><dd><code>${job.base}</code></dd>
        ${job.commitId ? `<dt>Candidate</dt><dd><code>${job.commitId}</code></dd>` : ""}
        ${job.run ? `<dt>Sandbox run</dt><dd><code>${job.run}</code></dd>` : ""}
      </dl>
      ${job.patch ? `<details><summary>${icon("next")}Full patch</summary><pre tabindex="0"><code>${escape(job.patch)}</code></pre></details>` : ""}
      </details>
    </div>
    ${decisions(job, csrf, test)}
    <span role="status" class="toast" hidden></span>`;
}

export function inboxPage(
  rows: InboxRow[],
  job: Job | null,
  csrf: string,
  options: { panel?: boolean; missing?: boolean; summary?: string; username?: string | null } = {},
) {
  const content = job
    ? panelContent(job, csrf, options.summary ?? "", options.username ?? null)
    : "";
  if (options.panel && job)
    return new Response(content, { headers: { ...pageHeaders, "x-feedback-panel": "1" } });
  const missing = options.missing
    ? '<p class="wrap missing" role="alert">This request has expired or is unavailable. You can still browse the inbox.</p>'
    : "";
  return page(
    `${missing}${table(rows, job?.run ?? job?.id ?? "")}
    <dialog id="request" aria-labelledby="panel-title"${job ? " data-active" : ""}>${content}</dialog>`,
    options.missing ? 404 : 200,
  );
}
