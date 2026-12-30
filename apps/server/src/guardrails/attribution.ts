import { bounded, excerpt } from "./evidence.ts";
import { categories, type Category, type TraceInput, type TraceResult } from "./schemas.ts";

type Cause = (typeof TraceResult.Type.causes)[number];
type Surface = Cause["surface"];
export interface Turn {
  threadId: string;
  messageId: string;
  text: string;
  reviewer: boolean;
}

const terms: Record<typeof Category.Type, string[]> = {
  code_police_test: ["guard", "test", "assert", "readfile", "object.keys", "enforce"],
  fail_closed_trap: [
    "refuse",
    "unavailable",
    "truncated",
    "fail closed",
    "partial",
    "503",
    "reject",
  ],
  unasked_friction: [
    "viewas",
    "idempoten",
    "reason",
    "managerid",
    "approval",
    "pii",
    "admin",
    "read-only",
    "mandatory",
    "outbound",
  ],
  blind_logging: ["log", "error.message", "redact", "omit", "sensitive"],
  silent_suppression: ["threshold", "stale", "age limit", "expiry", "cutoff", "score", "suppress"],
};
const imperative =
  /\b(?:never|always|must|refuse|require[sd]?|every|mandatory|only|needs?|shall)\b/i;
const checklist =
  /\b(?:check|verify|ensure|review|audit|require|flag|reject|consider|guard|validate|block|must)\b|[-*]\s+\[[ x]\]/i;
const defensive =
  /\b(?:secur|defen[sc]|edge.case|fail.closed|privacy|saniti[sz]|sensitive|validation|error handling|auth(?:orization|entication))/i;
const balance =
  /over[- ]?engineer|un(?:asked|requested|necessary)|avoid (?:extra|speculative)|scope creep|yagni|anti.guardrail|overly defensive|out.of.scope/i;

function provenance(turn: Turn, line: string): Cause["provenance"] {
  if (
    /agents\.md|claude\.md|instructions? (?:say|require)|per (?:the )?(?:policy|rules)/i.test(line)
  )
    return "instruction_triggered";
  if (
    /follow(?:ing|ed)? (?:the )?(?:existing|pattern)|cop(?:y|ied)|precedent|mirror(?:ed|ing)? |like (?:the )?existing/i.test(
      line,
    )
  )
    return "precedent_copied";
  if (
    /review(?:er)? (?:asked|wants|requires|requested|flagged)/i.test(line) ||
    (turn.reviewer &&
      /(?:add|must|should|need|missing|blocker|require|please|fix|reject)/i.test(line))
  )
    return "reviewer_demanded";
  if (
    !turn.reviewer &&
    /\b(?:I|we)\b.{0,40}\b(?:add|added|introduced|decided|implemented|enforced|will require|included)\b/i.test(
      line,
    )
  )
    return "author_invented";
  return undefined;
}

export function instructionPaths(paths: readonly string[]) {
  const dirs = new Set([""]);
  for (const path of paths) {
    const parts = path.split("/");
    for (let i = 1; i < parts.length; i++) dirs.add(parts.slice(0, i).join("/") + "/");
  }
  return new Set(
    [...dirs].flatMap((dir) =>
      ["AGENTS.md", "CLAUDE.md", ".cursorrules", ".github/copilot-instructions.md"].map(
        (name) => dir + name,
      ),
    ),
  );
}

const fixes: Record<Surface, string> = {
  instructions: "Scope mandatory clauses to the operations they protect.",
  review_skill: "Pair defensive review checks with a request and scope check.",
  thread_history: "Ask delegates to distinguish blockers from optional changes.",
  repo_precedent: "Grandfather existing files and lint new mechanical violations.",
};

export function trace(
  input: typeof TraceInput.Type,
  docs: Map<string, string>,
  instructions: Set<string>,
  turns: Turn[],
  precedents: readonly {
    path: string;
    line: number;
    title: string;
    text: string;
    category: typeof Category.Type;
  }[],
) {
  const focus = input.categories?.length ? input.categories : categories;
  const words = [...new Set(focus.flatMap((c) => terms[c]))];
  const extra = (input.keywords ?? []).map((w) => w.toLowerCase());
  const score = (text: string) => {
    const lower = text.toLowerCase();
    return (
      words.filter((w) => lower.includes(w)).length +
      extra.filter((w) => lower.includes(w)).length * 4
    );
  };
  const rows: Cause[] = [];
  const surfacesScanned: Surface[] = ["instructions", "review_skill", "repo_precedent"];
  if (input.threadIds?.length) surfacesScanned.push("thread_history");
  for (const [path, content] of docs) {
    const instruction = instructions.has(path);
    if (
      !instruction &&
      (balance.test(content) ||
        !(
          /review|audit/i.test(path) ||
          /^(?:#+|name:|description:).*\b(?:review|audit|reviewer)\b/im.test(content) ||
          input.skillPaths?.includes(path)
        ))
    )
      continue;
    for (const [i, text] of content.split("\n").entries()) {
      const overlap = score(text);
      if (instruction) {
        if (
          !imperative.test(text) ||
          (!overlap && (input.keywords?.length || input.categories?.length))
        )
          continue;
        const nested = path.includes("/") && !path.startsWith(".github/");
        rows.push({
          surface: "instructions",
          path,
          line: i + 1,
          excerpt: excerpt(text, input.detail),
          score: overlap + (nested ? 4 : 0),
          reason: "Broad directive. Verify its scope against the request.",
        });
      } else if (checklist.test(text) && defensive.test(text)) {
        rows.push({
          surface: "review_skill",
          path,
          line: i + 1,
          excerpt: excerpt(text, input.detail),
          score: overlap + 2,
          reason: "Defensive checklist without an explicit scope check.",
        });
        break;
      }
    }
  }
  for (const turn of turns) {
    for (const [i, text] of turn.text.split("\n").entries()) {
      const overlap = score(text);
      if (!overlap) continue;
      const tag = provenance(turn, text);
      if (tag)
        rows.push({
          surface: "thread_history",
          path: "message/" + turn.messageId,
          threadId: turn.threadId,
          line: i + 1,
          excerpt: excerpt(text, input.detail),
          provenance: tag,
          score: overlap + 5,
          reason: "Possible origin inferred from agent wording. Verify against the parent request.",
        });
    }
  }
  for (const item of precedents) {
    if (!focus.includes(item.category)) continue;
    rows.push({
      surface: "repo_precedent",
      path: item.path,
      line: item.line,
      excerpt: excerpt(item.text, input.detail),
      reason: item.title,
      score: score(item.path + " " + item.text) + 2,
    });
  }
  rows.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path, "en") || a.line - b.line);
  const groups = surfacesScanned.map((s) => rows.filter((r) => r.surface === s));
  const summaryBySurface = Object.fromEntries(
    surfacesScanned.map((s, i) => [s, groups[i]!.length]),
  );
  // Interleave ranked evidence so a long instruction file cannot crowd out other surfaces.
  const ranked: Cause[] = [];
  for (let i = 0; ranked.length < rows.length && ranked.length < 100; i++) {
    for (const group of groups) if (group[i]) ranked.push(group[i]!);
  }
  const causes = bounded(ranked, input.maxCauses ?? 30, input.detail === "full" ? 54000 : 20000);
  return {
    surfacesScanned,
    summaryBySurface,
    causes,
    truncated: causes.length < rows.length,
    recommendedFixLayers: surfacesScanned.filter((s) => summaryBySurface[s]).map((s) => fixes[s]),
  };
}
