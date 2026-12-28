import { teamRelayBotState } from "@t3tools/contracts/teamRelay";
import { type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { type TruSphereProfileClaims } from "@t3tools/contracts/trusphere";
import { type WorkspaceProfile } from "@t3tools/contracts/workspaceProfile";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import { BotIcon } from "lucide-react";
import { useState, type ReactNode } from "react";

import {
  persistClientSettingsUpdate,
  useClientSettings,
  useClientSettingsHydrationStatus,
} from "../../hooks/useSettings";
import { workspaceAreaProps } from "../../lib/workspaceFocus";
import { completeOnboarding } from "../../onboarding/firstRun";
import { useEnvironmentIdentities, useEnvironments } from "../../state/environments";
import { useEnvironmentQuery } from "../../state/query";
import { teamRelayEnvironment } from "../../state/teamRelay";
import { useTeamRelayChatEnvironmentId } from "../teamRelay/teamRelayAvailability";
import { Button } from "../ui/button";
import { Radio, RadioGroup } from "../ui/radio-group";
import { SidebarInset } from "../ui/sidebar";
import { toastManager } from "../ui/toast";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { TruSphereSignIn } from "./TruSphereSignIn";
import {
  suggestedWorkspaceProfile,
  WORKSPACE_PROFILE_DESCRIPTIONS,
  WORKSPACE_PROFILE_LABELS,
  WORKSPACE_PROFILE_ORDER,
  WORKSPACE_PROFILE_PLANS,
  workspaceProfileAvailability,
  workspaceProfileLanding,
} from "./workspaceProfile.logic";

/**
 * First-run focus: sign in to the org (Messaging is always on, so this never asks whether to
 * turn it on), pick one of five focuses, and land where that focus starts. Engineers go on to
 * agent and project setup (`children`). Keyed on the profile alone: the first-run gate marks
 * existing workspaces done, and only it and Settings' re-run reach plain `/welcome`.
 */
export function WelcomeFocusStep({
  enabled,
  children,
}: {
  readonly enabled: boolean;
  readonly children: ReactNode;
}) {
  const hydrated = useClientSettingsHydrationStatus() === "ready";
  const profile = useClientSettings((settings) => settings.workspaceProfile);
  if (!enabled || !hydrated || profile !== null) return children;
  return <FocusFlow />;
}

type Stage =
  | { readonly kind: "sign-in" }
  | { readonly kind: "focus" }
  | { readonly kind: "ready"; readonly profile: FinishingProfile };

type FinishingProfile = Exclude<WorkspaceProfile, "engineer">;

function FocusFlow() {
  const gt = useGT();
  const messages = useMessages();
  const navigate = useNavigate();
  const relayEnvironmentId = useTeamRelayChatEnvironmentId();
  const statusQuery = useEnvironmentQuery(
    relayEnvironmentId === null
      ? null
      : teamRelayEnvironment.status({ environmentId: relayEnvironmentId, input: {} }),
  );
  const status = statusQuery.data;
  const connected = status?.state === "connected";
  const [claims, setClaims] = useState<TruSphereProfileClaims | null>(null);
  const [skippedSignIn, setSkippedSignIn] = useState(false);
  const [picked, setPicked] = useState<WorkspaceProfile | null>(null);
  const [ready, setReady] = useState<FinishingProfile | null>(null);
  const [saving, setSaving] = useState(false);

  const stage: Stage =
    relayEnvironmentId !== null && !connected && !skippedSignIn
      ? { kind: "sign-in" }
      : ready !== null
        ? { kind: "ready", profile: ready }
        : { kind: "focus" };
  const suggested = suggestedWorkspaceProfile({ status, claims });
  const selected =
    picked !== null && workspaceProfileAvailability(picked, status).available ? picked : suggested;

  const save = async (profile: WorkspaceProfile, finish: boolean, to?: string) => {
    setSaving(true);
    const saved = await (async () => {
      await persistClientSettingsUpdate((current) => ({ ...current, workspaceProfile: profile }));
      if (!finish) return;
      await completeOnboarding();
      await navigate({ href: to ?? workspaceProfileLanding(profile, status), replace: true });
    })().then(
      () => true,
      () => false,
    );
    setSaving(false);
    if (!saved) {
      toastManager.add({
        type: "error",
        title: gt`Couldn't save your focus`,
        description: gt`Try again.`,
      });
    }
  };

  return (
    <SidebarInset
      {...workspaceAreaProps("home", 1, gt`Welcome`)}
      role="main"
      className="h-dvh min-h-0 overflow-hidden overscroll-y-none"
    >
      <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-background">
        <WorkspacePageHeader electron />
        <div className="flex min-h-0 flex-1 overflow-y-auto scrollbar-gutter-both px-5 pt-3 pb-10">
          <div className="m-auto w-full max-w-120">
            {stage.kind === "sign-in" && relayEnvironmentId !== null ? (
              <SignInStage
                environmentId={relayEnvironmentId}
                checking={status === null && statusQuery.error === null}
                relayUrl={status?.url ?? null}
                onReturn={statusQuery.refresh}
                onSignedIn={(next) => {
                  setClaims(next);
                  statusQuery.refresh();
                }}
                onSkip={() => setSkippedSignIn(true)}
              />
            ) : stage.kind === "focus" ? (
              <>
                <h1 className="text-3xl font-semibold tracking-tight text-foreground">
                  <T>What will you do most in The Hub?</T>
                </h1>
                <p className="mt-2.5 text-sm text-muted-foreground">
                  {connected && status?.identity
                    ? gt`Signed in as ${{ name: status.identity.displayName }}. This picks where The Hub opens; Code, Messaging and Bots stay one click away. Change it any time in Settings → General.`
                    : gt`This picks where The Hub opens; Code, Messaging and Bots stay one click away. Change it any time in Settings → General.`}
                </p>
                <RadioGroup
                  className="mt-6"
                  value={selected}
                  aria-label={gt`Workspace focus`}
                  onValueChange={(value) => {
                    const next = WORKSPACE_PROFILE_ORDER.find((profile) => profile === value);
                    if (next !== undefined) setPicked(next);
                  }}
                >
                  {WORKSPACE_PROFILE_ORDER.map((profile) => {
                    const availability = workspaceProfileAvailability(profile, status);
                    return (
                      <label
                        key={profile}
                        className="flex cursor-pointer items-start gap-3 rounded-lg border border-border px-3 py-3 has-data-disabled:cursor-not-allowed has-data-disabled:opacity-64 has-data-checked:border-primary"
                      >
                        <Radio
                          value={profile}
                          disabled={!availability.available}
                          className="mt-0.5"
                        />
                        <span className="flex min-w-0 flex-col gap-0.5">
                          <span className="text-sm font-medium text-foreground">
                            {messages(WORKSPACE_PROFILE_LABELS[profile])}
                          </span>
                          <span className="text-xs text-muted-foreground">
                            {availability.available
                              ? messages(WORKSPACE_PROFILE_DESCRIPTIONS[profile])
                              : availability.reason === "needs-admin"
                                ? gt`Requires the Org admin role on your org's Messaging.`
                                : gt`Requires the compliance officer grant on your org's Messaging.`}
                          </span>
                        </span>
                      </label>
                    );
                  })}
                </RadioGroup>
                <div className="mt-6 flex justify-end">
                  <Button
                    disabled={saving}
                    onClick={() =>
                      selected === "engineer" ? void save(selected, false) : setReady(selected)
                    }
                  >
                    <T>Continue</T>
                  </Button>
                </div>
              </>
            ) : stage.kind === "ready" ? (
              <ReadyStage
                profile={stage.profile}
                environmentId={connected ? relayEnvironmentId : null}
                saving={saving}
                onBack={() => setReady(null)}
                onFinish={(to) => void save(stage.profile, true, to)}
              />
            ) : null}
          </div>
        </div>
      </div>
    </SidebarInset>
  );
}

function SignInStage({
  environmentId,
  checking,
  relayUrl,
  onReturn,
  onSignedIn,
  onSkip,
}: {
  readonly environmentId: EnvironmentId;
  readonly checking: boolean;
  readonly relayUrl: string | null;
  readonly onReturn: () => void;
  readonly onSignedIn: (claims: TruSphereProfileClaims | null) => void;
  readonly onSkip: () => void;
}) {
  const gt = useGT();
  const { environments } = useEnvironments();
  const serverLabel =
    useEnvironmentIdentities().find((identity) => identity.environmentId === environmentId)
      ?.label ?? null;
  const truSphereConfigured =
    (environments.find((environment) => environment.environmentId === environmentId)?.serverConfig
      ?.settings.teamRelayTruSphereUrl ?? "") !== "";
  return (
    <>
      <h1 className="text-3xl font-semibold tracking-tight text-foreground">
        <T>Sign in to your org</T>
      </h1>
      <p className="mt-2.5 text-sm text-muted-foreground">
        <T>Messaging lets you talk with teammates and your org's team bots.</T>
      </p>
      <dl className="mt-4 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-xs text-muted-foreground">
        {serverLabel ? (
          <>
            <dt>
              <T>Server</T>
            </dt>
            <dd className="truncate text-foreground">{serverLabel}</dd>
          </>
        ) : null}
        {relayUrl ? (
          <>
            <dt>
              <T>Messaging</T>
            </dt>
            <dd className="truncate text-foreground">{relayUrl}</dd>
          </>
        ) : null}
      </dl>
      <div className="mt-6">
        {checking ? (
          <p className="text-sm text-muted-foreground" aria-live="polite">
            <T>Checking your org sign-in…</T>
          </p>
        ) : truSphereConfigured ? (
          <TruSphereSignIn
            environmentId={environmentId}
            onReturn={onReturn}
            onSignedIn={onSignedIn}
          />
        ) : (
          <p className="text-sm text-muted-foreground">
            {gt`This server has no TruSphere sign-in set up yet. You can sign in later from Settings → Messaging.`}
          </p>
        )}
      </div>
      <div className="mt-4 flex justify-center">
        <Button variant="ghost" size="sm" onClick={onSkip}>
          <T>Continue without signing in</T>
        </Button>
      </div>
    </>
  );
}

function ReadyStage({
  profile,
  environmentId,
  saving,
  onBack,
  onFinish,
}: {
  readonly profile: FinishingProfile;
  /** The relay environment, once signed in; its live team bots are the suggestions. */
  readonly environmentId: EnvironmentId | null;
  readonly saving: boolean;
  readonly onBack: () => void;
  readonly onFinish: (to?: string) => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const suggests = WORKSPACE_PROFILE_PLANS[profile].suggests;
  return (
    <>
      <h1 className="text-3xl font-semibold tracking-tight text-foreground">
        {gt`Set up for ${{ focus: messages(WORKSPACE_PROFILE_LABELS[profile]) }}`}
      </h1>
      <p className="mt-2.5 text-sm text-muted-foreground">
        {profile === "employee"
          ? gt`The Hub opens on Messaging. Your channels and direct messages are there.`
          : profile === "bot_builder"
            ? gt`The Hub opens on Bots, where you build bots, run them on this computer or on TruSphere, and watch them work.`
            : profile === "org_admin"
              ? gt`The Hub opens on Messaging → People, with invites and team bot approvals.`
              : gt`The Hub opens on Messaging → Compliance. Holds, searches and the audit log stay locked until you verify your identity again there.`}
      </p>
      {suggests === "org-bots" || suggests === "create-bot" ? (
        <OrgBotSuggestions environmentId={environmentId} />
      ) : null}
      <div className="mt-6 flex flex-wrap items-center justify-between gap-2">
        <Button variant="ghost" disabled={saving} onClick={onBack}>
          <T>Back</T>
        </Button>
        <div className="flex flex-wrap gap-2">
          {suggests === "create-bot" ? (
            <>
              <Button variant="outline" disabled={saving} onClick={() => onFinish()}>
                <T>Finish without a bot</T>
              </Button>
              <Button disabled={saving} onClick={() => onFinish("/bots/new")}>
                <T>Create a bot</T>
              </Button>
            </>
          ) : suggests === "bot-approvals" ? (
            <>
              <Button variant="outline" disabled={saving} onClick={() => onFinish("/bots/org")}>
                <T>Review team bots</T>
              </Button>
              <Button disabled={saving} onClick={() => onFinish()}>
                <T>Finish</T>
              </Button>
            </>
          ) : (
            <Button disabled={saving} onClick={() => onFinish()}>
              <T>Finish</T>
            </Button>
          )}
        </div>
      </div>
    </>
  );
}

/** Team bots the org already runs, live from the relay; never a fixed list. */
function OrgBotSuggestions({ environmentId }: { readonly environmentId: EnvironmentId | null }) {
  const bots = useEnvironmentQuery(
    environmentId === null ? null : teamRelayEnvironment.bots({ environmentId, input: {} }),
  );
  if (environmentId === null) return null;
  const live = (bots.data ?? [])
    .filter((bot) => bot.kind === "team" && teamRelayBotState(bot) === "live")
    .slice(0, 5);
  if (live.length === 0) return null;
  return (
    <section className="mt-6">
      <h2 className="text-sm font-medium text-foreground">
        <T>Team bots in your org</T>
      </h2>
      <ul className="mt-2 flex flex-col gap-1">
        {live.map((bot) => (
          <li
            key={bot.pubkey}
            className="flex items-center gap-2 rounded-md border border-border px-3 py-2 text-sm"
          >
            <BotIcon className="size-4 text-muted-foreground" aria-hidden />
            <span className="truncate">{bot.name}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}
