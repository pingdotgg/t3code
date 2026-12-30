import * as NodeVM from "node:vm";
import { parsePatch } from "diff";
import { bounded, excerpt, redact, under } from "./evidence.ts";
import { mechanicalRules, testFile } from "./mechanical.ts";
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
  /(?:send|deliver|dispatch|post|trigger)(?:\w*?)(?:e?mail|webhook)|(?:mailer|webhook|email)\w*\.(?:send|post)\b/i;

function boundary(path: string, text: string, context: string, config: AuditConfig) {
  if (config.protectedPaths?.some((p) => under(path, p))) return "Configured protected path";
  if (protectedPath.test(path) || checks.test(text)) return "Authorization or isolation";
  if (money.test(path) || money.test(text)) return "Money movement";
  if (destructive.test(text)) return "Destructive database change";
  if (sends.test(text) && !/featureFlag|\.enabled\b|isEnabled\(|dryRun/i.test(context))
    return "External delivery without an obvious gate";
  return undefined;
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
      !/\btruncated\s*:/.test(t) &&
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
      /\b(?:reason|idempotency-?key|managerId)\b/i.test(t) &&
      !/\.optional\(|\.nullish\(/.test(t) &&
      /required|\.min\(|\.nonempty\(|\.length\s*(?:<|===?\s*0)|:\s*(?:z\.|Schema\.|idSchema\b|\w+Id\(["']managerId)|!(?:\w+\.)*(?:reason|managerId|idempotencyKey)\b|require\w*\(/i.test(
        t,
      ),
  ],
  [
    "unasked_friction",
    "role-gate",
    "Narrowed access",
    "Verify the intended audience and isolation boundary.",
    (t) =>
      /viewAs|infraAdmin|super[-_]?admin/i.test(t) &&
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
      (/(?:score|count|rating|\.length(?=\s*[<>]=?\s*[1-9]))\s*[<>]=?\s*[\d.]+/i.test(t) &&
        /return (?:null|0|false|\[\])|continue|drop|\blow\b|downgrade|\.filter\(|\?\s*(?:null|0)/i.test(
          t.includes(";") ? t : c,
        )) ||
      /(?:score|count|price|amount|value|rate|total|revenue|fee|data)\s*[:=](?!=).*[^?]\?(?!\?)\s*(?:null|0)\b/i.test(
        t,
      ),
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
};
function rowsOf(patch: string, config: AuditConfig) {
  const rows: Row[] = [];
  const lineLimit = 2048;
  let clipped = false;
  const files = new Set<string>();
  for (const file of parsePatch(patch)) {
    const name = file.newFileName === "/dev/null" ? file.oldFileName : file.newFileName;
    if (!name) continue;
    const path = name.replace(/^[ab]\//, "");
    if (config.ignorePaths?.some((p) => under(path, p))) continue;
    files.add(path);
    for (const hunk of file.hunks) {
      let line = hunk.newStart,
        old = hunk.oldStart;
      const lines = hunk.lines.filter((l) => !l.startsWith("\\"));
      if (lines.some((line) => line.length > lineLimit + 1)) clipped = true;
      const after = lines.filter((l) => !l.startsWith("-")).map((l) => l.slice(1, lineLimit + 1));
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
            isNew: file.oldFileName === "/dev/null",
            lines: after,
            index: i,
          });
        if (!deleted) line++;
        if (!added) old++;
      }
    }
  }
  return { rows, files, clipped, lineLimit };
}

export function detect(patch: string, config: AuditConfig, input: typeof ScanInput.Type) {
  if (patch.length > 8 * 1024 * 1024 || patch.split("\n", 100001).length > 100000)
    throw new RangeError("Diff exceeds the scan budget");
  const { rows, files, clipped, lineLimit } = rowsOf(patch, config);
  const findings: Finding[] = [];
  const protectedHits: Hit[] = [];
  const seen = new Set<string>();
  const mechanical = mechanicalRules(config.bannedImports ?? []);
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
  let defensive = 0;
  const summaryByCategory: Record<string, number> = Object.fromEntries(
    categories.map((c) => [c, 0]),
  );
  for (const [index, row] of rows.entries()) {
    const { path, line, text, lines, index: i } = row;
    const nearby = lines.slice(Math.max(0, i - 3), i + 4);
    const context = nearby.join("\n");
    const evidence = () => ({ path, line, excerpt: excerpt(text, input.detail) });
    const reason = boundary(path, text, context, config);
    if (reason && !seen.has(path + reason)) {
      seen.add(path + reason);
      protectedHits.push({ ...evidence(), disposition: "keep_verify", reason });
    }
    if (!row.added) continue;
    addedLines++;
    let matched = false;
    const add = (category: typeof Category.Type, id: string, title: string, why: string) => {
      summaryByCategory[category] = (summaryByCategory[category] ?? 0) + 1;
      matched = true;
      if (findings.length < (input.maxFindings ?? 50))
        findings.push({ ...evidence(), category, id, title, reason: why });
    };
    if (row.isNew && line === 1 && mechanical["no-guard-test-files"].file.test(path)) {
      const rule = mechanical["no-guard-test-files"];
      add("code_police_test", "no-guard-test-files", rule.title, rule.reason);
    }
    for (const id of [
      "no-source-scraping-tests",
      "no-exact-api-key-pins",
      "no-banned-imports",
    ] as const) {
      const rule = mechanical[id];
      if (id === "no-banned-imports" && !config.bannedImports?.length) continue;
      if (
        rule.file.test(path) &&
        rule.match.test(text) &&
        (!("context" in rule) || rule.context.test(context))
      )
        add(
          id === "no-banned-imports" ? "unasked_friction" : "code_police_test",
          id,
          rule.title,
          rule.reason,
        );
    }
    if (testFile.test(path)) {
      if (
        /(?:toMatch|assert\.match|toContain)\s*\(/.test(text) &&
        (context.match(/(?:toMatch|assert\.match|toContain)\s*\(/g)?.length ?? 0) > 1 &&
        /\/[^/\n]+\/|sql|query|prose/i.test(context)
      )
        add(
          "code_police_test",
          "string-pins",
          "Repeated string assertions",
          "Verify behavior instead of pinning SQL or wording.",
        );
    } else if (
      (/error\.message/i.test(text) || !/^\s*(?:\/\/|\/\*|\*|#)/.test(text)) &&
      !/\.(?:md|json|ya?ml|lock)$/i.test(path)
    ) {
      const before = lines.slice(Math.max(0, i - 4), i + 1).join("\n");
      const after = lines.slice(i, i + 4).join("\n");
      for (const [category, id, title, why, test] of patterns)
        if (test(text, after, path, before)) add(category, id, title, why);
    }
    for (const idx of matches[index] ?? []) {
      const item = extra[idx]!;
      add(item.category, redact(item.id), redact(item.title), redact(item.reason));
    }
    if (matched) defensive++;
  }
  const full = input.detail === "full";
  const shown = bounded(findings, input.maxFindings ?? 50, full ? 48000 : 20000);
  const hits = bounded(protectedHits, full ? 100 : 30, full ? 18000 : 8000);
  return {
    filesScanned: files.size,
    addedLines,
    defensiveLineRatio: addedLines ? defensive / addedLines : 0,
    summaryByCategory,
    findings: shown,
    protectedHits: hits,
    warnings: clipped
      ? ["Some diff lines exceeded " + lineLimit + " characters. Inspect long lines manually."]
      : [],
    truncated:
      clipped ||
      shown.length < Object.values(summaryByCategory).reduce((a, b) => a + b, 0) ||
      hits.length < protectedHits.length,
  };
}
