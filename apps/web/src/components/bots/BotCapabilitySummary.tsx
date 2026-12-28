import {
  BOT_APPROVAL_POLICY_RUNTIME_MODE,
  botApprovalPolicyOfRuntimeMode,
  type BotApprovalPolicy,
} from "@t3tools/contracts/botLifecycle";
import { type RuntimeMode } from "@t3tools/contracts/providerPolicy";
import { T, msg, useGT, useMessages } from "gt-react";
import {
  BotIcon,
  BrainIcon,
  Clock3Icon,
  GlobeIcon,
  KeyRoundIcon,
  PlugIcon,
  ShieldBanIcon,
  ShieldCheckIcon,
  ShieldOffIcon,
  SquareTerminalIcon,
  UsersIcon,
  type LucideIcon,
} from "lucide-react";

import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import type { BotCapability, BotCapabilitySummary } from "./botGuardrails.logic";

const POLICIES: ReadonlyArray<BotApprovalPolicy> = ["autonomous", "auto-review", "supervised"];

const POLICY_COPY = {
  autonomous: {
    label: msg({ context: "bot approval policy" })`Autonomous`,
    description: msg("Uses its allowed tools without asking anyone first."),
    icon: ShieldOffIcon,
  },
  "auto-review": {
    label: msg({ context: "bot approval policy" })`Auto-review`,
    description: msg("Routine actions run on their own; anything else waits for a yes."),
    icon: ShieldCheckIcon,
  },
  supervised: {
    label: msg({ context: "bot approval policy" })`Supervised`,
    description: msg("Asks the person it's working for before commands and file changes."),
    icon: ShieldCheckIcon,
  },
} as const satisfies Record<BotApprovalPolicy, unknown>;

export function useBotApprovalPolicyCopy(runtimeMode: RuntimeMode) {
  const messages = useMessages();
  const copy = POLICY_COPY[botApprovalPolicyOfRuntimeMode(runtimeMode)];
  return { label: messages(copy.label), description: messages(copy.description) };
}

/** The one "how much does it ask" setting; it writes the runtime mode only when changed. */
export function BotApprovalPolicySelect({
  runtimeMode,
  disabled,
  onChange,
}: {
  readonly runtimeMode: RuntimeMode;
  readonly disabled?: boolean;
  readonly onChange: (runtimeMode: RuntimeMode) => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  return (
    <Select
      disabled={disabled ?? false}
      value={botApprovalPolicyOfRuntimeMode(runtimeMode)}
      onValueChange={(policy) => {
        if (policy) onChange(BOT_APPROVAL_POLICY_RUNTIME_MODE[policy]);
      }}
    >
      <SelectTrigger id="bot-approval-policy" aria-label={gt`Approval`} className="min-w-44">
        <SelectValue>
          {(policy: BotApprovalPolicy) => messages(POLICY_COPY[policy].label)}
        </SelectValue>
      </SelectTrigger>
      <SelectPopup>
        {POLICIES.map((policy) => (
          <SelectItem key={policy} value={policy} label={messages(POLICY_COPY[policy].label)}>
            {messages(POLICY_COPY[policy].label)}
          </SelectItem>
        ))}
      </SelectPopup>
    </Select>
  );
}

const CAPABILITY_ICON: Record<BotCapability, LucideIcon> = {
  shell: SquareTerminalIcon,
  brainFiles: BrainIcon,
  browser: GlobeIcon,
  subagents: UsersIcon,
  manageBots: BotIcon,
  routines: Clock3Icon,
  mcpServers: PlugIcon,
  gateway: KeyRoundIcon,
};

function CapabilityText({
  capability,
  mcpServers,
  gatewayName,
}: {
  readonly capability: BotCapability;
  readonly mcpServers: ReadonlyArray<string>;
  readonly gatewayName: string | null;
}) {
  const gt = useGT();
  switch (capability) {
    case "shell":
      return <T>Runs shell commands on its host</T>;
    case "brainFiles":
      return <T>Reads and edits files in its workspace</T>;
    case "browser":
      return <T>Browses the web in its own browser profile</T>;
    case "subagents":
      return <T>Starts helper agents</T>;
    case "manageBots":
      return <T>Creates and messages other bots</T>;
    case "routines":
      return <T>Creates and changes its own routines</T>;
    case "mcpServers":
      return <>{gt`Uses MCP servers: ${{ servers: mcpServers.join(", ") }}`}</>;
    case "gateway":
      return <>{gt`Acts for whoever asked through ${{ gateway: gatewayName ?? "" }}`}</>;
  }
}

/**
 * Plain-language "what this bot can do", shown before the bot is created and in its hub, so a
 * permissive default is visible instead of hidden behind tool globs.
 */
export function BotCapabilityList({
  summary,
  mcpServers,
  gatewayName,
}: {
  readonly summary: BotCapabilitySummary;
  readonly mcpServers: ReadonlyArray<string>;
  readonly gatewayName: string | null;
}) {
  const gt = useGT();
  const messages = useMessages();
  const policy = POLICY_COPY[summary.policy];
  const PolicyIcon = policy.icon;
  return (
    <ul className="space-y-2 text-sm" aria-label={gt`What this bot can do`}>
      <li className="flex items-start gap-2.5">
        <PolicyIcon aria-hidden className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
        <span>
          <span className="font-medium text-foreground">{messages(policy.label)}</span>
          <span className="text-muted-foreground"> · {messages(policy.description)}</span>
        </span>
      </li>
      {summary.capabilities.map((capability) => {
        const Icon = CAPABILITY_ICON[capability];
        return (
          <li key={capability} className="flex items-start gap-2.5 text-foreground">
            <Icon aria-hidden className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
            <span>
              <CapabilityText
                capability={capability}
                mcpServers={mcpServers}
                gatewayName={gatewayName}
              />
            </span>
          </li>
        );
      })}
      <li className="flex items-start gap-2.5 text-muted-foreground">
        <ShieldBanIcon aria-hidden className="mt-0.5 size-4 shrink-0" />
        <span>
          <T>Never uses HR, payroll or payment tools, whatever its settings say.</T>
        </span>
      </li>
    </ul>
  );
}
