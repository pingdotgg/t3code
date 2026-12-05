export type PortRiskLevel = "low" | "medium" | "high" | "skip";

export type PortRecommendedAction = "port-pr" | "review-pr" | "skip";

export interface UpstreamCommit {
  readonly sha: string;
  readonly subject: string;
  readonly author?: string;
  readonly authoredAt?: string;
  readonly url?: string;
  readonly files: ReadonlyArray<string>;
  readonly cleanApply?: boolean;
}

export interface CommitClassification {
  readonly risk: PortRiskLevel;
  readonly recommendedAction: PortRecommendedAction;
  readonly touchesProvider: boolean;
  readonly matchedRules: ReadonlyArray<string>;
  readonly reasons: ReadonlyArray<string>;
}

export interface ClassifiedCommit extends UpstreamCommit {
  readonly classification: CommitClassification;
}

export interface PortRunReport {
  readonly upstreamRepo: string;
  readonly upstreamBranch: string;
  readonly baseSha: string;
  readonly headSha: string;
  readonly generatedAt: string;
  readonly totalAvailable?: number;
  readonly truncated?: boolean;
  readonly commits: ReadonlyArray<ClassifiedCommit>;
}

interface PathRule {
  readonly id: string;
  readonly reason: string;
  readonly matches: (filePath: string) => boolean;
}

const normalizePath = (filePath: string) => filePath.replaceAll("\\", "/").replace(/^\.\//, "");

const SUPPORTED_PROVIDER_PATTERNS: ReadonlyArray<(p: string) => boolean> = [
  (p) => p.startsWith("apps/server/src/provider/"),
  (p) => p.startsWith("apps/server/src/orchestration-v2/Adapters/"),
  (p) => p.startsWith("packages/provider-core/"),
  (p) => p.startsWith("packages/provider-acp/"),
  (p) => p.startsWith("packages/provider-acp-registry/"),
  (p) => p.startsWith("packages/provider-testing/"),
  (p) => p.startsWith("packages/effect-acp/"),
  (p) => p.startsWith("packages/effect-codex-app-server/"),
];

const UNSUPPORTED_PROVIDER_PREFIXES: ReadonlyArray<string> = [
  "packages/provider-opencode/",
  "packages/provider-pi/",
  "packages/provider-cursor/",
  "packages/provider-muse/",
  "packages/provider-kiro/",
  "packages/provider-fx/",
];

const isSupportedProviderPath = (p: string) =>
  SUPPORTED_PROVIDER_PATTERNS.some((predicate) => predicate(p));

const isUnsupportedProviderPath = (p: string) =>
  UNSUPPORTED_PROVIDER_PREFIXES.some((prefix) => p.startsWith(prefix));

const isUnknownProviderPackagePath = (p: string) =>
  /^packages\/provider-[^/]+\//.test(p) &&
  !isSupportedProviderPath(p) &&
  !isUnsupportedProviderPath(p);

const MEDIUM_RISK_RULES: ReadonlyArray<PathRule> = [
  {
    id: "medium-risk:generated-protocol-schema",
    reason: "Touches generated provider protocol schemas or schema generators; review separately",
    matches: (p) =>
      isSupportedProviderPath(p) &&
      (/(^|\/)_generated\//.test(p) ||
        /^packages\/effect-(acp|codex-app-server)\/scripts\//.test(p)),
  },
  {
    id: "medium-risk:unknown-provider-package",
    reason: "Touches an unclassified upstream provider package; review whether Wrapper supports it",
    matches: isUnknownProviderPackagePath,
  },
];

const HIGH_RISK_RULES: ReadonlyArray<PathRule> = [
  {
    id: "high-risk:auth",
    reason: "Touches authentication, sign-in, desktop identity, or relay auth",
    matches: (p) =>
      /(^|\/)(auth|clerk|workos)(\/|\.|[-_]|$)/i.test(p) ||
      /(Auth|Clerk|Workos|WorkOS|DesktopAppIdentity|DesktopDeepLinks)/.test(p) ||
      p.startsWith("apps/relay/") ||
      p.startsWith("infra/relay/"),
  },
  {
    id: "high-risk:permissions",
    reason: "Touches permissions, authorization, approvals, or runtime mode policy",
    matches: (p) =>
      /(^|\/)(policy|authorization)(\/|$)/i.test(p) ||
      /(permission|approval|RuntimeMode|ManagedPolicy|managedPolicy|DispatchModeLimit)/i.test(p),
  },
  {
    id: "high-risk:orchestration",
    reason: "Touches server orchestration core",
    matches: (p) => p.startsWith("apps/server/src/orchestration-v2/"),
  },
  {
    id: "high-risk:contracts",
    reason: "Touches shared RPC/schema contracts",
    matches: (p) => p.startsWith("packages/contracts/"),
  },
  {
    id: "high-risk:database",
    reason: "Touches persistence, SQLite schema, or migrations",
    matches: (p) =>
      p.startsWith("apps/server/src/persistence/") ||
      /(^|\/)Migrations\//.test(p) ||
      p.endsWith(".sql"),
  },
  {
    id: "high-risk:build-release",
    reason: "Touches root manifests, lockfile, release scripts, or CI workflows",
    matches: (p) =>
      p === "package.json" ||
      p === "pnpm-lock.yaml" ||
      p.startsWith("scripts/build-desktop-artifact") ||
      p.startsWith(".github/workflows/"),
  },
];

const SKIP_RULES: ReadonlyArray<PathRule> = [
  {
    id: "skip:ui-design-system",
    reason: "Touches Wrapper-owned UI SDK primitives, styles, branding, or web auth shell",
    matches: (p) =>
      p.startsWith("apps/web/src/components/ui/") ||
      p === "apps/web/src/index.css" ||
      p === "apps/web/src/branding.ts" ||
      p.startsWith("apps/web/src/cloud/") ||
      p.startsWith("apps/web/src/components/auth/") ||
      p.startsWith("apps/web/src/components/clerk/") ||
      p === "apps/web/vite.config.ts",
  },
  {
    id: "skip:non-fork-surfaces",
    reason: "Touches marketing, mobile, upstream-only docs, or port agent metadata",
    matches: (p) =>
      p.startsWith("apps/marketing/") ||
      p.startsWith("apps/mobile/") ||
      p.startsWith("apps/mobile-nitro/") ||
      p.startsWith("apps/docs/") ||
      p.startsWith("docs/upstream-ports/") ||
      p.startsWith(".agents/skills/upstream-t3-port/"),
  },
  {
    id: "skip:unsupported-provider",
    reason: "Touches an upstream provider package not supported by Wrapper",
    matches: isUnsupportedProviderPath,
  },
  {
    id: "skip:web-screens",
    reason: "Touches web UI screens (stopped pulling upstream UI screens per ADR-0053)",
    matches: (p) => p.startsWith("apps/web/"),
  },
];

export function isProviderPath(filePath: string): boolean {
  const normalized = normalizePath(filePath);
  return isSupportedProviderPath(normalized) || isUnknownProviderPackagePath(normalized);
}

/** Deterministic risk classifier per ADR-0053; mixed provider + skipped commits promote to high risk. */
export function classifyPaths(files: ReadonlyArray<string>): CommitClassification {
  const normalized = files.map(normalizePath).filter((p) => p.length > 0);
  if (normalized.length === 0) {
    return {
      risk: "skip",
      recommendedAction: "skip",
      touchesProvider: false,
      matchedRules: ["skip:empty"],
      reasons: ["Commit touches no files"],
    };
  }

  const matchedRuleIds = new Set<string>();
  const reasons = new Set<string>();

  const touchesProvider = normalized.some(isProviderPath);
  let hasHighRisk = false;
  let hasMediumRisk = false;
  let hasSkipped = false;
  let hasNonProviderNonSkip = false;

  for (const filePath of normalized) {
    let matchedSkip = false;
    for (const rule of SKIP_RULES) {
      if (rule.matches(filePath)) {
        matchedSkip = true;
        hasSkipped = true;
        matchedRuleIds.add(rule.id);
        reasons.add(rule.reason);
        break;
      }
    }
    if (matchedSkip) continue;

    let matchedHigh = false;
    for (const rule of HIGH_RISK_RULES) {
      if (rule.matches(filePath)) {
        matchedHigh = true;
        hasHighRisk = true;
        matchedRuleIds.add(rule.id);
        reasons.add(rule.reason);
      }
    }
    if (matchedHigh) continue;

    for (const rule of MEDIUM_RISK_RULES) {
      if (rule.matches(filePath)) {
        hasMediumRisk = true;
        matchedRuleIds.add(rule.id);
        reasons.add(rule.reason);
      }
    }

    if (!isProviderPath(filePath)) {
      hasNonProviderNonSkip = true;
    }
  }

  if (hasHighRisk) {
    return {
      risk: "high",
      recommendedAction: "review-pr",
      touchesProvider,
      matchedRules: [...matchedRuleIds],
      reasons: [...reasons],
    };
  }

  if (touchesProvider && hasSkipped) {
    matchedRuleIds.add("high-risk:mixed-provider-and-skipped");
    reasons.add(
      "Touches both supported provider runtime and skipped UI, non-fork, or unsupported-provider paths; needs manual split",
    );
    return {
      risk: "high",
      recommendedAction: "review-pr",
      touchesProvider: true,
      matchedRules: [...matchedRuleIds],
      reasons: [...reasons],
    };
  }

  if (touchesProvider && !hasNonProviderNonSkip && !hasMediumRisk) {
    matchedRuleIds.add("low-risk:provider-only");
    reasons.add("Scoped strictly to supported provider runtime / provider-core");
    return {
      risk: "low",
      recommendedAction: "port-pr",
      touchesProvider: true,
      matchedRules: [...matchedRuleIds],
      reasons: [...reasons],
    };
  }

  if (touchesProvider && hasMediumRisk && !hasNonProviderNonSkip) {
    return {
      risk: "medium",
      recommendedAction: "review-pr",
      touchesProvider: true,
      matchedRules: [...matchedRuleIds],
      reasons: [...reasons],
    };
  }

  if (hasSkipped && !hasNonProviderNonSkip && !touchesProvider) {
    return {
      risk: "skip",
      recommendedAction: "skip",
      touchesProvider: false,
      matchedRules: [...matchedRuleIds],
      reasons: [...reasons],
    };
  }

  matchedRuleIds.add(
    touchesProvider ? "medium-risk:provider-plus-server" : "medium-risk:general-server-or-shared",
  );
  reasons.add(
    touchesProvider
      ? "Touches provider code alongside other non-high-risk server/shared files"
      : "Touches server, desktop, or shared files outside provider-only and high-risk paths",
  );
  return {
    risk: "medium",
    recommendedAction: touchesProvider ? "review-pr" : "skip",
    touchesProvider,
    matchedRules: [...matchedRuleIds],
    reasons: [...reasons],
  };
}

export function classifyCommit(commit: UpstreamCommit): ClassifiedCommit {
  return {
    ...commit,
    classification: classifyPaths(commit.files),
  };
}

export function formatPortReportMarkdown(report: PortRunReport): string {
  const portCandidates = report.commits.filter(
    (c) => c.classification.recommendedAction === "port-pr",
  );
  const providerReviewCandidates = report.commits.filter(
    (c) => c.classification.recommendedAction === "review-pr" && c.classification.touchesProvider,
  );
  const highRiskTriageCandidates = report.commits.filter(
    (c) => c.classification.recommendedAction === "review-pr" && !c.classification.touchesProvider,
  );
  const skipped = report.commits.filter((c) => c.classification.recommendedAction === "skip");

  const lines: string[] = [
    `# Upstream T3 Port Scan (${report.generatedAt.slice(0, 10)})`,
    "",
    `- Upstream: \`${report.upstreamRepo}@${report.upstreamBranch}\``,
    `- Range: \`${report.baseSha.slice(0, 9)}..${report.headSha.slice(0, 9)}\``,
    `- Total commits scanned: **${report.commits.length}**${
      report.truncated && report.totalAvailable !== undefined
        ? ` (truncated: ${report.totalAvailable} available; advance in batches with \`--base ${report.headSha}\`)`
        : ""
    }`,
    `- Low-risk provider port candidates (\`port-pr\`): **${portCandidates.length}**`,
    `- Provider-adjacent review candidates (\`review-pr\`): **${providerReviewCandidates.length}**`,
    `- High-risk non-provider triage (\`review-pr\`): **${highRiskTriageCandidates.length}**`,
    `- Skipped (\`skip\`): **${skipped.length}**`,
    "",
  ];

  const renderSection = (title: string, items: ReadonlyArray<ClassifiedCommit>) => {
    lines.push(`## ${title}`, "");
    if (items.length === 0) {
      lines.push("_None._", "");
      return;
    }
    for (const item of items) {
      const shaLink = item.url
        ? `[\`${item.sha.slice(0, 9)}\`](${item.url})`
        : `\`${item.sha.slice(0, 9)}\``;
      const reasonText = item.classification.reasons.join("; ");
      const applyTag =
        item.cleanApply === undefined ? "" : item.cleanApply ? " [clean apply]" : " [conflicts]";
      lines.push(
        `- ${shaLink} (${item.classification.risk})${applyTag}: ${item.subject} | ${reasonText} (${item.files.length} files)`,
      );
    }
    lines.push("");
  };

  renderSection("Port Candidates (Low-Risk Supported Provider Fixes)", portCandidates);
  renderSection("Review Candidates (Provider-Adjacent)", providerReviewCandidates);
  renderSection("High-Risk Upstream Changes (Non-Provider Triage)", highRiskTriageCandidates);
  renderSection("Skipped Commits", skipped);

  return lines.join("\n");
}
