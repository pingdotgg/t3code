import type { IssuePlanSummary, IssueState } from "@t3tools/contracts";

export const ISSUE_WORKFLOW_STAGES = ["idea", "discussing", "ready", "doing", "done"] as const;
export type IssueWorkflowStage = (typeof ISSUE_WORKFLOW_STAGES)[number];

export const OPEN_ISSUE_WORKFLOW_STAGES = ["idea", "discussing", "ready", "doing"] as const;
export type OpenIssueWorkflowStage = (typeof OPEN_ISSUE_WORKFLOW_STAGES)[number];

export const WORKFLOW_STAGE_LABELS: Record<OpenIssueWorkflowStage, string> = {
  idea: "status::idea",
  discussing: "status::discussing",
  ready: "status::ready",
  doing: "status::doing",
};

const WORKFLOW_STATUS_LABEL_PREFIX = "status::";

const STAGE_LABEL_ALIASES: Readonly<Record<string, OpenIssueWorkflowStage>> = {
  "status::idea": "idea",
  "status::backlog": "idea",
  "status::triage": "idea",
  "status::discussing": "discussing",
  "status::clarifying": "discussing",
  "status::needs-discussion": "discussing",
  "needs-discussion": "discussing",
  "status::ready": "ready",
  "status::todo": "ready",
  "status::doing": "doing",
  "status::in-progress": "doing",
  "status::wip": "doing",
  "status::review": "doing",
  "status::in-review": "doing",
};

const HIDDEN_STAGE_LABELS = new Set([
  "status::idea",
  "status::backlog",
  "status::triage",
  "status::discussing",
  "status::clarifying",
  "status::needs-discussion",
  "needs-discussion",
  "status::ready",
  "status::todo",
  "status::doing",
  "status::in-progress",
  "status::wip",
]);

export function unresolvedOpenQuestions(plan?: IssuePlanSummary): number {
  if (!plan) return 0;
  return Math.max(0, plan.openQuestionsTotal - plan.openQuestionsResolved);
}

export function resolveIssueWorkflowStage(issue: {
  readonly state: Pick<IssueState, "category">;
  readonly labels: ReadonlyArray<{ readonly name: string }>;
  readonly plan?: IssuePlanSummary | undefined;
}): IssueWorkflowStage {
  if (issue.state.category === "closed") return "done";
  for (const label of issue.labels) {
    const mapped = STAGE_LABEL_ALIASES[label.name.trim().toLowerCase()];
    if (mapped !== undefined) return mapped;
  }
  if (unresolvedOpenQuestions(issue.plan) > 0) return "discussing";
  return "idea";
}

export function issueNeedsClarification(issue: {
  readonly state: Pick<IssueState, "category">;
  readonly labels: ReadonlyArray<{ readonly name: string }>;
  readonly plan?: IssuePlanSummary | undefined;
}): boolean {
  if (issue.state.category === "closed") return false;
  if (unresolvedOpenQuestions(issue.plan) > 0) return true;
  const stage = resolveIssueWorkflowStage(issue);
  return stage === "idea" || stage === "discussing";
}

/** Replaces workflow `status::*` labels while keeping all user-defined labels intact. */
export function labelsForWorkflowStage(
  existingLabels: ReadonlyArray<string>,
  nextStage: IssueWorkflowStage,
): ReadonlyArray<string> {
  const kept = existingLabels.filter((label) => {
    const lower = label.trim().toLowerCase();
    if (lower === "needs-discussion") return false;
    if (lower.startsWith(WORKFLOW_STATUS_LABEL_PREFIX)) {
      return lower === "status::canceled" && nextStage === "done";
    }
    return true;
  });
  if (nextStage === "done") return kept;
  return [...kept, WORKFLOW_STAGE_LABELS[nextStage]];
}

/** Labels worth showing as chips on cards; hides redundant stage labels except `status::review`. */
export function visibleIssueLabels<T extends { readonly name: string }>(
  labels: ReadonlyArray<T>,
): ReadonlyArray<T> {
  return labels.filter((label) => !HIDDEN_STAGE_LABELS.has(label.name.trim().toLowerCase()));
}

interface ParsedIssueChecklistItem {
  readonly lineIndex: number;
  readonly text: string;
  readonly checked: boolean;
}

interface ParsedIssueDependency {
  readonly ref: string;
  readonly lineIndex: number;
  readonly rawLine: string;
  readonly reason: string | null;
}

interface ParsedIssuePlan {
  readonly openQuestions: ReadonlyArray<ParsedIssueChecklistItem>;
  readonly tasks: ReadonlyArray<ParsedIssueChecklistItem>;
  readonly dependencies: ReadonlyArray<ParsedIssueDependency>;
  readonly summary: IssuePlanSummary;
}

type PlanSectionKind = "none" | "questions" | "tasks" | "dependencies" | "other";

const QUESTIONS_HEADING_RE =
  /(?:open\s+questions?|questions?|to\s+discuss|待讨论|待确认|未决问题|待澄清|讨论点)/i;
const TASKS_HEADING_RE =
  /(?:tasks?|subtasks?|todo|checklist|acceptance(?:\s+criteria)?|任务|任务拆解|子任务|验收|验收标准)/i;
const DEPENDENCIES_HEADING_RE =
  /(?:dependencies|dependency|blockers?|blocked\s+by|depends\s+on|依赖|前置依赖|阻塞)/i;

const INLINE_DEP_HINT_RE =
  /(?:\bblocked\s+by\b|\bdepends\s+on\b|\brequires\b|阻塞于|依赖于|前置依赖)/i;

const CHECKBOX_LINE_RE = /^(\s*[-*+]\s+)\[([ xX])\](?:\s+(.*))?$/;
const FENCE_RE = /^\s*(```|~~~)/;

function classifyHeading(headingText: string): PlanSectionKind {
  const clean = headingText.replace(/#+\s*$/, "").trim();
  if (QUESTIONS_HEADING_RE.test(clean)) return "questions";
  if (DEPENDENCIES_HEADING_RE.test(clean)) return "dependencies";
  if (TASKS_HEADING_RE.test(clean)) return "tasks";
  return "other";
}

function extractIssueRefsFromLine(line: string): ReadonlyArray<string> {
  const found: Array<string> = [];
  const seen = new Set<string>();
  const add = (ref: string) => {
    const trimmed = ref.trim();
    const key = trimmed.toLowerCase();
    if (!trimmed || seen.has(key)) return;
    seen.add(key);
    found.push(trimmed);
  };

  // Strip full issue URLs after extracting `owner/repo#N` so their trailing number isn't double-matched.
  let remaining = line.replace(
    /https?:\/\/[^\s)]+?\/([A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+?)(?:\/-)?\/(?:issues|work_items)\/(\d+)\b[^\s)]*/gi,
    (_match, scope: string, num: string) => {
      add(`${scope}#${num}`);
      return " ";
    },
  );

  // Scoped refs like `owner/repo#12` or `group/sub/project#12`.
  remaining = remaining.replace(
    /\b([A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+)#(\d+)\b/g,
    (_match, scope: string, num: string) => {
      add(`${scope}#${num}`);
      return " ";
    },
  );

  // Same-repo short numeric refs like `#12`.
  for (const match of remaining.matchAll(/(?:^|[^\w/])#(\d+)(?!\d)/g)) {
    if (match[1]) add(`#${match[1]}`);
  }

  // Linear/Jira/Rush alias keys like `ENG-12`, `MMA-18`.
  for (const match of remaining.matchAll(/(?:^|[^\w/-])([A-Z][A-Z0-9]{1,9}-\d+)(?!\w)/g)) {
    if (match[1]) add(match[1]);
  }

  return found;
}

function extractBlockerReason(line: string, ref: string): string | null {
  const stripped = line
    .replace(/^\s*[-*+]\s+/, "")
    .replace(/^(?:blocked\s+by|depends\s+on|阻塞于|依赖)\s*:?\s*/i, "")
    .replace(ref, "")
    .replace(/^\s*(?:[:—–-]|->)\s*/, "")
    .trim();
  return stripped.length > 0 ? stripped : null;
}

export function parseIssuePlan(body: string | null | undefined): ParsedIssuePlan {
  const text = body ?? "";
  const lines = text.split(/\r?\n/);
  const openQuestions: Array<ParsedIssueChecklistItem> = [];
  const tasks: Array<ParsedIssueChecklistItem> = [];
  const dependencies: Array<ParsedIssueDependency> = [];
  const seenDeps = new Set<string>();

  let section: PlanSectionKind = "none";
  let fence: string | null = null;
  let inHtmlComment = false;

  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i] ?? "";
    const fenceMatch = FENCE_RE.exec(rawLine);
    if (fenceMatch) {
      const marker = fenceMatch[1] ?? "```";
      if (fence === null) fence = marker;
      else if (fence === marker) fence = null;
      continue;
    }
    if (fence !== null) continue;

    if (inHtmlComment) {
      if (rawLine.includes("-->")) inHtmlComment = false;
      continue;
    }
    if (rawLine.includes("<!--") && !rawLine.includes("-->")) {
      inHtmlComment = true;
      continue;
    }
    const line = rawLine.replace(/<!--[\s\S]*?-->/g, "");

    const headingMatch = /^#{1,6}\s+(.+)$/.exec(line.trim());
    if (headingMatch) {
      section = classifyHeading(headingMatch[1] ?? "");
      continue;
    }

    const checkboxMatch = CHECKBOX_LINE_RE.exec(line);
    if (checkboxMatch) {
      const checked = (checkboxMatch[2] ?? " ").toLowerCase() === "x";
      const itemText = (checkboxMatch[3] ?? "").trim();
      if (itemText.length > 0) {
        if (section === "questions") {
          openQuestions.push({ lineIndex: i, text: itemText, checked });
        } else if (section !== "dependencies") {
          tasks.push({ lineIndex: i, text: itemText, checked });
        }
      }
    }

    if (section === "dependencies" || INLINE_DEP_HINT_RE.test(line)) {
      const refs = extractIssueRefsFromLine(line);
      for (const ref of refs) {
        const dedupeKey = ref.toLowerCase();
        if (seenDeps.has(dedupeKey) || dependencies.length >= 50) continue;
        seenDeps.add(dedupeKey);
        dependencies.push({
          ref,
          lineIndex: i,
          rawLine,
          reason: extractBlockerReason(line, ref),
        });
      }
    }
  }

  const summary: IssuePlanSummary = {
    openQuestionsTotal: openQuestions.length,
    openQuestionsResolved: openQuestions.filter((item) => item.checked).length,
    tasksTotal: tasks.length,
    tasksDone: tasks.filter((item) => item.checked).length,
    blockedBy: dependencies.map((dep) => dep.ref),
  };

  return { openQuestions, tasks, dependencies, summary };
}

/** Returns undefined when the body carries no planning signals, keeping list wire payloads small. */
export function summarizeIssuePlan(body: string | null | undefined): IssuePlanSummary | undefined {
  if (!body || body.trim().length === 0) return undefined;
  const { summary } = parseIssuePlan(body);
  if (
    summary.openQuestionsTotal === 0 &&
    summary.tasksTotal === 0 &&
    summary.blockedBy.length === 0
  ) {
    return undefined;
  }
  return summary;
}

function detectEol(text: string): string {
  return text.includes("\r\n") ? "\r\n" : "\n";
}

function findSectionRange(
  lines: ReadonlyArray<string>,
  target: Exclude<PlanSectionKind, "none" | "other">,
): { readonly headingIndex: number; readonly endIndex: number } | null {
  let fence: string | null = null;
  let headingIndex = -1;
  let headingLevel = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    const fenceMatch = FENCE_RE.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[1] ?? "```";
      if (fence === null) fence = marker;
      else if (fence === marker) fence = null;
      continue;
    }
    if (fence !== null) continue;

    const match = /^(#{1,6})\s+(.+)$/.exec(line.trim());
    if (!match) continue;
    const level = (match[1] ?? "##").length;
    if (headingIndex >= 0) {
      if (level <= headingLevel) return { headingIndex, endIndex: i };
      continue;
    }
    if (classifyHeading(match[2] ?? "") === target) {
      headingIndex = i;
      headingLevel = level;
    }
  }

  return headingIndex >= 0 ? { headingIndex, endIndex: lines.length } : null;
}

function insertLineInSection(
  body: string,
  target: Exclude<PlanSectionKind, "none" | "other">,
  defaultHeading: string,
  entryLine: string,
): string {
  const eol = detectEol(body);
  const trimmedEnd = body.replace(/\s+$/, "");
  if (trimmedEnd.length === 0) {
    return `${defaultHeading}${eol}${entryLine}`;
  }
  const lines = trimmedEnd.split(/\r?\n/);
  const range = findSectionRange(lines, target);
  if (range === null) {
    return `${trimmedEnd}${eol}${eol}${defaultHeading}${eol}${entryLine}`;
  }
  let insertAt = range.endIndex;
  while (insertAt > range.headingIndex + 1 && (lines[insertAt - 1] ?? "").trim().length === 0) {
    insertAt--;
  }
  const next = [...lines.slice(0, insertAt), entryLine, ...lines.slice(insertAt)];
  return next.join(eol);
}

/** Flips `- [ ]` ↔ `- [x]` at an exact line index parsed by `parseIssuePlan`. */
export function toggleIssuePlanCheckbox(body: string, lineIndex: number): string {
  const eol = detectEol(body);
  const lines = body.split(/\r?\n/);
  const current = lines[lineIndex];
  if (current === undefined) return body;
  const match = CHECKBOX_LINE_RE.exec(current);
  if (!match) return body;
  const nextMark = (match[2] ?? " ").toLowerCase() === "x" ? " " : "x";
  const prefix = match[1] ?? "- ";
  const rest = match[3] ?? "";
  lines[lineIndex] = rest.length > 0 ? `${prefix}[${nextMark}] ${rest}` : `${prefix}[${nextMark}]`;
  return lines.join(eol);
}

export function appendIssuePlanItem(body: string, kind: "question" | "task", text: string): string {
  const clean = text.trim().replace(/\r?\n+/g, " ");
  if (clean.length === 0) return body;
  return insertLineInSection(
    body,
    kind === "question" ? "questions" : "tasks",
    kind === "question" ? "## Open Questions" : "## Tasks",
    `- [ ] ${clean}`,
  );
}

function refVariants(ref: string, issueScope?: string): ReadonlySet<string> {
  const lower = ref.trim().toLowerCase();
  const variants = new Set<string>([lower]);
  if (issueScope) {
    const scopePrefix = `${issueScope.trim().toLowerCase()}#`;
    if (lower.startsWith(scopePrefix)) {
      variants.add(`#${lower.slice(scopePrefix.length)}`);
    } else if (/^#\d+$/.test(lower)) {
      variants.add(`${scopePrefix}${lower.slice(1)}`);
    }
  }
  return variants;
}

export function addIssueBlocker(
  body: string,
  blockerRef: string,
  options?: { readonly reason?: string; readonly issueScope?: string },
): string {
  const cleanRef = blockerRef.trim();
  if (cleanRef.length === 0) return body;
  const wanted = refVariants(cleanRef, options?.issueScope);
  const existing = parseIssuePlan(body).dependencies;
  if (existing.some((dep) => wanted.has(dep.ref.toLowerCase()))) return body;
  const cleanReason = options?.reason?.trim().replace(/\r?\n+/g, " ");
  const entry = cleanReason
    ? `- Blocked by ${cleanRef}: ${cleanReason}`
    : `- Blocked by ${cleanRef}`;
  return insertLineInSection(body, "dependencies", "## Dependencies", entry);
}

export function removeIssueBlocker(body: string, blockerRef: string, issueScope?: string): string {
  const wanted = refVariants(blockerRef, issueScope);
  const eol = detectEol(body);
  const lines = body.split(/\r?\n/);
  const parsed = parseIssuePlan(body);
  const removeIndices = new Set(
    parsed.dependencies
      .filter((dep) => wanted.has(dep.ref.toLowerCase()))
      .map((dep) => dep.lineIndex),
  );
  if (removeIndices.size === 0) return body;

  const remaining = lines.filter((_line, index) => !removeIndices.has(index));
  // Drop an empty `## Dependencies` section if the removed line was its last item.
  const depRange = findSectionRange(remaining, "dependencies");
  if (depRange !== null) {
    const contentLines = remaining
      .slice(depRange.headingIndex + 1, depRange.endIndex)
      .filter((line) => line.trim().length > 0);
    if (contentLines.length === 0) {
      let start = depRange.headingIndex;
      while (start > 0 && (remaining[start - 1] ?? "").trim().length === 0) start--;
      const pruned = [...remaining.slice(0, start), ...remaining.slice(depRange.endIndex)];
      return pruned.join(eol).replace(/\s+$/, "");
    }
  }
  return remaining.join(eol).replace(/\s+$/, "");
}

export function buildIssuePlanBody(input: {
  readonly description?: string;
  readonly openQuestions?: ReadonlyArray<string>;
  readonly tasks?: ReadonlyArray<string>;
  readonly blockedBy?: ReadonlyArray<string>;
}): string {
  const sections: Array<string> = [];
  const description = input.description?.trim() ?? "";
  if (description.length > 0) sections.push(description);

  const questions = (input.openQuestions ?? []).map((q) => q.trim()).filter(Boolean);
  if (questions.length > 0) {
    sections.push(`## Open Questions\n${questions.map((q) => `- [ ] ${q}`).join("\n")}`);
  }

  const tasks = (input.tasks ?? []).map((t) => t.trim()).filter(Boolean);
  if (tasks.length > 0) {
    sections.push(`## Tasks\n${tasks.map((t) => `- [ ] ${t}`).join("\n")}`);
  }

  const blockers = (input.blockedBy ?? []).map((b) => b.trim()).filter(Boolean);
  if (blockers.length > 0) {
    sections.push(`## Dependencies\n${blockers.map((b) => `- Blocked by ${b}`).join("\n")}`);
  }

  return sections.join("\n\n");
}

interface IssueGraphInput {
  readonly id: string;
  readonly scope: string;
  readonly key: string;
  readonly displayKey: string;
  readonly state: Pick<IssueState, "category">;
  readonly labels: ReadonlyArray<{ readonly name: string }>;
  readonly plan?: IssuePlanSummary | undefined;
}

export type IssueReadiness = "done" | "active" | "ready" | "blocked";

export interface IssueGraphNode {
  readonly id: string;
  readonly stage: IssueWorkflowStage;
  readonly layer: number;
  readonly readiness: IssueReadiness;
  readonly unlocks: number;
  readonly depth: number;
  readonly critical: boolean;
  readonly openBlockerIds: ReadonlyArray<string>;
  readonly resolvedBlockerIds: ReadonlyArray<string>;
  readonly unresolvedBlockers: ReadonlyArray<string>;
}

export interface IssueGraphEdge {
  readonly from: string;
  readonly to: string;
  readonly active: boolean;
  readonly critical: boolean;
  readonly crossScope: boolean;
}

export interface IssueDependencyGraph {
  readonly nodes: ReadonlyArray<IssueGraphNode>;
  readonly nodeById: ReadonlyMap<string, IssueGraphNode>;
  readonly edges: ReadonlyArray<IssueGraphEdge>;
  readonly criticalPath: ReadonlyArray<string>;
  readonly cycles: ReadonlyArray<ReadonlyArray<string>>;
}

export function formatBlockerRef(
  blocker: Pick<IssueGraphInput, "scope" | "key" | "displayKey">,
  targetScope: string,
): string {
  if (blocker.scope.toLowerCase() === targetScope.toLowerCase()) {
    return blocker.displayKey;
  }
  if (/^\d+$/.test(blocker.key)) {
    return `${blocker.scope}#${blocker.key}`;
  }
  return blocker.displayKey;
}

function resolveBlockerId(
  rawRef: string,
  issue: IssueGraphInput,
  byScopeKey: ReadonlyMap<string, string>,
  byDisplayKey: ReadonlyMap<string, ReadonlyArray<string>>,
): string | null {
  const ref = rawRef.trim();
  const scopedMatch = /^([A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+)#(\d+)$/.exec(ref);
  if (scopedMatch) {
    const scope = (scopedMatch[1] ?? "").toLowerCase();
    const key = scopedMatch[2] ?? "";
    return byScopeKey.get(`${scope}#${key}`) ?? null;
  }
  const shortMatch = /^#(\d+)$/.exec(ref);
  if (shortMatch) {
    const key = shortMatch[1] ?? "";
    return byScopeKey.get(`${issue.scope.toLowerCase()}#${key}`) ?? null;
  }
  const matches = byDisplayKey.get(ref.toLowerCase()) ?? [];
  if (matches.length === 1) return matches[0] ?? null;
  const sameScope = byScopeKey.get(`${issue.scope.toLowerCase()}#${ref.toLowerCase()}`);
  return sameScope ?? null;
}

function stronglyConnected(
  ids: ReadonlyArray<string>,
  succs: ReadonlyMap<string, ReadonlyArray<string>>,
): ReadonlyArray<ReadonlyArray<string>> {
  let index = 0;
  const stack: Array<string> = [];
  const onStack = new Set<string>();
  const idx = new Map<string, number>();
  const low = new Map<string, number>();
  const components: Array<ReadonlyArray<string>> = [];

  const visit = (v: string) => {
    idx.set(v, index);
    low.set(v, index);
    index++;
    stack.push(v);
    onStack.add(v);

    for (const w of succs.get(v) ?? []) {
      if (!idx.has(w)) {
        visit(w);
        low.set(v, Math.min(low.get(v)!, low.get(w)!));
      } else if (onStack.has(w)) {
        low.set(v, Math.min(low.get(v)!, idx.get(w)!));
      }
    }

    if (low.get(v) === idx.get(v)) {
      const comp: Array<string> = [];
      for (;;) {
        const w = stack.pop()!;
        onStack.delete(w);
        comp.push(w);
        if (w === v) break;
      }
      components.push(comp);
    }
  };

  for (const id of ids) {
    if (!idx.has(id)) visit(id);
  }
  return components;
}

function topoOrder(
  ids: ReadonlyArray<string>,
  preds: ReadonlyMap<string, ReadonlyArray<string>>,
  inCycle: ReadonlySet<string>,
): ReadonlyArray<string> {
  const remaining = new Map<string, number>();
  const next = new Map<string, Array<string>>();
  for (const id of ids) {
    next.set(id, []);
    const ps = (preds.get(id) ?? []).filter((p) => !(inCycle.has(p) && inCycle.has(id)));
    remaining.set(id, ps.length);
  }
  for (const id of ids) {
    for (const p of preds.get(id) ?? []) {
      if (inCycle.has(p) && inCycle.has(id)) continue;
      next.get(p)?.push(id);
    }
  }
  const queue = ids.filter((id) => (remaining.get(id) ?? 0) === 0);
  const out: Array<string> = [];
  while (queue.length > 0) {
    const current = queue.shift()!;
    out.push(current);
    for (const succ of next.get(current) ?? []) {
      const count = (remaining.get(succ) ?? 1) - 1;
      remaining.set(succ, count);
      if (count === 0) queue.push(succ);
    }
  }
  for (const id of ids) {
    if (!out.includes(id)) out.push(id);
  }
  return out;
}

export function buildIssueDependencyGraph(
  issues: ReadonlyArray<IssueGraphInput>,
): IssueDependencyGraph {
  const byId = new Map(issues.map((issue) => [issue.id, issue] as const));
  const byScopeKey = new Map<string, string>();
  const byDisplayKey = new Map<string, Array<string>>();
  for (const issue of issues) {
    byScopeKey.set(`${issue.scope.toLowerCase()}#${issue.key.toLowerCase()}`, issue.id);
    const dk = issue.displayKey.toLowerCase();
    const list = byDisplayKey.get(dk);
    if (list) list.push(issue.id);
    else byDisplayKey.set(dk, [issue.id]);
  }

  const isOpen = (id: string) => byId.get(id)?.state.category !== "closed";

  const preds = new Map<string, Array<string>>();
  const succs = new Map<string, Array<string>>();
  const resolvedBlockersById = new Map<string, Array<string>>();
  const unresolvedById = new Map<string, Array<string>>();
  const edges: Array<{
    from: string;
    to: string;
    active: boolean;
    critical: boolean;
    crossScope: boolean;
  }> = [];

  for (const issue of issues) {
    preds.set(issue.id, []);
    succs.set(issue.id, []);
    resolvedBlockersById.set(issue.id, []);
    unresolvedById.set(issue.id, []);
  }

  for (const issue of issues) {
    const seenPreds = new Set<string>();
    for (const rawRef of issue.plan?.blockedBy ?? []) {
      const blockerId = resolveBlockerId(rawRef, issue, byScopeKey, byDisplayKey);
      if (blockerId === null) {
        unresolvedById.get(issue.id)!.push(rawRef);
        continue;
      }
      if (blockerId === issue.id || seenPreds.has(blockerId)) continue;
      seenPreds.add(blockerId);
      preds.get(issue.id)!.push(blockerId);
      succs.get(blockerId)!.push(issue.id);
      resolvedBlockersById.get(issue.id)!.push(blockerId);
      edges.push({
        from: blockerId,
        to: issue.id,
        active: isOpen(blockerId),
        critical: false,
        crossScope: byId.get(blockerId)!.scope.toLowerCase() !== issue.scope.toLowerCase(),
      });
    }
  }

  const ids = issues.map((issue) => issue.id);
  const cycles = stronglyConnected(ids, succs).filter((comp) => comp.length > 1);
  const inCycle = new Set(cycles.flat());
  const order = topoOrder(ids, preds, inCycle);

  const layer = new Map<string, number>();
  const depth = new Map<string, number>();
  const via = new Map<string, string | undefined>();

  for (const id of order) {
    const ps = (preds.get(id) ?? []).filter((p) => layer.has(p));
    layer.set(id, ps.length > 0 ? Math.max(...ps.map((p) => layer.get(p)!)) + 1 : 0);
    if (!isOpen(id)) {
      depth.set(id, 0);
      continue;
    }
    let best = 0;
    let bestVia: string | undefined;
    for (const p of ps) {
      const d = depth.get(p) ?? 0;
      if (d > best) {
        best = d;
        bestVia = p;
      }
    }
    depth.set(id, best + 1);
    via.set(id, bestVia);
  }

  let tail: string | undefined;
  for (const id of order) {
    if (!isOpen(id)) continue;
    if (!tail || (depth.get(id) ?? 0) > (depth.get(tail) ?? 0)) tail = id;
  }
  const criticalPath: Array<string> = [];
  for (let cur = tail; cur; cur = via.get(cur)) criticalPath.unshift(cur);
  const criticalSet = new Set(criticalPath.length > 1 ? criticalPath : []);
  for (let k = 1; k < criticalPath.length; k++) {
    const edge = edges.find((e) => e.from === criticalPath[k - 1] && e.to === criticalPath[k]);
    if (edge) edge.critical = true;
  }

  const countUnlocks = (start: string): number => {
    const visited = new Set<string>();
    const stack = [...(succs.get(start) ?? [])];
    while (stack.length > 0) {
      const cur = stack.pop()!;
      if (visited.has(cur) || cur === start) continue;
      visited.add(cur);
      for (const nextId of succs.get(cur) ?? []) stack.push(nextId);
    }
    return [...visited].filter(isOpen).length;
  };

  const nodes: Array<IssueGraphNode> = issues.map((issue) => {
    const stage = resolveIssueWorkflowStage(issue);
    const resolvedBlockerIds = resolvedBlockersById.get(issue.id) ?? [];
    const openBlockerIds = resolvedBlockerIds.filter(isOpen);
    const readiness: IssueReadiness =
      issue.state.category === "closed"
        ? "done"
        : openBlockerIds.length > 0
          ? "blocked"
          : stage === "doing"
            ? "active"
            : "ready";
    return {
      id: issue.id,
      stage,
      layer: layer.get(issue.id) ?? 0,
      readiness,
      unlocks: countUnlocks(issue.id),
      depth: depth.get(issue.id) ?? 0,
      critical: criticalSet.has(issue.id),
      openBlockerIds,
      resolvedBlockerIds,
      unresolvedBlockers: unresolvedById.get(issue.id) ?? [],
    };
  });

  const nodeById = new Map(nodes.map((node) => [node.id, node] as const));
  return { nodes, nodeById, edges, criticalPath, cycles };
}

/** True when adding `blockerId -> blockedId` would create a cycle. */
export function wouldCreateDependencyCycle(
  graph: Pick<IssueDependencyGraph, "edges">,
  blockerId: string,
  blockedId: string,
): boolean {
  if (blockerId === blockedId) return true;
  const visited = new Set<string>();
  const stack = [blockedId];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (cur === blockerId) return true;
    if (visited.has(cur)) continue;
    visited.add(cur);
    for (const edge of graph.edges) {
      if (edge.from === cur) stack.push(edge.to);
    }
  }
  return false;
}

/** Transitive upstream blockers and downstream dependents of `id`. */
export function dependencyNeighborhood(
  graph: Pick<IssueDependencyGraph, "edges">,
  id: string,
): { readonly up: ReadonlySet<string>; readonly down: ReadonlySet<string> } {
  const walk = (dir: "up" | "down") => {
    const visited = new Set<string>();
    const stack = [id];
    while (stack.length > 0) {
      const cur = stack.pop()!;
      for (const edge of graph.edges) {
        const next =
          dir === "up" ? (edge.to === cur ? edge.from : null) : edge.from === cur ? edge.to : null;
        if (next && next !== id && !visited.has(next)) {
          visited.add(next);
          stack.push(next);
        }
      }
    }
    return visited;
  };
  return { up: walk("up"), down: walk("down") };
}
