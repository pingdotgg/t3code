import {
  CouncilHandoffDiffSummary,
  type CouncilFindingDisposition,
  type CouncilFindingSeverity,
  type CouncilMessageMetadata,
  type CouncilMode,
  type CouncilParticipantRole,
  type CouncilParticipantStatus,
  type CouncilSessionSnapshot,
  type CouncilSessionStatus,
  type ModelSelection,
  type ServerProvider,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { msg, type Msg } from "gt-react";

const decodeDiffSummary = Schema.decodeUnknownOption(CouncilHandoffDiffSummary);

export const COUNCIL_MODE_LABELS: Readonly<Record<CouncilMode, string | Msg>> = {
  ask: msg({ context: "council session mode: independent review" })`Ask`,
  backforth: msg({ context: "council session mode: multi-round critique" })`Back & forth`,
  handoff: msg({ context: "council session mode: isolated builder worktree" })`Hand-off`,
  loop: msg({ context: "council session mode: plan, build, and inspect" })`Loop`,
};

export const COUNCIL_MODE_OPTIONS: ReadonlyArray<CouncilMode> = [
  "ask",
  "backforth",
  "handoff",
  "loop",
];

export const COUNCIL_SESSION_STATUS_LABELS: Readonly<Record<CouncilSessionStatus, string | Msg>> = {
  created: msg({ context: "council session status" })`Created`,
  running: msg({ context: "council session status" })`Running`,
  waiting_approval: msg({ context: "council session status" })`Waiting approval`,
  completed: msg({ context: "council session status" })`Completed`,
  failed: msg({ context: "council session status" })`Failed`,
  cancelled: msg({ context: "council session status" })`Cancelled`,
};

export const COUNCIL_PARTICIPANT_ROLE_LABELS: Readonly<
  Record<CouncilParticipantRole, string | Msg>
> = {
  host: msg({ context: "council participant role" })`Host`,
  reviewer: msg({ context: "council participant role" })`Reviewer`,
  builder: msg({ context: "council participant role" })`Builder`,
  inspector: msg({ context: "council participant role" })`Inspector`,
};

export const COUNCIL_PARTICIPANT_STATUS_LABELS: Readonly<
  Record<CouncilParticipantStatus, string | Msg>
> = {
  pending: msg({ context: "council participant status" })`Pending`,
  ready: msg({ context: "council participant status" })`Ready`,
  running: msg({ context: "council participant status" })`Running`,
  completed: msg({ context: "council participant status" })`Completed`,
  failed: msg({ context: "council participant status" })`Failed`,
  cancelled: msg({ context: "council participant status" })`Cancelled`,
};

export const COUNCIL_FINDING_SEVERITY_LABELS: Readonly<
  Record<CouncilFindingSeverity, string | Msg>
> = {
  high: msg({ context: "council finding severity" })`High`,
  medium: msg({ context: "council finding severity" })`Medium`,
  low: msg({ context: "council finding severity" })`Low`,
};

export const COUNCIL_FINDING_DISPOSITION_LABELS: Readonly<
  Record<CouncilFindingDisposition, string | Msg>
> = {
  pending: msg({ context: "council finding disposition" })`Pending`,
  accepted: msg({ context: "council finding disposition" })`Accepted`,
  rejected: msg({ context: "council finding disposition" })`Rejected`,
  deferred: msg({ context: "council finding disposition" })`Deferred`,
};

export type CouncilBadgeVariant =
  | "outline"
  | "info"
  | "warning"
  | "success"
  | "error"
  | "secondary";

export function councilStatusBadgeVariant(status: CouncilSessionStatus): CouncilBadgeVariant {
  switch (status) {
    case "running":
      return "info";
    case "waiting_approval":
      return "warning";
    case "completed":
      return "success";
    case "failed":
      return "error";
    case "cancelled":
      return "secondary";
    case "created":
      return "outline";
  }
}

export function councilStatusDotClass(status: CouncilSessionStatus): string {
  switch (status) {
    case "running":
      return "bg-sky-500";
    case "waiting_approval":
      return "bg-amber-500";
    case "completed":
      return "bg-emerald-500";
    case "failed":
      return "bg-destructive";
    case "cancelled":
      return "bg-muted-foreground/50";
    case "created":
      return "bg-muted-foreground/40";
  }
}

export interface CouncilModelOption {
  readonly key: string;
  readonly label: string;
  readonly selection: ModelSelection;
}

export function collectCouncilModelOptions(
  providers: ReadonlyArray<ServerProvider> | null | undefined,
): ReadonlyArray<CouncilModelOption> {
  if (!providers) return [];
  const options: Array<CouncilModelOption> = [];
  for (const provider of providers) {
    if (
      !provider.enabled ||
      !provider.installed ||
      provider.status === "disabled" ||
      provider.status === "error" ||
      provider.auth.status === "unauthenticated" ||
      provider.availability === "unavailable"
    ) {
      continue;
    }
    const providerName = provider.displayName ?? provider.driver;
    for (const model of provider.models) {
      options.push({
        key: JSON.stringify([provider.instanceId, model.slug]),
        label: `${providerName} · ${model.shortName ?? model.name}`,
        selection: {
          instanceId: provider.instanceId,
          model: model.slug,
        },
      });
    }
  }
  return options;
}

export function readMetadataString(
  metadata: CouncilMessageMetadata | null | undefined,
  key: string,
): string | null {
  if (!metadata || !Object.hasOwn(metadata, key)) return null;
  const value = metadata[key];
  return typeof value === "string" ? value : null;
}

export function readMetadataDiffSummary(
  metadata: CouncilMessageMetadata | null | undefined,
): CouncilHandoffDiffSummary | null {
  if (!metadata || !Object.hasOwn(metadata, "diffSummary")) return null;
  const raw = metadata.diffSummary;
  if (raw === null || raw === undefined) return null;
  return Option.getOrNull(decodeDiffSummary(raw));
}

export type CouncilLoopGate =
  | { readonly kind: "plan"; readonly planSha256: string }
  | {
      readonly kind: "final";
      readonly planSha256: string | null;
      readonly inspectionSha256: string;
    };

export function extractLoopGate(snapshot: CouncilSessionSnapshot): CouncilLoopGate | null {
  if (snapshot.session.mode !== "loop" || snapshot.session.status !== "waiting_approval") {
    return null;
  }
  const inspectionMessage = snapshot.messages.findLast(
    (message) => message.metadata?.kind === "loop_inspection",
  );
  if (inspectionMessage !== undefined) {
    const inspectionSha256 = readMetadataString(inspectionMessage.metadata, "inspectionSha256");
    if (inspectionSha256 !== null) {
      return {
        kind: "final",
        planSha256: readMetadataString(inspectionMessage.metadata, "planSha256"),
        inspectionSha256,
      };
    }
  }
  const planMessage = snapshot.messages.findLast(
    (message) => message.metadata?.kind === "loop_plan",
  );
  const planSha256 = readMetadataString(planMessage?.metadata, "planSha256");
  if (planSha256 !== null) {
    return { kind: "plan", planSha256 };
  }
  return null;
}
