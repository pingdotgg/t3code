import { DEFAULT_USAGE_DISPLAY_SETTINGS, type DesktopMenuBarSummary } from "@t3tools/contracts";

const escapeHtml = (value: string) =>
  value.replace(/[&<>"']/g, (character) => {
    switch (character) {
      case "&":
        return "&amp;";
      case "<":
        return "&lt;";
      case ">":
        return "&gt;";
      case '"':
        return "&quot;";
      default:
        return "&#39;";
    }
  });

const PANEL_ACTIONS = new Set([
  "open-app",
  "open-usage",
  "open-scheduled-tasks",
  "open-usage-settings",
]);

/** The menu action a panel link path asks for; a thread link keeps its encoded target after `:`. */
export function menuBarPanelAction(pathname: string): string | null {
  const thread = /^\/open-thread\/([^/]+)\/([^/]+)$/.exec(pathname);
  if (thread) return `open-thread:${thread[1]}/${thread[2]}`;
  const name = pathname.slice(1);
  return PANEL_ACTIONS.has(name) ? name : null;
}

type MenuBarProject = NonNullable<DesktopMenuBarSummary["projects"]>[number];
type MenuBarProjectStatus = MenuBarProject["status"];

export const menuBarProjectKey = (project: MenuBarProject) =>
  `${project.environment ?? ""}\u0000${project.name}`;

/** Projects whose agents finished since the dropdown was last opened. */
export function nextUnseenFinished(
  previous: ReadonlyMap<string, MenuBarProjectStatus>,
  unseen: ReadonlySet<string>,
  projects: readonly MenuBarProject[],
): Set<string> {
  const next = new Set<string>();
  for (const project of projects) {
    const key = menuBarProjectKey(project);
    const before = previous.get(key);
    const finished = project.status === "completed" || project.status === "failed";
    if (finished && (unseen.has(key) || before === "working" || before === "attention")) {
      next.add(key);
    }
  }
  return next;
}

export function menuBarTitle(projects: readonly MenuBarProject[], unseenFinished: number) {
  const needs = projects.filter((project) => project.status === "attention").length;
  const working = projects.filter((project) => project.status === "working").length;
  const parts = [
    needs ? `${needs} ${needs === 1 ? "needs" : "need"} you` : null,
    unseenFinished ? `${unseenFinished} done` : null,
    !needs && !unseenFinished && working ? `${working} working` : null,
  ].filter((part) => part !== null);
  return parts.length ? `T3 Code · ${parts.join(" · ")}` : "T3 Code";
}

type MenuBarItem = DesktopMenuBarSummary["items"][number];

const SIZES = {
  compact: { body: 12, small: 11, title: 14, pad: 9, gap: 7 },
  comfortable: { body: 13, small: 12, title: 15, pad: 11, gap: 8 },
  large: { body: 14, small: 13, title: 16, pad: 12, gap: 10 },
} as const;

export const MENU_BAR_PANEL_WIDTHS = { compact: 320, comfortable: 360, large: 400 } as const;

const percent = (item: MenuBarItem) => Math.max(0, Math.min(100, item.usedPercent ?? 0));
const shortReset = (reset: string | undefined) =>
  reset === undefined ? "" : reset.replace(/^Resets in /, "");

function limitRow(item: MenuBarItem) {
  const used = percent(item);
  const level = used >= 90 ? "high" : used >= 75 ? "mid" : "low";
  const title = [item.label, item.reset, item.detail].filter(Boolean).join(" · ");
  return `<div class="limit" data-level="${level}"${title ? ` title="${escapeHtml(title)}"` : ""}><span class="limit-label">${escapeHtml(item.label)}</span><span class="bar" role="meter" aria-label="${escapeHtml(item.label)} usage" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${Math.round(used)}"><span style="width:${used}%"></span></span><strong class="pct">${Math.round(used)}%</strong><span class="reset">${escapeHtml(shortReset(item.reset))}</span></div>`;
}

function limitsSection(items: readonly MenuBarItem[]) {
  if (items.length === 0) return '<p class="empty">No provider limits available</p>';
  const groups = new Map<string, MenuBarItem[]>();
  for (const item of items) {
    const key = item.group ?? item.label;
    groups.set(key, [...(groups.get(key) ?? []), item]);
  }
  return `<a class="card limits" href="https://t3-menu.invalid/${items[0]!.action}">${[...groups]
    .map(
      ([name, rows]) =>
        `<div class="provider">${rows[0]!.group ? `<div class="provider-name">${escapeHtml(name)}</div>` : ""}${rows.map(limitRow).join("")}</div>`,
    )
    .join("")}</a>`;
}

function projectsSection(projects: readonly MenuBarProject[], newlyFinished: ReadonlySet<string>) {
  if (projects.length === 0) return '<p class="empty">Nothing running</p>';
  const environments = new Set(projects.map((project) => project.environment ?? ""));
  return `<div class="card list">${projects
    .map((project) => {
      const isNew = newlyFinished.has(menuBarProjectKey(project));
      const sub = [project.label, project.detail].filter(Boolean).join(" · ");
      const where = environments.size > 1 && project.environment ? project.environment : "";
      const href = project.target
        ? `open-thread/${encodeURIComponent(project.target.environmentId)}/${encodeURIComponent(project.target.threadId)}`
        : "open-app";
      return `<a class="project" href="https://t3-menu.invalid/${escapeHtml(href)}" data-status="${project.status}"${isNew ? ' data-new="true"' : ""}${project.environment ? ` title="${escapeHtml(project.environment)}"` : ""}><span class="status-dot"></span><span class="project-main"><span class="project-top"><strong>${escapeHtml(project.name)}</strong>${isNew ? '<span class="new">New</span>' : ""}${project.duration ? `<span class="duration">${escapeHtml(project.duration)}</span>` : ""}</span><span class="sub">${escapeHtml(sub)}</span>${where ? `<span class="where">${escapeHtml(where)}</span>` : ""}</span></a>`;
    })
    .join("")}</div>`;
}

export function menuBarPanelHtml(
  summary: DesktopMenuBarSummary,
  newlyFinished: ReadonlySet<string> = new Set(),
) {
  const display = summary.display ?? DEFAULT_USAGE_DISPLAY_SETTINGS;
  const size = SIZES[display.menuSize];
  const sectionOf = (item: MenuBarItem) =>
    item.section ??
    (item.usedPercent !== undefined
      ? "limits"
      : item.action === "open-scheduled-tasks"
        ? "tasks"
        : "tokens");
  const visible = display.order.filter((section) => !display.hidden.includes(section));
  const limits = visible.includes("limits")
    ? limitsSection(summary.items.filter((item) => sectionOf(item) === "limits"))
    : "";
  const stats = visible
    .filter((section) => section !== "limits")
    .flatMap((section) => summary.items.filter((item) => sectionOf(item) === section))
    .map(
      (item) =>
        `<a class="stat" href="https://t3-menu.invalid/${item.action}"${item.detail ? ` title="${escapeHtml(item.detail)}"` : ""}><span class="stat-label">${escapeHtml(item.label)}</span>${item.value ? `<strong>${escapeHtml(item.value)}</strong>` : ""}</a>`,
    )
    .join("");
  const projectContent =
    summary.projects === undefined
      ? ""
      : `<section aria-label="Project progress"><h2>Projects</h2>${projectsSection(summary.projects, newlyFinished)}</section>`;
  const usageContent =
    limits || stats
      ? `<section aria-label="Usage"><h2>Usage</h2>${limits}${stats ? `<div class="card list stats">${stats}</div>` : ""}</section>`
      : "";
  return `<!doctype html>
<html lang="en" data-theme="${summary.theme ?? "system"}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<title>T3 Code usage</title>
<style>
* { box-sizing: border-box; }
:root { --pad: ${size.pad}px; --gap: ${size.gap}px; --body: ${size.body}px; --small: ${size.small}px; --title: ${size.title}px; color-scheme: light dark; --background: light-dark(#f6f6f7, #1c1c1e); --card: light-dark(#fff, #252527); --text: light-dark(#202124, #f5f5f7); --muted: light-dark(#6b7078, #9d9da5); --border: light-dark(#e4e5e8, #353538); --track: light-dark(#e6e7ea, #3a3a3e); --accent: light-dark(#5856d6, #a5a4ff); --warn: #d18b25; --bad: #d65353; --good: #389b69; }
html[data-theme="light"] { color-scheme: light; }
html[data-theme="dark"] { color-scheme: dark; }
body { margin: 0; padding: var(--pad); background: var(--background); color: var(--text); font: var(--body)/1.35 -apple-system, BlinkMacSystemFont, sans-serif; }
a { color: inherit; text-decoration: none; }
a:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
header { display: flex; align-items: center; gap: 6px; margin-bottom: var(--gap); }
h1 { margin: 0; font-size: var(--title); font-weight: 650; }
.environment { min-width: 0; flex: 1; color: var(--muted); font-size: var(--small); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.icon { flex-shrink: 0; color: var(--muted); font-size: var(--small); padding: 2px 4px; border-radius: 4px; }
.icon:hover { color: var(--text); background: var(--track); }
main { display: flex; flex-direction: column; gap: var(--gap); }
section { display: flex; flex-direction: column; gap: calc(var(--gap) * 0.75); }
h2 { margin: 0; color: var(--muted); font-size: var(--small); font-weight: 600; text-transform: uppercase; letter-spacing: 0.04em; }
.card { display: block; border: 1px solid var(--border); border-radius: 8px; background: var(--card); }
a.card:hover, .list > a:hover { border-color: var(--accent); }
.list { padding: 2px 0; }
.list > a { display: flex; border: 1px solid transparent; border-radius: 6px; margin: 0 2px; }
.list > a:hover { background: var(--track); }
.project { gap: 7px; align-items: baseline; padding: 5px calc(var(--pad) - 2px); }
.project-main { display: flex; flex-direction: column; min-width: 0; flex: 1; }
.project-top { display: flex; align-items: baseline; gap: 6px; }
.project-top strong { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 600; }
.duration { margin-left: auto; flex-shrink: 0; color: var(--muted); font-size: var(--small); font-variant-numeric: tabular-nums; }
.sub, .where { color: var(--muted); font-size: var(--small); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.status-dot { width: 6px; height: 6px; flex-shrink: 0; border-radius: 50%; background: var(--muted); transform: translateY(-1px); }
.project[data-status="working"] .status-dot { background: var(--accent); }
.project[data-status="attention"] .status-dot { background: var(--warn); }
.project[data-status="failed"] .status-dot { background: var(--bad); }
.project[data-status="completed"] .status-dot { background: var(--good); }
.project[data-status="attention"] .sub { color: var(--warn); }
.new { flex-shrink: 0; padding: 0 5px; border-radius: 999px; background: var(--good); color: #fff; font-size: 9px; font-weight: 600; line-height: 14px; }
.project[data-status="failed"] .new { background: var(--bad); }
.limits { padding: 0 var(--pad); }
.provider { padding: calc(var(--pad) - 3px) 0; }
.provider + .provider { border-top: 1px solid var(--border); }
.provider-name { font-weight: 600; margin-bottom: 2px; }
.limit { display: grid; grid-template-columns: 4em 1fr 2.8em 4.4em; align-items: center; gap: 6px; padding: 2px 0; }
.limit-label { color: var(--muted); font-size: var(--small); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.bar { display: block; height: 5px; border-radius: 5px; background: var(--track); overflow: hidden; }
.bar > span { display: block; height: 100%; border-radius: 5px; background: var(--accent); }
.limit[data-level="mid"] .bar > span { background: var(--warn); }
.limit[data-level="high"] .bar > span { background: var(--bad); }
.pct { text-align: right; font-weight: 650; font-variant-numeric: tabular-nums; }
.reset { color: var(--muted); font-size: var(--small); text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.stat { justify-content: space-between; align-items: baseline; gap: 8px; padding: 4px calc(var(--pad) - 2px); }
.stat-label { color: var(--muted); white-space: nowrap; }
.stat strong { min-width: 0; font-weight: 600; font-variant-numeric: tabular-nums; text-align: right; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.empty { margin: 0; padding: 4px 2px; color: var(--muted); font-size: var(--small); }
</style>
</head>
<body>
<header><h1>T3 Code</h1><span class="environment">${escapeHtml(summary.environmentLabel ?? "")}</span><a class="icon" aria-label="Usage display settings" title="Display settings" href="https://t3-menu.invalid/open-usage-settings">⚙</a><a class="icon" href="https://t3-menu.invalid/open-app" title="Open T3 Code">Open ↗</a></header>
<main>${projectContent}${usageContent}</main>
</body></html>`;
}
