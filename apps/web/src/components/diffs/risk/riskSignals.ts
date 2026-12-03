import type { FileDiffMetadata } from "@pierre/diffs";

export type RiskLevel = "none" | "low" | "medium" | "high";

export type RiskSignalId =
  | "dependency-manifest"
  | "lockfile"
  | "generated-file"
  | "auth-crypto-permission"
  | "shell-exec"
  | "network"
  | "broad-regex"
  | "large-diff";

export interface RiskSignal {
  readonly id: RiskSignalId;
  readonly key: string;
  readonly level: Exclude<RiskLevel, "none">;
  readonly reason: string;
  readonly evidence?: string;
}

export interface FileRiskAssessment {
  readonly path: string;
  readonly level: RiskLevel;
  readonly signals: ReadonlyArray<RiskSignal>;
}

export interface RiskAssessmentOptions {
  /** Signal keys the reviewer has dismissed. Dismissed signals do not affect the file level. */
  readonly dismissed?: ReadonlySet<string>;
  readonly largeDiffLineThreshold?: number;
}

const DEFAULT_LARGE_DIFF_LINE_THRESHOLD = 400;
const MAX_SCANNED_LINES = 2000;
const MAX_EVIDENCE_LENGTH = 120;

const LOCKFILE_PATH =
  /(?:^|\/)(?:package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.ya?ml|bun\.lockb?|cargo\.lock|poetry\.lock|pipfile\.lock|uv\.lock|gemfile\.lock|go\.sum|composer\.lock|deno\.lock(?:\.json)?|flake\.lock|mix\.lock|podfile\.lock|packages\.lock\.json)$/i;
const DEPENDENCY_MANIFEST_PATH =
  /(?:^|\/)(?:package\.json|cargo\.toml|go\.mod|pyproject\.toml|requirements[^/]*\.txt|pipfile|gemfile|pom\.xml|build\.gradle(?:\.kts)?|composer\.json|deno\.json|mix\.exs)$/i;
const GENERATED_PATH =
  /(?:^|\/)(?:dist|build|out|generated|gen|vendor|node_modules)(?:\/|$)|\.min\.(?:js|css)$|\.(?:generated|gen)\.[a-z0-9]+$|\.pb\.go$|_pb2\.py$|\.g\.pb\.ts$/i;

const SHELL_EXEC =
  /\b(?:child_process|execSync|execFileSync|spawnSync|subprocess\.(?:run|Popen|check_output)|os\.system|Command::new|std::process::Command|execa|shelljs)\b|\b(?:exec|spawn|system)\s*\(|\b(?:bash|sh)\s+-c\b/i;
const NETWORK_CALL =
  /\b(?:fetch|axios|XMLHttpRequest|WebSocket|HttpClient|reqwest|urllib)\b|\b(?:http|https)\.(?:request|get|post)\s*\(|\brequests\.(?:get|post|put|delete|patch)\s*\(|\bcurl\b|\bnet\/http\b/i;
const AUTH_CRYPTO_PERMISSION =
  /\b(?:password|passwd|secret|api[_-]?key|access[_-]?token|refresh[_-]?token|id[_-]?token|jwt|oauth|private[_-]?key|credentials?|chmod|chown|sudo|setuid|setgid|encrypt|decrypt|permissions?|acl|access[_-]?control)\b/i;
const BROAD_REGEX =
  /\b(?:new\s+RegExp|re\.compile)\s*\(|\/[^/\n]*\.\*[^/\n]*\/[gimsuy]*|\/[^/\n]*\.\+[^/\n]*\/[gimsuy]*/i;

const LEVEL_RANK: Readonly<Record<RiskLevel, number>> = {
  none: 0,
  low: 1,
  medium: 2,
  high: 3,
};

export function signalKey(path: string, id: RiskSignalId): string {
  return `${path}\u0000${id}`;
}

export function assessFile(
  file: FileDiffMetadata,
  options: RiskAssessmentOptions = {},
): FileRiskAssessment {
  const path = resolvePath(file);
  const signals: RiskSignal[] = [];
  const add = (
    id: RiskSignalId,
    level: RiskSignal["level"],
    reason: string,
    evidence?: string,
  ): void => {
    const key = signalKey(path, id);
    if (options.dismissed?.has(key) || signals.some((signal) => signal.id === id)) return;
    signals.push({ id, key, level, reason, ...(evidence ? { evidence } : {}) });
  };

  if (LOCKFILE_PATH.test(path)) {
    add("lockfile", "medium", "Lockfile changed — dependency versions may move on install.");
  }
  if (DEPENDENCY_MANIFEST_PATH.test(path)) {
    add(
      "dependency-manifest",
      "high",
      "Dependency manifest changed — review the newly declared entries.",
    );
  }
  if (GENERATED_PATH.test(path)) {
    add("generated-file", "low", "Generated or vendored file — changes are usually mechanical.");
  }

  // For full diffs additionLines is the whole file; only hunk change segments are new lines.
  {
    const added = addedLines(file);
    const shellEvidence = firstMatch(added, SHELL_EXEC);
    if (shellEvidence) {
      add(
        "shell-exec",
        "high",
        "Shell or process execution added — check the command and its inputs.",
        shellEvidence,
      );
    }
    const networkEvidence = firstMatch(added, NETWORK_CALL);
    if (networkEvidence) {
      add(
        "network",
        "high",
        "Network call added — check the destination and the data sent.",
        networkEvidence,
      );
    }
    const authEvidence = firstMatch(added, AUTH_CRYPTO_PERMISSION);
    if (authEvidence) {
      add(
        "auth-crypto-permission",
        "high",
        "Auth, secret, or permission code changed — check access and credentials.",
        authEvidence,
      );
    }
    const regexEvidence = firstMatch(added, BROAD_REGEX);
    if (regexEvidence) {
      add(
        "broad-regex",
        "medium",
        "Broad regex added — check for patterns that match more than intended.",
        regexEvidence,
      );
    }

    const threshold = options.largeDiffLineThreshold ?? DEFAULT_LARGE_DIFF_LINE_THRESHOLD;
    const changedLines = file.hunks.reduce(
      (total, hunk) => total + hunk.additionLines + hunk.deletionLines,
      0,
    );
    if (changedLines >= threshold) {
      add(
        "large-diff",
        "medium",
        "Large change — many lines moved in one file; review it in smaller chunks.",
        `${changedLines} lines changed`,
      );
    }
  }

  const level = signals.reduce<RiskLevel>(
    (highest, signal) => (LEVEL_RANK[signal.level] > LEVEL_RANK[highest] ? signal.level : highest),
    "none",
  );
  return { path, level, signals };
}

/** Files in the order a reviewer should walk them: highest signal level first, then path. */
export function assessFiles(
  files: ReadonlyArray<FileDiffMetadata>,
  options: RiskAssessmentOptions = {},
): ReadonlyArray<FileRiskAssessment> {
  return files
    .map((file) => assessFile(file, options))
    .toSorted(
      (left, right) =>
        LEVEL_RANK[right.level] - LEVEL_RANK[left.level] ||
        right.signals.length - left.signals.length ||
        left.path.localeCompare(right.path),
    );
}

export function flaggedPaths(
  assessments: ReadonlyArray<FileRiskAssessment>,
): ReadonlyArray<string> {
  return assessments.filter((assessment) => assessment.level !== "none").map(({ path }) => path);
}

function resolvePath(file: FileDiffMetadata): string {
  return file.name ?? file.prevName ?? "";
}

function addedLines(file: FileDiffMetadata): ReadonlyArray<string> {
  const lines: string[] = [];
  for (const hunk of file.hunks) {
    for (const segment of hunk.hunkContent) {
      if (segment.type !== "change") continue;
      for (let offset = 0; offset < segment.additions && lines.length < MAX_SCANNED_LINES; offset++) {
        const line = file.additionLines[segment.additionLineIndex + offset];
        if (line !== undefined) lines.push(line);
      }
    }
  }
  return lines;
}

function firstMatch(lines: ReadonlyArray<string>, pattern: RegExp): string | undefined {
  for (const line of lines) {
    const text = line.trim();
    if (text && pattern.test(text)) return text.slice(0, MAX_EVIDENCE_LENGTH);
  }
  return undefined;
}
