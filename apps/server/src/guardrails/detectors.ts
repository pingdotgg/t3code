import * as NodeVM from "node:vm";
import { parsePatch } from "diff";
import { bounded, excerpt, redact, under } from "./evidence.ts";
import {
  mechanicalMatches,
  mechanicalRules,
  hasSibling,
  guardFile,
  testFile,
} from "./mechanical.ts";
import {
  categories,
  type AuditConfig,
  type Category,
  type ScanInput,
  type ScanResult,
} from "./schemas.ts";

type Finding = (typeof ScanResult.Type.findings)[number];
type Hit = (typeof ScanResult.Type.protectedHits)[number];
const money =
  /(?:^|[^a-z])(?:billing|charges?|payouts?|payments?|refunds?)(?:[^a-z]|$)|chargeCard|createPayment|transferFunds/i;
const protectedPath =
  /(?:^|[/._-])(?:auth(?:n|z|entication|orization)?|permissions?|tenant-isolation)(?:[/._-]|$)/i;
const checks =
  /\b(?:authoriz\w*|authenticate\w*|require(?:Auth\w*|Role|User|Permission)|checkPermissions?|authz|cross[-_]?tenant|tenant[_-]?id|session\.userId|verifyToken|hasPermission)\b/i;
const destructive =
  /\b(?:DROP\s+(?:TABLE|COLUMN|DATABASE|SCHEMA)|TRUNCATE\s+TABLE|DELETE\s+FROM|dropTable|dropColumn)\b/i;
const sends =
  /\b(?:(?:send|deliver|dispatch|post|trigger)\w*(?:[Ee]?[Mm]ail|[Ww]ebhook)\w*|email[A-Z]\w*)\s*\(|(?:\w*(?:[Mm]ailer|[Ww]ebhook|[Ee]mail|[Ee]mails)\w*|sgMail)(?:\s*\([^()]*\))?\s*\.\s*(?:send|post)\s*\(/;
const declaration =
  /^\s*(?:import\b|export\s+(?:type|interface|(?:async\s+)?function)|(?:async\s+)?function|declare\b|type\s+|interface\s+)/;
const comment = /^\s*(?:\/\/|\/\*|\*|#)/;
const configPath = ".t3/guardrails.json";
function boundaries(path: string, text: string, config: AuditConfig) {
  const reasons: string[] = [];
  if (config.protectedPaths?.some((p) => under(path, p))) reasons.push("Configured protected path");
  if (
    testFile.test(path) ||
    /\.(?:mdx?|txt|json)$/i.test(path) ||
    /(?:^|\/)(?:evals|fixtures)\/|\.fixtures\./i.test(path) ||
    !text.trim() ||
    comment.test(text) ||
    /-H\s*["']Authorization:/i.test(text)
  )
    return reasons;
  if (protectedPath.test(path) || checks.test(text)) reasons.push("Authorization or isolation");
  if (money.test(path) || money.test(text)) reasons.push("Money movement");
  if (destructive.test(text)) reasons.push("Destructive database change");
  if (
    sends.test(text) &&
    !declaration.test(text) &&
    !/(?:if\s*\(.*(?:featureFlag|isEnabled\()|(?:featureFlag|isEnabled\().*&&)/.test(text)
  )
    reasons.push("External delivery (no obvious gate in diff)");
  return reasons;
}

function stringPin(text: string) {
  const subject = /(?:assert\.match|expect)\s*\(\s*([\w.]+)/.exec(text)?.[1];
  return (
    !!subject &&
    /(?:assert\.match|\.toMatch|\.toContain)\s*\(/.test(text) &&
    !/screen|container|document|html|markup|render/i.test(subject) &&
    /^(?:sql|query|source|src|code|content|guide|doc|openapi|yaml|readme|text|prompt)$/i.test(
      subject.split(".").at(-1)!,
    )
  );
}
const patterns: ReadonlyArray<
  [
    typeof Category.Type,
    string,
    string,
    string,
    (text: string, after: string, path: string, before: string) => boolean,
  ]
> = [
  [
    "fail_closed_trap",
    "partial-read",
    "Partial read blocks the result",
    "Check whether partial data could be shown.",
    (t, c) =>
      /truncated|\bpartial(?:Roster)?|rosterPartial|hasNextPage|page(?:s|Limit|Cap)\s*[>=]|maxPages/i.test(
        t,
      ) &&
      !/^\s*truncated\s*:|[{,]\s*truncated\s*:/.test(t) &&
      /(?:return|throw|refuse|status|raise|fail).{0,110}(?:503|unavailable|null\b)|ServiceUnavailable/i.test(
        c,
      ),
  ],
  [
    "fail_closed_trap",
    "batch-rejection",
    "One unknown ID rejects a batch",
    "Check whether known entries can still succeed.",
    (t, c) =>
      /\.some\(.+![\w.]+\.(?:has|includes)\(|unknownIds?|missingIds?|!\w+\.has\(\w*id\)/i.test(t) &&
      /throw|reject|refuse|return\s+(?:null|false|.*error|\{.*false)/i.test(c),
  ],
  [
    "unasked_friction",
    "required-input",
    "Mandatory input",
    "Check the original request for this requirement.",
    (t, _c, p) =>
      !money.test(p + " " + t) &&
      /\b(?:reason|justification|idempotency-?key|actorId)\b/i.test(t) &&
      !/\.optional\(|\.nullish\(/.test(t) &&
      /required|\.min\(|\.nonempty\(|\.length\s*(?:<|===?\s*0)|:\s*(?:z\.|Schema\.|idSchema\b|\w+Id\(["']actorId)|!(?:\w+\.)*(?:reason|justification|actorId|idempotencyKey)\b|require\w*\(/i.test(
        t,
      ),
  ],
  [
    "unasked_friction",
    "actor-lock",
    "Single allowed actor or trigger",
    "Verify whether other callers must remain supported.",
    (t) =>
      /\b(?:actor|trigger|initiator|role)\s*:\s*(?:z\.literal|Schema\.Literal)\s*\(\s*["'][^"']+["']\s*\)/.test(
        t,
      ),
  ],
  [
    "unasked_friction",
    "role-gate",
    "Narrowed access",
    "Verify the intended audience and isolation boundary.",
    (t) =>
      /viewAs|impersonat\w*|infraAdmin|super[-_]?admin/i.test(t) &&
      /if\s*\(|only|require|return|&&|\|\||!==|===|throw/i.test(t),
  ],
  [
    "unasked_friction",
    "approval-lock",
    "Post-approval lock",
    "Check whether correction or deletion should remain possible.",
    (t, after) =>
      /already.approved|(?:after|once|post)[ _-]approv.{0,60}(?:read.only|lock|delet|edit)|(?:read.only|no.delete|cannot|can't|disabled|lock\b).{0,50}approv|approv\w*.{0,60}(?:read.only|cannot|can't|no.delete|disabled)/i.test(
        t,
      ) ||
      (/if\s*\(\s*(?:\w+\.)?approved(?:At)?\s*\)\s*(?:\{|$)/i.test(t) &&
        /throw|refuse|return false/.test(after)),
  ],
  [
    "unasked_friction",
    "text-blocker",
    "Free-text filter",
    "Verify the data policy and false positive cost.",
    (t) =>
      /\b(?:note|comment|reason)s?\b/i.test(t) &&
      /pii|\.test\(|\.regex\(|\.match\(|sensitive|personalData/i.test(t),
  ],
  [
    "blind_logging",
    "lost-error",
    "Error detail discarded",
    "Preserve diagnostic context with sensitive values redacted.",
    (t, _context, _path, before) => {
      if (
        /(?:omit|drop|without|never log|discard|strip|exclude|avoid).{0,40}(?:error|err|e)\.message/i.test(
          t,
        )
      )
        return true;
      if (!/\b(?:catch|except)\b/i.test(before)) return false;
      const log =
        /(?:\.(?:warn|error)|\blogWarn|\blogError)\s*\(\s*["'\x60][^"'\x60]+["'\x60]\s*(.*)/i.exec(
          t,
        );
      if (!log) return false;
      const fields = log[1] ?? "";
      return /\berrorName\b/.test(fields)
        ? !/\.message\b/.test(fields)
        : !/\b(?:error|err|cause|message|e)\b/.test(fields);
    },
  ],
  [
    "silent_suppression",
    "expiry",
    "Age cutoff",
    "Check whether older records should stay visible.",
    (t) =>
      /(?:\bage|AgeInDays|ageDays|[_A-Z]AGE|daysOld|expires?|ttl|fresh|stale)(?:_?(?:ms|days?|limit))?\s*(?:[<>]=?\s*\d+|=(?!=)\s*\d+\b)|>\s*\d+\s*\*?\s*days?|\.filter\(.{0,70}(?:fresh|expired|stale)/i.test(
        t,
      ),
  ],
  [
    "silent_suppression",
    "threshold",
    "Threshold or data reset",
    "Check whether real values are being hidden.",
    (t, c) =>
      !/(?:count|\.length|score|rating)\s*(?:[!<>=]+\s*0(?![.\d])|>=\s*1(?![.\d]))/i.test(t) &&
      ((/(?:score|count|rating|\.length)\s*[<>]=?\s*(?:\d+\.?\d*|\.\d+)/i.test(t) &&
        /return (?:null|0|false|\[\])|continue|drop|\blow\b|downgrade|\.filter\(|\?\s*(?:null|0)/i.test(
          t.includes(";") ? t : c,
        )) ||
        /(?:score|count|price|amount|value|rate|total|revenue|fee|data)\s*[:=](?!=).*[^?]\?(?!\?)\s*(?:null|0)\b/i.test(
          t,
        )),
  ],
];

type Row = {
  path: string;
  line: number;
  text: string;
  lines: readonly string[];
  index: number;
  added: boolean;
  isNew: boolean;
  matches: ReturnType<typeof mechanicalMatches>;
};
function rowsOf(patch: string, config: AuditConfig) {
  const rows: Row[] = [];
  const lineLimit = 2048;
  let clipped = false;
  const files = new Set<string>();
  const ignored = new Set<string>();
  const warnings: string[] = [];
  let generated = 0;
  let configChanged = false;
  for (const file of parsePatch(patch)) {
    const name = file.newFileName === "/dev/null" ? file.oldFileName : file.newFileName;
    if (!name) continue;
    const path = name.replace(/^[ab]\//, "");
    if (path === configPath || file.oldFileName === "a/" + configPath) configChanged = true;
    if (config.ignorePaths?.some((p) => under(path, p))) {
      ignored.add(path);
      continue;
    }
    const changes = file.hunks.flatMap((h) => h.lines.filter((l) => /^[+-]/.test(l)));
    if (
      /(?:\.min\.|(?:^|\/)(?:[^/]*\.lock|package-lock\.json|pnpm-lock\.yaml|bun\.lockb?))/.test(
        path,
      ) ||
      (changes.length && changes.reduce((n, l) => n + l.length - 1, 0) > changes.length * lineLimit)
    ) {
      generated++;
      continue;
    }
    files.add(path);
    for (const hunk of file.hunks) {
      let line = hunk.newStart,
        old = hunk.oldStart;
      const lines = hunk.lines.filter((l) => !l.startsWith("\\"));
      if (lines.some((line) => line.length > lineLimit + 1)) clipped = true;
      const after = lines.filter((l) => !l.startsWith("-")).map((l) => l.slice(1, lineLimit + 1));
      const matches = mechanicalMatches(after.join("\n"), config.bannedImports ?? []);
      for (const raw of lines) {
        const added = raw.startsWith("+"),
          deleted = raw.startsWith("-");
        const i = line - hunk.newStart;
        if (added || deleted)
          rows.push({
            path,
            line: deleted ? old : line,
            text: raw.slice(1, lineLimit + 1),
            added,
            matches,
            isNew: file.oldFileName === "/dev/null",
            lines: after,
            index: i,
          });
        if (!deleted) line++;
        if (!added) old++;
      }
    }
  }
  if (clipped)
    warnings.push(
      "Some diff lines exceeded " + lineLimit + " characters. Inspect long lines manually.",
    );
  if (generated)
    warnings.push(
      "Skipped " + generated + " generated, minified or lock files. Inspect them manually.",
    );
  if (configChanged)
    warnings.push(
      ".t3/guardrails.json changed. The audit used the base configuration. Review policy changes separately.",
    );
  return { rows, files, clipped: clipped || generated > 0, warnings, ignoredFiles: ignored.size };
}

export function detect(
  patch: string,
  config: AuditConfig,
  input: typeof ScanInput.Type,
  siblings: ReadonlySet<string> = new Set(),
) {
  if (patch.length > 8 * 1024 * 1024 || patch.split("\n", 100001).length > 100000)
    throw new RangeError("Diff exceeds the scan budget");
  const { rows, files, clipped, warnings, ignoredFiles } = rowsOf(patch, config);
  const findings: Finding[] = [];
  const hitsByKey = new Map<string, Hit>();
  const latest = new Map<string, number>();
  let hunk: readonly string[] | undefined;
  const extra = config.extraPatterns ?? [];
  // A repository regex can backtrack indefinitely. Run only the fixed matcher under a VM deadline.
  const matches: number[][] = [];
  if (extra.length)
    NodeVM.runInNewContext(
      "const checks = patterns.map(p => new RegExp(p, 'iu')); for (const text of lines) matches.push(checks.flatMap((r,i)=>r.test(text)?[i]:[]))",
      {
        matches,
        patterns: extra.map((e) => e.pattern),
        lines: rows.map((r) => (r.added ? r.text : "")),
      },
      { timeout: 250 },
    );
  let addedLines = 0;
  const defensive = new Set<number>();
  const pins = new Map<number, number>();
  const summaryByCategory: Record<string, number> = Object.fromEntries(
    categories.map((c) => [c, 0]),
  );
  for (const [index, row] of rows.entries()) {
    const { path, line, text, lines, index: i } = row;

    const evidence = () => ({ path, line, excerpt: excerpt(text, input.detail) });
    if (hunk !== lines) {
      latest.clear();
      hunk = lines;
    }
    const change = row.added ? "added" : "removed";
    for (const reason of boundaries(path, text, config)) {
      const key = JSON.stringify([path, reason, change]);
      const prev = hitsByKey.get(key);
      if (
        !prev ||
        ((declaration.test(prev.excerpt) || comment.test(prev.excerpt) || !prev.excerpt) &&
          !declaration.test(text) &&
          !comment.test(text) &&
          text.trim())
      )
        hitsByKey.set(key, { ...evidence(), disposition: "keep_verify", change, reason });
    }
    if (!row.added) continue;
    addedLines++;

    const add = (category: typeof Category.Type, id: string, title: string, why: string) => {
      if (id !== "string-pins") defensive.add(index);
      const at = latest.get(id);
      const prev = at === undefined ? undefined : findings[at];
      if (at !== undefined && prev && line - prev.endLine <= 12) {
        if (id === "string-pins") {
          defensive.add(pins.get(at)!);
          defensive.add(index);
        }
        findings[at] = { ...prev, endLine: line, occurrences: prev.occurrences + 1 };
        return;
      }
      latest.set(id, findings.length);
      if (id === "string-pins") pins.set(findings.length, index);
      findings.push({
        ...evidence(),
        category,
        id,
        title,
        reason: why,
        endLine: line,
        occurrences: 1,
        confidence: ["threshold", "expiry", "role-gate", "lost-error", "text-blocker"].includes(id)
          ? "low"
          : "high",
      });
    };
    if (
      guardFile.test(path) &&
      !hasSibling(path, siblings) &&
      ((row.isNew && line === 1) ||
        (!row.isNew &&
          /allowlist|(?:^|[=,[(])\s*\/.+\/[gimu]*|^\s*["'`][\w.@/-]+["'`]\s*[,;]?\s*$/i.test(
            text,
          ) &&
          !comment.test(text)))
    ) {
      const rule = mechanicalRules["no-guard-test-files"];
      add("code_police_test", "no-guard-test-files", rule.title, rule.reason);
    }
    for (const [id, positions] of row.matches) {
      const rule = mechanicalRules[id];
      if (rule.file.test(path) && positions.has(i + 1))
        add(
          id === "no-banned-imports" ? "unasked_friction" : "code_police_test",
          id,
          rule.title,
          rule.reason,
        );
    }
    if (testFile.test(path)) {
      if (!comment.test(text) && stringPin(text))
        add(
          "code_police_test",
          "string-pins",
          "Repeated string assertions",
          "Verify behavior instead of pinning SQL or wording.",
        );
      if (
        /(?:doesNotMatch\s*\([^,]+,|not\.toMatch\s*\()\s*\/(?:\\[dwDsS]|\[0-9\])[+*]?\/[gimu]*/.test(
          text,
        )
      )
        add(
          "code_police_test",
          "negative-regex-pin",
          "Broad output exclusion",
          "Check whether all characters of this class must be forbidden.",
        );
    } else if (
      (/error\.message/i.test(text) || !/^\s*(?:\/\/|\/\*|\*|#)/.test(text)) &&
      !/\.(?:md|json|ya?ml|lock)$/i.test(path)
    ) {
      const before = lines.slice(Math.max(0, i - 4), i + 1).join("\n");
      const after = lines.slice(i, i + 4).join("\n");
      let statement = text;
      for (const next of lines.slice(i + 1, i + 4)) {
        if (!next.trimStart().startsWith(".")) break;
        statement += next.trim();
      }
      for (const [category, id, title, why, test] of patterns) {
        const candidate = id === "required-input" || id === "actor-lock" ? statement : text;
        if (test(candidate, after, path, before)) add(category, id, title, why);
      }
    }
    for (const idx of matches[index] ?? []) {
      const item = extra[idx]!;
      add(item.category, redact(item.id), redact(item.title), redact(item.reason));
    }
  }
  const full = input.detail === "full";
  const groups = findings.filter((f) => f.id !== "string-pins" || f.occurrences > 1);
  for (const f of groups) summaryByCategory[f.category] = (summaryByCategory[f.category] ?? 0) + 1;
  groups.sort((a, b) => Number(a.confidence === "low") - Number(b.confidence === "low"));
  const protectedHits = Array.from(hitsByKey.values());
  const shown = bounded(groups, input.maxFindings ?? 50, full ? 15500 : 10500);
  const hits = bounded(protectedHits, full ? 50 : 30, full ? 7200 : 5000);
  return {
    ignoredFiles,
    warnings,
    filesScanned: files.size,
    addedLines,
    defensiveLineRatio: addedLines ? defensive.size / addedLines : 0,
    summaryByCategory,
    findings: shown,
    protectedHits: hits,
    truncated:
      clipped ||
      shown.length < Object.values(summaryByCategory).reduce((a, b) => a + b, 0) ||
      hits.length < protectedHits.length,
  };
}
