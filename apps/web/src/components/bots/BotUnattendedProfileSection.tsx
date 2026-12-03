import {
  DEFAULT_UNATTENDED_WORK_PROFILE,
  type EnvironmentId,
  type UnattendedIntegrationAccess,
  type UnattendedWorkProfile,
} from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import type { ChangeEvent } from "react";

import { useEnvironmentSettings } from "../../hooks/useSettings";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import type { BotDraft } from "./botPage.logic";

const ACCESS_LABELS: Record<UnattendedIntegrationAccess, string> = {
  read_only: "Read-only (default)",
  draft_with_approval: "Draft with approval",
  write_with_approval: "Write with approval",
};
const ACCESS_MODES = ["read_only", "draft_with_approval", "write_with_approval"] as const;

/**
 * Guardrails for bots that run without a person watching. Rendered only when the
 * lab is on; while off the form is byte-for-byte what it was.
 */
export function BotUnattendedProfileSection({
  environmentId,
  draft,
  setDraft,
}: {
  readonly environmentId: EnvironmentId;
  readonly draft: BotDraft;
  readonly setDraft: (update: (current: BotDraft) => BotDraft) => void;
}) {
  const featureEnabled = useEnvironmentSettings(
    environmentId,
    (settings) => settings.botUnattendedProfileEnabled,
  );
  const gt = useGT();
  if (!featureEnabled) return null;

  const profile = draft.unattendedProfile ?? DEFAULT_UNATTENDED_WORK_PROFILE;
  const update = (patch: Partial<UnattendedWorkProfile>) =>
    setDraft((current) => ({
      ...current,
      unattendedProfile: { ...profile, ...patch },
    }));
  const numberInput =
    (key: "maxRunsPerDay" | "maxDurationMinutes" | "maxConcurrentRuns") =>
    (event: ChangeEvent<HTMLInputElement>) => {
      const value = Math.floor(Number(event.target.value));
      if (Number.isFinite(value) && value >= 1) update({ [key]: value });
    };

  return (
    <div
      className="space-y-3 rounded-lg border border-border/60 p-3"
      data-testid="unattended-profile-section"
    >
      <div className="flex items-center justify-between gap-2">
        <Label htmlFor="bot-unattended-enabled">
          <T>Enable unattended work guardrails</T>
        </Label>
        <Switch
          id="bot-unattended-enabled"
          checked={profile.enabled}
          onCheckedChange={(enabled) => update({ enabled })}
        />
      </div>
      {profile.enabled ? (
        <div className="space-y-3">
          <div className="space-y-1.5">
            <Label htmlFor="bot-unattended-access">
              <T>Integration access</T>
            </Label>
            <Select
              value={profile.integrationAccess}
              onValueChange={(value) =>
                update({ integrationAccess: value as UnattendedIntegrationAccess })
              }
            >
              <SelectTrigger id="bot-unattended-access" className="w-full">
                <SelectValue>{ACCESS_LABELS[profile.integrationAccess]}</SelectValue>
              </SelectTrigger>
              <SelectPopup>
                {ACCESS_MODES.map((mode) => (
                  <SelectItem key={mode} value={mode}>
                    {ACCESS_LABELS[mode]}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="bot-unattended-identity">
              <T>Least-privilege identity</T>
            </Label>
            <Input
              id="bot-unattended-identity"
              value={profile.identityLabel ?? ""}
              placeholder={gt("e.g. github-triage-readonly")}
              onChange={(event) => {
                const value = event.target.value.trim();
                if (value.length === 0) {
                  // optionalKey cannot be written as undefined; drop the key instead.
                  const { identityLabel: _cleared, ...rest } = profile;
                  setDraft((current) => ({ ...current, unattendedProfile: rest }));
                } else {
                  update({
                    identityLabel: value as NonNullable<UnattendedWorkProfile["identityLabel"]>,
                  });
                }
              }}
            />
          </div>

          <div className="grid grid-cols-3 gap-2">
            <div className="space-y-1.5">
              <Label htmlFor="bot-unattended-max-runs">
                <T>Max runs per 24h</T>
              </Label>
              <Input
                id="bot-unattended-max-runs"
                type="number"
                min={1}
                max={500}
                value={profile.maxRunsPerDay}
                onChange={numberInput("maxRunsPerDay")}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="bot-unattended-max-duration">
                <T>Max duration (minutes)</T>
              </Label>
              <Input
                id="bot-unattended-max-duration"
                type="number"
                min={1}
                max={240}
                value={profile.maxDurationMinutes}
                onChange={numberInput("maxDurationMinutes")}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="bot-unattended-max-concurrent">
                <T>Max concurrent runs</T>
              </Label>
              <Input
                id="bot-unattended-max-concurrent"
                type="number"
                min={1}
                max={10}
                value={profile.maxConcurrentRuns}
                onChange={numberInput("maxConcurrentRuns")}
              />
            </div>
          </div>

          <div className="flex items-center justify-between gap-2">
            <Label htmlFor="bot-unattended-approval">
              <T>Require separate approval for external writes</T>
            </Label>
            <Switch
              id="bot-unattended-approval"
              checked={profile.requireApprovalForExternalWrites}
              onCheckedChange={(requireApprovalForExternalWrites) =>
                update({ requireApprovalForExternalWrites })
              }
            />
          </div>

          <p className="text-xs text-muted-foreground">
            <T>
              Runs past these limits do not run, and the task shows why it was skipped. A run still
              going at the duration limit is interrupted. Providers do not report reliable dollar
              cost, so there is no dollar cap: run count, duration, and concurrency are the enforced
              limits.
            </T>
          </p>

          {draft.approvalMode === "full" ? (
            <p className="text-xs text-destructive-foreground" role="alert">
              <T>
                Unattended guardrails cannot be used with Full access. Switch approval mode to Ask
                or Auto-safe.
              </T>
            </p>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
