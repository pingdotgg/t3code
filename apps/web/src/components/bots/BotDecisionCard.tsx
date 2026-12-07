import {
  DEFAULT_BOT_PROTECTED_DOMAINS,
  type BotDecision,
  type BotDecisionActionKind,
  type BotDecisionId,
  type BotDecisionResolveInput,
  type BotDecisionRisk,
  type BotDecisionState,
} from "@t3tools/contracts";
import { msg, T, useGT, useMessages } from "gt-react";
import {
  CheckCircle2Icon,
  ClockIcon,
  LockIcon,
  ShieldAlertIcon,
  ShieldCheckIcon,
  SlidersHorizontalIcon,
  TriangleAlertIcon,
  XCircleIcon,
} from "lucide-react";
import { useState } from "react";

import { Alert, AlertDescription, AlertTitle } from "../ui/alert";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { Input } from "../ui/input";

const RISK_BADGES: Readonly<
  Record<
    BotDecisionRisk,
    { readonly label: string; readonly variant: "secondary" | "warning" | "error" }
  >
> = {
  low: { label: msg("Low risk"), variant: "secondary" },
  medium: { label: msg("Medium risk"), variant: "warning" },
  high: { label: msg("High risk"), variant: "error" },
};

const ACTION_KIND_LABELS: Readonly<Record<BotDecisionActionKind, string>> = {
  mcp_tool: msg("Service tool"),
  launch_thread: msg("Worker thread"),
  merge_pr: msg("Merge PR"),
  deploy: msg("Deploy"),
  custom: msg("Action"),
};

type SettledDecisionState = Exclude<BotDecisionState, "pending">;

const SETTLED_PRESENTATION: Readonly<
  Record<
    SettledDecisionState,
    {
      readonly label: string;
      readonly alertVariant: "success" | "info" | "warning" | "default";
      readonly badgeVariant: "success" | "info" | "warning" | "secondary";
    }
  >
> = {
  approved: { label: msg("Approved"), alertVariant: "success", badgeVariant: "success" },
  approved_auto: {
    label: msg("Approved & auto-allowed"),
    alertVariant: "success",
    badgeVariant: "success",
  },
  tweaked: { label: msg("Tweaked"), alertVariant: "info", badgeVariant: "info" },
  rejected: { label: msg("Rejected"), alertVariant: "default", badgeVariant: "secondary" },
  expired: { label: msg("Expired"), alertVariant: "warning", badgeVariant: "warning" },
};

function isProtectedActionClass(
  actionClass: string,
  protectedDomains: ReadonlyArray<string>,
): boolean {
  const normalizedClass = actionClass.trim().toLowerCase();
  if (normalizedClass.length === 0) return false;
  const segments = normalizedClass.split(/[.:/_\-\s]+/).filter((part) => part.length > 0);
  for (const rawDomain of protectedDomains) {
    const domain = rawDomain.trim().toLowerCase();
    if (domain.length === 0) continue;
    if (normalizedClass === domain || segments.includes(domain)) return true;
  }
  return false;
}

function formatProposedAction(rawJson: string): string {
  const trimmed = rawJson.trim();
  if (trimmed.length === 0) return "";
  try {
    return JSON.stringify(JSON.parse(trimmed), null, 2);
  } catch {
    return trimmed;
  }
}

function buildKeyedEvidence(
  evidence: ReadonlyArray<string>,
): ReadonlyArray<{ readonly key: string; readonly text: string }> {
  const seen = new Map<string, number>();
  return evidence.map((text) => {
    const count = (seen.get(text) ?? 0) + 1;
    seen.set(text, count);
    return { key: count === 1 ? text : `${text}::${count}`, text };
  });
}

export interface BotDecisionCardProps {
  readonly decision: BotDecision;
  readonly onResolve: (input: BotDecisionResolveInput) => void;
  readonly busy?: boolean;
  /** Domains that always require manual approval (defaults to DEFAULT_BOT_PROTECTED_DOMAINS). */
  readonly protectedDomains?: ReadonlyArray<string>;
  /** `glass` when the card floats over the chat timeline. */
  readonly surface?: "default" | "glass";
}

export function BotDecisionCard({
  decision,
  onResolve,
  busy = false,
  protectedDomains = DEFAULT_BOT_PROTECTED_DOMAINS,
  surface = "default",
}: BotDecisionCardProps) {
  const gt = useGT();
  const m = useMessages();
  const [tweakDraft, setTweakDraft] = useState<{
    readonly decisionId: BotDecisionId;
    readonly note: string;
  } | null>(null);

  if (decision.state !== "pending") {
    const settled = SETTLED_PRESENTATION[decision.state];
    return (
      <Alert
        variant={settled.alertVariant}
        surface={surface}
        controlAlignment="first-line"
        data-slot="bot-decision-card"
        data-state={decision.state}
      >
        {decision.state === "rejected" ? (
          <XCircleIcon />
        ) : decision.state === "expired" ? (
          <ClockIcon />
        ) : decision.state === "tweaked" ? (
          <SlidersHorizontalIcon />
        ) : (
          <CheckCircle2Icon />
        )}
        <AlertTitle>
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="min-w-0 truncate">{decision.title}</span>
            <Badge variant={settled.badgeVariant} size="sm">
              {m(settled.label)}
            </Badge>
            <Badge variant="outline" size="sm">
              {decision.actionClass}
            </Badge>
          </div>
        </AlertTitle>
        {decision.resolutionNote ? (
          <AlertDescription>
            <p className="text-xs">{decision.resolutionNote}</p>
          </AlertDescription>
        ) : null}
      </Alert>
    );
  }

  const riskBadge = RISK_BADGES[decision.risk];
  const isProtected = isProtectedActionClass(decision.actionClass, protectedDomains);
  const canAutoAllow = decision.risk !== "high" && !isProtected && decision.actionKind !== "custom";
  const proposedPreview = formatProposedAction(decision.proposedActionJson);
  const evidenceItems = buildKeyedEvidence(decision.evidence);
  const hasDetails = evidenceItems.length > 0 || proposedPreview.length > 0;
  const tweakOpen = tweakDraft !== null && tweakDraft.decisionId === decision.id;
  const tweakNote = tweakOpen ? tweakDraft.note : "";
  const trimmedNote = tweakNote.trim();

  const alertVariant =
    decision.risk === "high" ? "warning" : decision.risk === "medium" ? "info" : "default";

  return (
    <Alert
      variant={alertVariant}
      surface={surface}
      controlAlignment="first-line"
      data-slot="bot-decision-card"
      data-state="pending"
      data-risk={decision.risk}
    >
      {decision.risk === "high" ? (
        <ShieldAlertIcon />
      ) : decision.risk === "medium" ? (
        <TriangleAlertIcon />
      ) : (
        <ShieldCheckIcon />
      )}
      <AlertTitle>
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="min-w-0">{decision.title}</span>
          <Badge variant={riskBadge.variant} size="sm">
            {m(riskBadge.label)}
          </Badge>
          <Badge variant="outline" size="sm">
            {decision.actionClass}
          </Badge>
          {isProtected ? (
            <Badge variant="warning" size="sm">
              <LockIcon />
              <T>Protected</T>
            </Badge>
          ) : null}
        </div>
      </AlertTitle>
      <AlertDescription>
        {decision.summary.length > 0 ? (
          <p className="text-xs leading-relaxed">{decision.summary}</p>
        ) : null}

        {hasDetails ? (
          <Collapsible>
            <CollapsibleTrigger render={<Button size="xs" variant="ghost-muted" />}>
              {decision.evidence.length > 0
                ? gt("Evidence & proposed action ({count})", { count: decision.evidence.length })
                : gt("Proposed action")}
            </CollapsibleTrigger>
            <CollapsiblePanel>
              <div className="flex flex-col gap-2 pt-2">
                {evidenceItems.length > 0 ? (
                  <div className="flex flex-col gap-1">
                    <span className="text-2xs font-medium text-foreground">
                      <T>Evidence</T>
                    </span>
                    <ul className="flex list-disc flex-col gap-1 ps-4 text-xs text-muted-foreground">
                      {evidenceItems.map((item) => (
                        <li key={item.key}>{item.text}</li>
                      ))}
                    </ul>
                  </div>
                ) : null}
                {proposedPreview.length > 0 ? (
                  <div className="flex flex-col gap-1">
                    <div className="flex items-center gap-1.5">
                      <span className="text-2xs font-medium text-foreground">
                        <T>Proposed action</T>
                      </span>
                      <Badge variant="secondary" size="sm">
                        {m(ACTION_KIND_LABELS[decision.actionKind])}
                      </Badge>
                    </div>
                    <pre className="max-h-36 overflow-auto rounded-md border border-border bg-muted/40 p-2 font-mono text-2xs leading-relaxed whitespace-pre-wrap break-words text-foreground">
                      {proposedPreview}
                    </pre>
                  </div>
                ) : null}
              </div>
            </CollapsiblePanel>
          </Collapsible>
        ) : null}

        {tweakOpen ? (
          <form
            className="flex flex-wrap items-center gap-1.5 pt-1"
            onSubmit={(event) => {
              event.preventDefault();
              if (trimmedNote.length === 0 || busy) return;
              onResolve({
                decisionId: decision.id,
                resolution: "tweak",
                note: trimmedNote,
              });
              setTweakDraft(null);
            }}
          >
            <div className="min-w-44 flex-1">
              <Input
                size="sm"
                autoFocus
                aria-label={gt("Tweak instructions")}
                placeholder={gt("Tell the bot what to adjust…")}
                value={tweakNote}
                disabled={busy}
                onChange={(event) =>
                  setTweakDraft({ decisionId: decision.id, note: event.target.value })
                }
              />
            </div>
            <Button size="xs" type="submit" disabled={busy || trimmedNote.length === 0}>
              <T>Send tweak</T>
            </Button>
            <Button size="xs" variant="ghost" disabled={busy} onClick={() => setTweakDraft(null)}>
              <T>Cancel</T>
            </Button>
          </form>
        ) : null}

        <div className="flex flex-wrap items-center gap-1.5 pt-1">
          <Button
            size="xs"
            disabled={busy}
            onClick={() => onResolve({ decisionId: decision.id, resolution: "approve" })}
          >
            <T>Approve</T>
          </Button>
          {canAutoAllow ? (
            <Button
              size="xs"
              variant="outline"
              disabled={busy}
              onClick={() => onResolve({ decisionId: decision.id, resolution: "approve_auto" })}
            >
              <T>Approve & auto-allow</T>
            </Button>
          ) : null}
          <Button
            size="xs"
            variant={tweakOpen ? "secondary" : "outline"}
            disabled={busy}
            onClick={() =>
              setTweakDraft((current) =>
                current !== null && current.decisionId === decision.id
                  ? null
                  : { decisionId: decision.id, note: "" },
              )
            }
          >
            <T>Tweak</T>
          </Button>
          <Button
            size="xs"
            variant="ghost-destructive"
            disabled={busy}
            onClick={() => onResolve({ decisionId: decision.id, resolution: "reject" })}
          >
            <T>Reject</T>
          </Button>
        </div>
      </AlertDescription>
    </Alert>
  );
}
