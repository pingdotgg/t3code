import type { OrchestrationV2ThreadShell, ProjectId, ServerSettings } from "@t3tools/contracts";
import { isBotLaneThreadId, parseBranchIssueUrl } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

export type TriageMatchThread = Pick<
  OrchestrationV2ThreadShell,
  | "id"
  | "projectId"
  | "title"
  | "branch"
  | "issues"
  | "updatedAt"
  | "deletedAt"
  | "archivedAt"
  | "settledOverride"
  | "settledAt"
  | "lineage"
  | "workflowRun"
  | "delegatedFrom"
>;

export interface TriageIssueInput {
  readonly title: string;
  readonly body?: string | null;
  readonly url: string;
  readonly key?: string;
  readonly displayKey?: string;
  readonly tracker?: string;
  readonly host?: string;
  readonly scope?: string;
}

export interface ActiveThreadMatch<T extends TriageMatchThread = TriageMatchThread> {
  readonly thread: T;
  readonly reason: string;
  readonly strongIssueRefMatch: boolean;
}

const CJK_STOPWORDS = new Set([
  "优化",
  "修复",
  "问题",
  "缺陷",
  "需求",
  "功能",
  "支持",
  "新增",
  "修改",
  "调整",
  "开发",
  "测试",
  "页面",
  "内容",
  "处理",
  "异常",
  "报错",
  "无法",
  "失败",
  "导出",
  "列表",
  "查询",
  "数据",
  "配置",
  "权限",
  "菜单",
  "按钮",
  "接口",
  "弹窗",
  "详情",
  "状态",
  "管理",
  "系统",
  "相关",
  "进行",
  "使用",
  "显示",
  "展示",
  "增加",
  "实现",
  "方式",
  "方法",
  "需要",
  "可以",
  "一个",
  "这个",
  "我们",
  "用户",
  "页面内容",
]);

const SORTED_CJK_STOPWORDS = [...CJK_STOPWORDS].toSorted(
  (left, right) => right.length - left.length,
);

const ASCII_STOPWORDS = new Set([
  "feat",
  "fix",
  "chore",
  "refactor",
  "wip",
  "mvp",
  "dev",
  "test",
  "main",
  "master",
  "origin",
  "update",
  "add",
  "bug",
  "issue",
  "issues",
  "excel",
  "export",
  "list",
  "page",
  "api",
  "ui",
  "fe",
  "be",
  "ios",
  "android",
  "doc",
  "docs",
  "ci",
  "qa",
  "perf",
  "style",
  "the",
  "and",
  "for",
  "with",
  "from",
  "into",
  "src",
  "app",
  "apps",
  "web",
  "server",
  "client",
  "package",
  "packages",
  "types",
  "type",
  "index",
  "file",
  "files",
]);

const MATCH_SCORE_THRESHOLD = 8;
const MATCH_SCORE_MARGIN = 4;
const MAX_ACTIVE_THREADS = 15;
const MAX_ISSUE_BODY_SCAN_CHARS = 4_000;

/** A URL that compares equal across trackers' spellings and local delivery records. */
export function canonicalizeIssueUrl(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return trimmed;
  const parsed = parseBranchIssueUrl(trimmed);
  if (parsed !== null) return parsed.url;
  try {
    const url = new URL(trimmed);
    const pathname = url.pathname.replace(/\/+$/u, "");
    return `${url.protocol.toLowerCase()}//${url.host.toLowerCase()}${pathname}${url.search}`;
  } catch {
    return trimmed.replace(/#.*$/u, "").replace(/\/+$/u, "");
  }
}

const isNonDefaultBranch = (branch: string | null): boolean => {
  if (branch === null) return false;
  const normalized = branch.trim().toLowerCase();
  return normalized.length > 0 && normalized !== "main" && normalized !== "master";
};

const isSettledThread = (
  shell: Pick<TriageMatchThread, "settledOverride" | "settledAt">,
): boolean =>
  shell.settledOverride === "settled" ||
  (shell.settledOverride !== "active" && shell.settledAt !== null);

export type ReusableThreadRejectionReason =
  | "deleted"
  | "archived"
  | "settled"
  | "bot_thread"
  | "not_top_level"
  | "bot_project"
  | "project_out_of_scope";

export interface ReusableThreadOptions {
  readonly candidateProjectIds?: ReadonlySet<ProjectId>;
  readonly botProjectIds?: ReadonlySet<ProjectId>;
}

/**
 * Shared eligibility check for reusing an existing thread. Every surface (candidate listing,
 * persisted inbox validation, and the continue action) uses the same rules so they never drift.
 */
export function reusableThreadRejectionReason(
  shell: TriageMatchThread,
  settings: Pick<ServerSettings, "botThreadId">,
  options: ReusableThreadOptions = {},
): ReusableThreadRejectionReason | null {
  if (shell.deletedAt !== null) return "deleted";
  if (shell.archivedAt !== null) return "archived";
  if (isSettledThread(shell)) return "settled";
  if (settings.botThreadId !== null && shell.id === settings.botThreadId) return "bot_thread";
  if (isBotLaneThreadId(shell.id)) return "bot_thread";
  if (
    shell.lineage.relationshipToParent === "subagent" ||
    shell.lineage.sideChat === true ||
    shell.lineage.workflowStep === true
  ) {
    return "not_top_level";
  }
  if (shell.workflowRun !== undefined || shell.delegatedFrom !== undefined) return "not_top_level";
  if (options.botProjectIds?.has(shell.projectId) === true) return "bot_project";
  if (
    options.candidateProjectIds !== undefined &&
    !options.candidateProjectIds.has(shell.projectId)
  ) {
    return "project_out_of_scope";
  }
  return null;
}

export function isReusableActiveThread(
  shell: TriageMatchThread,
  settings: Pick<ServerSettings, "botThreadId">,
  candidateProjectIds: ReadonlySet<ProjectId>,
  botProjectIds: ReadonlySet<ProjectId>,
): boolean {
  return (
    reusableThreadRejectionReason(shell, settings, { candidateProjectIds, botProjectIds }) === null
  );
}

export function reusableActiveThreads<T extends TriageMatchThread>(
  shells: ReadonlyArray<T>,
  settings: Pick<ServerSettings, "botThreadId">,
  candidateProjectIds: ReadonlySet<ProjectId>,
  botProjectIds: ReadonlySet<ProjectId>,
): ReadonlyArray<T> {
  return shells
    .filter((shell) => isReusableActiveThread(shell, settings, candidateProjectIds, botProjectIds))
    .toSorted(
      (left, right) =>
        DateTime.toEpochMillis(right.updatedAt) - DateTime.toEpochMillis(left.updatedAt) ||
        left.id.localeCompare(right.id),
    )
    .slice(0, MAX_ACTIVE_THREADS);
}

function textContainsToken(textLower: string, rawToken: string): boolean {
  const token = rawToken.trim().toLowerCase();
  if (token.length === 0) return false;
  if (token.includes("://")) return textLower.includes(token);
  const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(^|[^a-z0-9])${escaped}(?![a-z0-9])`, "iu").test(textLower);
}

function isAsciiTag(value: string): boolean {
  return /^[\x00-\x7f]+$/u.test(value);
}

function extractModuleTags(title: string): ReadonlyArray<string> {
  const tags: string[] = [];
  for (const match of title.matchAll(/(?:【|\[|「)([^】\]」]{1,40})(?:】|\]|」)/gu)) {
    const tag = (match[1] ?? "").trim().replace(/\s+/gu, " ");
    if (tag.length < 2) continue;
    if (ASCII_STOPWORDS.has(tag.toLowerCase())) continue;
    if (isGenericCjkTerm(tag)) continue;
    tags.push(tag);
  }
  return [...new Set(tags)];
}

function isGenericCjkTerm(term: string): boolean {
  if (term.length < 2) return true;
  if (CJK_STOPWORDS.has(term)) return true;
  let rest = term;
  for (const stop of SORTED_CJK_STOPWORDS) {
    rest = rest.replaceAll(stop, "");
  }
  return rest.length < 2;
}

function cjkRuns(value: string): ReadonlyArray<string> {
  return [...value.matchAll(/\p{Script=Han}{2,}/gu)].map((match) => match[0]);
}

/** Maximal meaningful CJK terms shared between the thread corpus and the issue text. */
function sharedCjkTerms(threadText: string, issueText: string): ReadonlyArray<string> {
  const issueRuns = cjkRuns(issueText);
  if (issueRuns.length === 0) return [];
  const issueCombined = issueRuns.join("\u0000");
  const candidates = new Set<string>();
  for (const run of cjkRuns(threadText)) {
    for (let start = 0; start < run.length; start += 1) {
      for (let length = 2; length <= 8 && start + length <= run.length; length += 1) {
        const slice = run.slice(start, start + length);
        if (!issueCombined.includes(slice)) continue;
        if (isGenericCjkTerm(slice)) continue;
        candidates.add(slice);
      }
    }
  }
  return [...candidates]
    .toSorted((left, right) => right.length - left.length || left.localeCompare(right))
    .filter(
      (term, _index, sorted) =>
        !sorted.some(
          (other) => other !== term && other.length >= term.length && other.includes(term),
        ),
    );
}

function asciiTokens(value: string): ReadonlyArray<string> {
  const tokens = new Set<string>();
  const add = (raw: string) => {
    const token = raw.toLowerCase();
    if (token.length < 3) return;
    if (ASCII_STOPWORDS.has(token)) return;
    if (/^[0-9]+$/u.test(token)) return;
    tokens.add(token);
  };
  for (const match of value.matchAll(/[a-z0-9][a-z0-9_-]*/giu)) {
    const whole = match[0].toLowerCase();
    add(whole);
    for (const part of whole.split(/[-_]+/u)) add(part);
  }
  return [...tokens];
}

function branchTokens(branch: string | null): ReadonlyArray<string> {
  if (!isNonDefaultBranch(branch) || branch === null) return [];
  const tokens: string[] = [];
  for (const token of asciiTokens(branch)) tokens.push(token);
  return [...new Set(tokens)];
}

interface ScoredThread<T extends TriageMatchThread> {
  readonly thread: T;
  readonly score: number;
  readonly strongIssueRefMatch: boolean;
  readonly reason: string;
}

interface IssueIdentityFields {
  readonly tracker?: string | undefined;
  readonly host?: string | undefined;
  readonly scope?: string | undefined;
}

/** Key/displayKey matches require the same tracker, host, and scope (case-insensitive). */
function sameIssueIdentity(
  issue: Pick<TriageIssueInput, "tracker" | "host" | "scope">,
  link: IssueIdentityFields,
): boolean {
  if (issue.tracker !== undefined) {
    if (
      link.tracker === undefined ||
      issue.tracker.trim().toLowerCase() !== link.tracker.trim().toLowerCase()
    ) {
      return false;
    }
  }
  if (issue.host !== undefined) {
    if (
      link.host === undefined ||
      issue.host.trim().toLowerCase() !== link.host.trim().toLowerCase()
    ) {
      return false;
    }
  }
  if (issue.scope !== undefined) {
    if (
      link.scope === undefined ||
      issue.scope.trim().toLowerCase() !== link.scope.trim().toLowerCase()
    ) {
      return false;
    }
  }
  return true;
}

function linkedIssueMatches(
  issue: TriageIssueInput,
  link: NonNullable<OrchestrationV2ThreadShell["issues"]>[number],
): boolean {
  if (
    issue.url.trim().length > 0 &&
    canonicalizeIssueUrl(issue.url) === canonicalizeIssueUrl(link.url)
  ) {
    return true;
  }
  if (!sameIssueIdentity(issue, link)) return false;
  if (
    issue.key !== undefined &&
    issue.key.trim().length > 0 &&
    issue.key.trim() === link.key.trim()
  ) {
    return true;
  }
  if (
    issue.displayKey !== undefined &&
    issue.displayKey.trim().length > 0 &&
    issue.displayKey.trim() === link.displayKey.trim()
  ) {
    return true;
  }
  return false;
}

/**
 * A reference in free text is only a strong link match when it names a structured key (with a
 * non-numeric prefix) or a long numeric issue id; short numbers such as `500` or `#1` collide with
 * ordinary prose, HTTP status codes, and list markers.
 */
function isStrongBodyReference(identifier: string): boolean {
  const trimmed = identifier.trim();
  if (trimmed.length === 0) return false;
  if (/^\d+$/u.test(trimmed)) return trimmed.length >= 6;
  if (/^#\d+$/u.test(trimmed)) return trimmed.slice(1).length >= 6;
  return /[a-z]/iu.test(trimmed);
}

function extractCandidateUrls(text: string): ReadonlyArray<string> {
  const urls: string[] = [];
  for (const match of text.matchAll(/https?:\/\/[^\s<>"'`]+/giu)) {
    const cleaned = match[0].replace(/[),.;\]}，。；）】]+$/u, "");
    if (cleaned.length > 0) urls.push(cleaned);
  }
  return urls;
}

function scoreThread<T extends TriageMatchThread>(
  issue: TriageIssueInput,
  thread: T,
): ScoredThread<T> {
  const body = (issue.body ?? "").slice(0, MAX_ISSUE_BODY_SCAN_CHARS);
  const rawIssueText = `${issue.title}\n${body}`;
  const issueText = rawIssueText.toLowerCase();
  const issueCanonicalUrls = new Set(
    extractCandidateUrls(rawIssueText)
      .map(canonicalizeIssueUrl)
      .filter((url) => url.length > 0),
  );
  const linked = thread.issues ?? [];
  for (const link of linked) {
    if (linkedIssueMatches(issue, link)) {
      return {
        thread,
        score: 100,
        strongIssueRefMatch: true,
        reason: `Matches linked issue ${link.displayKey || link.key}`,
      };
    }
    const linkUrl = canonicalizeIssueUrl(link.url);
    if (linkUrl.length > 0 && issueCanonicalUrls.has(linkUrl)) {
      return {
        thread,
        score: 100,
        strongIssueRefMatch: true,
        reason: `Issue references linked issue ${link.displayKey || link.key}`,
      };
    }
    if (!sameIssueIdentity(issue, link)) continue;
    for (const identifier of [link.displayKey, link.key]) {
      const trimmed = identifier.trim();
      if (!isStrongBodyReference(trimmed)) continue;
      if (!textContainsToken(issueText, trimmed)) continue;
      return {
        thread,
        score: 100,
        strongIssueRefMatch: true,
        reason: `Issue references linked issue ${trimmed}`,
      };
    }
  }

  let score = 0;
  const reasons: string[] = [];
  const titleCorpus = [thread.title, ...linked.map((link) => link.title)].join("\n").toLowerCase();
  const corpusForTopics = [
    thread.title,
    thread.branch ?? "",
    ...linked.map((link) => link.title),
  ].join("\n");

  const tags = extractModuleTags(issue.title);
  for (const tag of tags) {
    const matched = isAsciiTag(tag)
      ? textContainsToken(titleCorpus, tag)
      : titleCorpus.includes(tag.toLowerCase());
    if (matched) {
      score += 12;
      reasons.push(`module ${tag}`);
    }
  }

  const cjkTerms = sharedCjkTerms(corpusForTopics, issueText);
  for (const term of cjkTerms) {
    score += Math.min(term.length, 6) * 2;
    reasons.push(term);
  }

  const issueTokens = new Set(asciiTokens(issueText));
  const threadTitleTokens = new Set(
    asciiTokens([thread.title, ...linked.map((link) => link.title)].join("\n")),
  );
  const threadBranchTokens = new Set(branchTokens(thread.branch));
  let branchMatched = false;
  for (const token of issueTokens) {
    const inTitle = threadTitleTokens.has(token);
    const inBranch = threadBranchTokens.has(token);
    if (!inTitle && !inBranch) continue;
    if (inBranch) branchMatched = true;
    score += inTitle ? 2 : 2.5;
    reasons.push(token);
  }
  if (branchMatched && reasons.length > 0) score += 0.5;

  return {
    thread,
    score,
    strongIssueRefMatch: false,
    reason: reasons.length > 0 ? `Shares ${reasons.slice(0, 4).join(", ")}` : "",
  };
}

export function matchActiveThreadForIssue<T extends TriageMatchThread>(
  issue: TriageIssueInput,
  threads: ReadonlyArray<T>,
): ActiveThreadMatch<T> | null {
  if (threads.length === 0) return null;
  const scored = threads
    .map((thread) => scoreThread(issue, thread))
    .toSorted(
      (left, right) =>
        right.score - left.score ||
        DateTime.toEpochMillis(right.thread.updatedAt) -
          DateTime.toEpochMillis(left.thread.updatedAt) ||
        left.thread.id.localeCompare(right.thread.id),
    );
  const top = scored[0];
  if (top === undefined) return null;
  if (top.strongIssueRefMatch) {
    return { thread: top.thread, reason: top.reason, strongIssueRefMatch: true };
  }
  const strongTop = scored.find((entry) => entry.strongIssueRefMatch);
  if (strongTop !== undefined) {
    return { thread: strongTop.thread, reason: strongTop.reason, strongIssueRefMatch: true };
  }
  const second = scored[1];
  if (top.score < MATCH_SCORE_THRESHOLD) return null;
  if (second !== undefined && top.score - second.score < MATCH_SCORE_MARGIN) return null;
  return {
    thread: top.thread,
    reason: top.reason.slice(0, 200),
    strongIssueRefMatch: false,
  };
}
