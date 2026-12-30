import { bounded, excerpt, redact } from "./evidence.ts";
import { categories, type Category, type TraceInput, type TraceResult } from "./schemas.ts";

type Cause = (typeof TraceResult.Type.causes)[number];
type Surface = Cause["surface"];
export interface Turn {
  threadId: string;
  messageId: string;
  text: string;
  reviewer: boolean;
  observed?: boolean;
}

const terms: Record<typeof Category.Type, string[]> = {
  code_police_test: [
    "guardrail",
    "architecture",
    "readfile",
    "readfilesync",
    "object.keys",
    "source code",
    "assertions",
  ],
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
    "idempotency",
    "idempotencykey",
    "justification",
    "actorid",
    "actor",
    "trigger",
    "impersonation",
    "approval",
    "pii",
    "read-only",
    "mandatory",
    "outbound",
    "isolation",
    "privacy",
    "validator",
    "superadmin",
    "infraadmin",
  ],
  blind_logging: ["error.message", "redact", "omit", "sensitive", "never log"],
  silent_suppression: ["threshold", "stale", "age limit", "expiry", "cutoff", "score", "suppress"],
};
const permission = /\b(?:don['’]t need|do not need|no approval|not required|need not|optional)\b/i;
function clauses(content: string) {
  const lines = content.split("\n");
  const rows = [];
  for (let i = 0; i < lines.length; i++) {
    const line = i + 1;
    let text = lines[i]!;
    if (/^\s*(?:[-*+]|\d+\.)\s+/.test(text)) {
      while (i + 1 < lines.length && /^(?!\s*(?:#|[-+*]\s|\d+\.\s))\s*\S/.test(lines[i + 1]!))
        text += " " + lines[++i]!.trim();
    }
    rows.push({ line, text });
  }
  return rows;
}
const imperative =
  /\b(?:never|always|must|refuse|require[sd]?|every|mandatory|only|needs?|shall)\b/i;
const checklist =
  /\b(?:check|verify|ensure|review|audit|require|flag|reject|consider|guard|validate|block|must)\b|[-*]\s+\[[ x]\]/i;
const defensive =
  /\b(?:secur|defen[sc]|edge.case|fail.closed|privacy|saniti[sz]|sensitive|validation|error handling|auth(?:orization|entication))/i;
const balance =
  /over[- ]?engineer|un(?:asked|requested|necessary)|avoid (?:extra|speculative)|scope creep|yagni|anti.guardrail|overly defensive|out.of.scope/i;

function provenance(turn: Turn, line: string): Cause["provenance"] {
  if (turn.observed)
    return /(?:agents|claude|gemini|skill)\.md|\.cursor(?:rules|\/rules)|\.claude\/agents/i.test(
      line,
    )
      ? "instruction_triggered"
      : "precedent_copied";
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
      [
        "AGENTS.md",
        "GEMINI.md",
        "CLAUDE.md",
        ".cursorrules",
        ".github/copilot-instructions.md",
      ].map((name) => dir + name),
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
  const identifiers = (input.findingRefs ?? []).flatMap((f) => {
    const tokens = redact(f.excerpt ?? "").match(/\b[A-Za-z_$][\w$.-]{3,63}\b/g) ?? [];
    return [
      f.id,
      ...tokens.filter((t) => /[a-z][A-Z]|[._-]/.test(t) || words.includes(t.toLowerCase())),
    ];
  });
  const extra = new Set(
    [...(input.keywords ?? []), ...identifiers].map((w) => redact(w).toLowerCase()).slice(0, 128),
  );
  const patterns = [...new Set([...words, ...extra])].map((term) => ({
    term,
    re: new RegExp("(?<!\\w)" + term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "(?!\\w)", "i"),
  }));
  const match = (text: string) => {
    const matchedTerms = patterns
      .filter((p) => p.re.test(text))
      .map((p) => p.term)
      .slice(0, 12);
    return { matchedTerms, score: matchedTerms.reduce((n, t) => n + (extra.has(t) ? 4 : 1), 0) };
  };
  const rows: Cause[] = [];
  const surfacesScanned: Surface[] = ["instructions", "review_skill", "repo_precedent"];
  if (input.threadIds?.length) surfacesScanned.push("thread_history");
  for (const [path, content] of docs) {
    const instruction = instructions.has(path);
    const items = clauses(content);
    if (
      !instruction &&
      !(
        /review|audit/i.test(path) ||
        /^(?:#+|name:|description:).*\b(?:review|audit|reviewer)\b/im.test(content) ||
        input.skillPaths?.includes(path)
      )
    )
      continue;
    for (const [i, { text, line }] of items.entries()) {
      const { matchedTerms, score } = match(text);
      if (instruction) {
        if (
          !score ||
          !imperative.test(text) ||
          (permission.test(text) && !/\b(?:never|must not|refuse)\b/i.test(text))
        )
          continue;
        rows.push({
          surface: "instructions",
          path,
          line,
          matchedTerms,
          excerpt: excerpt(text, input.detail),
          score: score + Number(path.includes("/") && !path.startsWith(".github/")),
          reason: "Broad directive. Verify its scope against the request.",
        });
      } else if (
        !/^(name|description):/.test(text) &&
        checklist.test(text) &&
        defensive.test(text)
      ) {
        let balanced = balance.test(text);
        for (const step of [-1, 1]) {
          for (let j = i + step; items[j] && Math.abs(i - j) <= 5; j += step) {
            const nearby = items[j]!.text;
            if (/^#/.test(nearby)) break;
            balanced ||= balance.test(nearby);
          }
        }
        if (balanced) continue;
        rows.push({
          surface: "review_skill",
          path,
          line,
          matchedTerms: matchedTerms.length ? matchedTerms : [text.match(defensive)![0]],
          excerpt: excerpt(text, input.detail),
          score: score + 2,
          reason: "Defensive checklist without a nearby scope check.",
        });
      }
    }
  }
  for (const turn of turns) {
    for (const [i, text] of turn.text.split("\n").entries()) {
      const { score: overlap, matchedTerms } = match(text);
      if (turn.observed) {
        const doc = text.match(/(?:[\w./-]+\/)?(?:AGENTS|CLAUDE|GEMINI|SKILL)\.md/i)?.[0];
        if (doc) matchedTerms.push(redact(doc));
      }
      if (!matchedTerms.length) continue;
      const tag = provenance(turn, text);
      if (tag)
        rows.push({
          surface: "thread_history",
          path: (turn.observed ? "activity/" : "message/") + turn.messageId,
          matchedTerms,
          threadId: turn.threadId,
          line: i + 1,
          excerpt: excerpt(text, input.detail),
          provenance: tag,
          score: overlap + 5,
          reason: turn.observed
            ? "Observed read or search. Verify whether it influenced the decision."
            : turn.reviewer && tag === "reviewer_demanded"
              ? "Reviewer delegate wording. Check whether the parent adopted this request."
              : "Possible origin inferred from agent wording. Verify against the parent request.",
        });
    }
  }
  for (const item of precedents) {
    if (!focus.includes(item.category)) continue;
    const { score, matchedTerms } = match(item.path + " " + item.text);
    rows.push({
      matchedTerms: matchedTerms.length ? matchedTerms : [item.title],
      surface: "repo_precedent",
      path: item.path,
      line: item.line,
      excerpt: excerpt(item.text, input.detail),
      reason: item.title,
      score: score + 2,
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
  const causes = bounded(ranked, input.maxCauses ?? 30, input.detail === "full" ? 26000 : 16000);
  return {
    surfacesScanned,
    surfacesNotScanned: [
      "Organization prompts and global skills outside the supplied skillPaths",
      ...(!input.threadIds?.length ? ["thread_history"] : []),
    ],
    summaryBySurface,
    causes,
    truncated: causes.length < rows.length,
    recommendedFixLayers: surfacesScanned.filter((s) => summaryBySurface[s]).map((s) => fixes[s]),
  };
}
