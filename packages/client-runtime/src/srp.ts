import type { SrpDiffPreflight, SrpProjectState, SrpUnknownSummary } from "@t3tools/contracts/srp";
import { msg, type Msg, part, plural } from "gt-i18n";

/**
 * SRP (Smart Repository Protocol, created by Marcus Frossard Teixeira)
 * presentation shared by every client. Pure and deterministic; a warning
 * here is evidence for a human to judge and never blocks anything.
 */

export type SrpBadgeTone = "declared" | "muted" | "error";

export interface SrpBadge {
  readonly label: string | Msg;
  readonly tone: SrpBadgeTone;
}

export function srpBadge(state: SrpProjectState): SrpBadge {
  if (state.status === "no-declaration") {
    return {
      label: msg("SRP · no declaration"),
      tone: state.errors.length > 0 ? "error" : "muted",
    };
  }
  const contracts = state.contracts.length;
  const unknowns = state.unknowns.length;
  return {
    label: msg`SRP · ${plural(
      { contractCount: contracts },
      {
        one: part`${{ contractCount: contracts }} contract`,
        other: part`${{ contractCount: contracts }} contracts`,
      },
    )} · ${plural(
      { unknownCount: unknowns },
      {
        one: part`${{ unknownCount: unknowns }} unknown`,
        other: part`${{ unknownCount: unknowns }} unknowns`,
      },
    )}`,
    tone: state.errors.length > 0 ? "error" : "declared",
  };
}

/** The panel body under the badge: identity, contracts, unknowns, errors. */
export function srpPanelSummaryLines(state: SrpProjectState): ReadonlyArray<string | Msg> {
  const lines: Array<string | Msg> = [];
  if (state.status === "no-declaration") {
    lines.push(
      msg(
        "No .srp/ declaration in this repository. A generated proposal writes nothing until you approve it.",
      ),
    );
  } else {
    if (state.repositoryId !== undefined) {
      lines.push(msg`Repository ${{ repositoryId: state.repositoryId }}`);
    }
    for (const contract of state.contracts) {
      lines.push(
        contract.provider === undefined
          ? msg`${{ identity: contract.identity }} · compatibility ${{ compatibility: contract.compatibility }}`
          : msg`${{ identity: contract.identity }} · provided by ${{ provider: contract.provider }} · compatibility ${{ compatibility: contract.compatibility }}`,
      );
    }
    for (const unknown of state.unknowns) {
      lines.push(msg`Unknown ${{ id: unknown.id }}: ${{ question: unknown.question }}`);
    }
  }
  // Scan findings and declaration errors are server-authored evidence
  // text and stay as written; findings warn, they never block.
  for (const finding of state.scanFindings ?? []) {
    lines.push(`SRP scan (${finding.severity}): ${finding.evidence}`);
  }
  lines.push(...state.errors);
  return lines;
}

/**
 * Warning lines for a checkpoint diff's SRP preflight. Empty when the
 * repository has no declaration or nothing uncovered was touched; a covered
 * touch is named so the absence of a warning is explained, not silent.
 */
export function srpPreflightWarningLines(
  preflight: SrpDiffPreflight | undefined,
): ReadonlyArray<string | Msg> {
  if (preflight === undefined || preflight.status === "no-declaration") return [];
  const lines: Array<string | Msg> = preflight.warnings.map(
    (warning) =>
      msg`SRP ${{ gate: preflight.gate === "blocked" ? "gate blocked" : "warning" }} (${{ severity: warning.severity ?? "warning" }}): ${{ changedPath: warning.changedPath }} touches declared contract ${{ contract: warning.contract }} without an approved covering System Change. ${{ evidence: warning.evidence }}`,
  );
  if (preflight.gate === "blocked" && preflight.requiredAction) {
    lines.push(msg`SRP required action: ${{ requiredAction: preflight.requiredAction }}`);
  }
  if (preflight.coveredBy.length > 0) {
    lines.push(
      msg`SRP: touched contracts are covered by ${{ coveredBy: preflight.coveredBy.join(", ") }}.`,
    );
  }
  return lines;
}

export interface SrpGeneratorThreadPromptInput {
  readonly cwd: string;
  readonly proposalFilePaths: ReadonlyArray<string>;
  readonly unknowns: ReadonlyArray<Pick<SrpUnknownSummary, "id" | "question">>;
}

/**
 * The prompt that starts a native generator thread: the agent already running
 * in T3 does the reading, under the same principles the embedded SRP
 * instruction states. Agent prompts stay in the source language. The thread
 * proposes; only a human approving a proposal writes `.srp/`.
 */
export function buildSrpGeneratorThreadPrompt({
  cwd,
  proposalFilePaths,
  unknowns,
}: SrpGeneratorThreadPromptInput): string {
  const proposalLines =
    proposalFilePaths.length > 0
      ? proposalFilePaths.map((path) => `- ${path}`).join("\n")
      : "- (no proposal generated yet)";
  const unknownLines =
    unknowns.length > 0
      ? unknowns.map((unknown) => `- ${unknown.id}: ${unknown.question}`).join("\n")
      : "- (none recorded yet)";
  return [
    "Generate or update this repository's SRP declaration (.srp/) as a proposal for human review.",
    "",
    `Repository folder: ${cwd}`,
    "",
    "Proposal files already generated by T3 Code (review or improve them, do not apply them):",
    proposalLines,
    "",
    "Formal unknowns already recorded:",
    unknownLines,
    "",
    "Work in stages, and stop at each human approval gate. A stage a human already approved in this thread is not re-asked; name the approval you rely on instead:",
    "1. Intent: state what this declaration or change is for, and what it is not for.",
    "2. Design: the proposed shape (components, contract candidates, formal unknowns, agent limits) with the evidence behind each part. Present it and wait for human approval before planning in detail.",
    "3. Plan: exact file paths to create or change, the declared contracts each step affects, and the verification that will prove each step. Anything unproven is a formal unknown, never a silent assumption.",
    "4. Execution: produce the proposed .srp/ contents under the approved plan. Applying happens only after explicit human approval in T3 Code.",
    "5. Verification: report the evidence you actually ran and read, with what it covers and does not cover. No completion claim without that fresh evidence; a report from an agent or subagent is a claim, not evidence.",
    "",
    "Principles, without exception:",
    "- Evidence only: declare only what repository files, manifests, schemas or tests prove. Cite the evidence for every contract you propose.",
    "- Compatibility is unknown unless evidence proves it. Never claim a contract is compatible, stable or safe to change on inference.",
    "- Anything you cannot prove becomes a formal unknown with an id, a question, an owner and a resolution condition. Never fill a gap with a guess.",
    "- Never write, edit or delete anything under .srp/ yourself, and never apply a proposal. Writing .srp/ requires explicit human approval in T3 Code; your output is a proposal a human reviews.",
    "- Discovering is not authorizing: finding a contract, a consumer or a System Change in the repository does not authorize changing any of them.",
    "",
    "Reply with the current stage's output: intent and design first; after human approval, the plan; then the proposed .srp/ file contents (or a diff against the proposal files above), the evidence behind each contract, every formal unknown you had to record, and the verification evidence with its coverage.",
  ].join("\n");
}
