import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { TeamInviteJoinResult } from "@t3tools/client-runtime/team";
import {
  parseTeamJoinLink,
  normalizeTeamPseudo,
  type TeamInvitePreviewResult,
  type TeamRole,
} from "@t3tools/contracts";
import { T, useGT, Var } from "gt-react";
import { useEffect, useEffectEvent, useState, type FormEvent } from "react";

import { isElectron } from "~/env";
import { m } from "~/i18n/messages";
import { previewTeamInvite, redeemTeamInvite } from "~/state/team";
import { useAtomCommand } from "~/state/use-atom-command";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { openTeamGitHubOnboarding } from "./teamGitHubOnboardingState";
import { Spinner } from "../ui/spinner";

export function formatTeamRoleLabel(role: TeamRole, gt: ReturnType<typeof useGT>): string {
  switch (role) {
    case "owner":
      return gt("Owner", { $context: "team member role" });
    case "admin":
      return gt("Admin", { $context: "team member role" });
    case "modo":
      return gt("Modo", { $context: "team member role" });
    case "regular":
      return gt("Regular", { $context: "team member role" });
  }
}

export function TeamJoinForm({
  initialServerUrl,
  initialToken,
  initialPseudo,
  sameOriginOnly = false,
  onJoined,
  onCancel,
  onSubmittingChange,
}: {
  readonly initialServerUrl: string;
  readonly initialToken: string;
  readonly initialPseudo: string | null;
  readonly sameOriginOnly?: boolean;
  readonly onJoined: (result: TeamInviteJoinResult) => void;
  readonly onCancel?: () => void;
  readonly onSubmittingChange?: (submitting: boolean) => void;
}) {
  const gt = useGT();
  const hasInitialInvite = initialServerUrl.trim().length > 0 && initialToken.trim().length > 0;
  const [serverUrl, setServerUrl] = useState(
    initialServerUrl || (!isElectron ? window.location.origin : ""),
  );
  const [token, setToken] = useState(initialToken);
  const [pseudo, setPseudo] = useState(initialPseudo ?? "");
  const [preview, setPreview] = useState<Omit<TeamInvitePreviewResult, "teamId"> | null>(null);
  const [previewing, setPreviewing] = useState(hasInitialInvite);
  const [submitting, setSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const runPreview = useAtomCommand(previewTeamInvite, { reportFailure: false });
  const runRedeem = useAtomCommand(redeemTeamInvite, { reportFailure: false });

  const fetchPreview = useEffectEvent((targetServerUrl: string, targetToken: string) =>
    runPreview({
      serverUrl: targetServerUrl.trim(),
      token: targetToken.trim(),
    }),
  );

  const applyPreviewResult = useEffectEvent((result: Awaited<ReturnType<typeof runPreview>>) => {
    setPreviewing(false);
    if (result._tag === "Success") {
      setPreview(result.value);
      if (result.value.prefilledPseudo) {
        setPseudo((current) =>
          current.trim().length === 0 ? (result.value.prefilledPseudo ?? "") : current,
        );
      }
      return;
    }
    if (isAtomCommandInterrupted(result)) return;
    const error = squashAtomCommandFailure(result);
    setErrorMessage(thrownErrorMessage(error, m) ?? gt("Could not verify this team invite."));
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads invite preview metadata when opening a team join link
  useEffect(() => {
    if (!hasInitialInvite && !token.startsWith("t3team_reconnect_")) return;
    let cancelled = false;
    void fetchPreview(serverUrl, token).then((result) => {
      if (!cancelled) applyPreviewResult(result);
    });
    return () => {
      cancelled = true;
    };
  }, [hasInitialInvite, serverUrl, token]);

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const trimmedServer = serverUrl.trim();
    const parsedInvite = parseTeamJoinLink(token);
    const trimmedToken = parsedInvite?.token ?? token.trim();
    const normalizedPseudo = normalizeTeamPseudo(pseudo);
    if (trimmedServer.length === 0) {
      setErrorMessage(gt("Enter a team server URL."));
      return;
    }
    if (trimmedToken.length === 0) {
      setErrorMessage(gt("Enter a team invite token."));
      return;
    }
    if (!trimmedToken.startsWith("t3team_reconnect_") && normalizedPseudo.length < 2) {
      setErrorMessage(gt("Choose a pseudo with at least 2 characters."));
      return;
    }

    setSubmitting(true);
    onSubmittingChange?.(true);
    setErrorMessage(null);
    const result = await runRedeem({
      serverUrl: trimmedServer,
      token: trimmedToken,
      pseudo: normalizedPseudo,
      establishBrowserSession:
        !isElectron && new URL(trimmedServer).origin === window.location.origin,
    });
    setSubmitting(false);
    onSubmittingChange?.(false);

    if (result._tag === "Success") {
      openTeamGitHubOnboarding(result.value.environmentId);
      onJoined(result.value);
      if (!isElectron && new URL(trimmedServer).origin === window.location.origin)
        window.location.assign("/");
      return;
    }
    if (isAtomCommandInterrupted(result)) return;
    const error = squashAtomCommandFailure(result);
    setErrorMessage(thrownErrorMessage(error, m) ?? gt("Could not join the team."));
  };

  return (
    <form className="space-y-4" onSubmit={(event) => void handleSubmit(event)}>
      {previewing ? (
        <div className="flex items-center gap-2 rounded-lg border border-border/70 bg-muted/30 px-3 py-2 text-xs text-muted-foreground">
          <Spinner />
          <span>
            <T>Checking team invite…</T>
          </span>
        </div>
      ) : preview ? (
        <div
          className="space-y-1.5 rounded-lg border border-border/70 bg-muted/30 px-3.5 py-3"
          data-testid="team-join-preview"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="text-sm font-medium text-foreground">{preview.teamName}</span>
            <Badge variant="secondary" size="sm">
              {formatTeamRoleLabel(preview.role, gt)}
            </Badge>
          </div>
          <p className="truncate text-xs text-muted-foreground">
            <T>
              Server: <Var>{serverUrl}</Var>
            </T>
          </p>
        </div>
      ) : null}

      {initialServerUrl.trim().length === 0 ? (
        <div className="space-y-1.5">
          <label className="block text-xs font-medium text-foreground" htmlFor="team-join-server">
            <T>Team server URL</T>
          </label>
          <Input
            id="team-join-server"
            type="url"
            value={serverUrl}
            onChange={(event) => setServerUrl(event.currentTarget.value)}
            placeholder="https://team.example.com"
            disabled={submitting}
          />
        </div>
      ) : null}

      {initialToken.trim().length === 0 ? (
        <div className="space-y-1.5">
          <label className="block text-xs font-medium text-foreground" htmlFor="team-join-token">
            <T>Invite token</T>
          </label>
          <Input
            id="team-join-token"
            type="password"
            value={token}
            onChange={(event) => {
              const value = event.currentTarget.value;
              const link = parseTeamJoinLink(value);
              setToken(link?.token ?? value.trim());
              if (link && !sameOriginOnly) setServerUrl(link.serverUrl);
            }}
            placeholder="t3team_..."
            disabled={submitting}
          />
        </div>
      ) : null}

      {!token.startsWith("t3team_reconnect_") ? (
        <div className="space-y-1.5">
          <label className="block text-xs font-medium text-foreground" htmlFor="team-join-pseudo">
            <T>Your pseudo</T>
          </label>
          <Input
            id="team-join-pseudo"
            data-testid="team-join-pseudo-input"
            value={pseudo}
            onChange={(event) => setPseudo(event.currentTarget.value)}
            placeholder={gt("e.g. alice")}
            autoComplete="off"
            disabled={submitting}
          />
          <p className="text-xs text-muted-foreground">
            <T>
              Threads you start on this team server appear with your pseudo prefix (for example,
              alice: Fix login bug).
            </T>
          </p>
        </div>
      ) : null}

      {errorMessage ? (
        <p className="text-xs text-destructive" role="alert" data-testid="team-join-error">
          {errorMessage}
        </p>
      ) : null}

      <div className="flex items-center justify-end gap-2 pt-1">
        {onCancel ? (
          <Button type="button" variant="outline" disabled={submitting} onClick={onCancel}>
            <T>Cancel</T>
          </Button>
        ) : null}
        <Button type="submit" disabled={submitting} data-testid="team-join-submit">
          {submitting ? (
            <>
              <Spinner />
              <T>Joining…</T>
            </>
          ) : token.startsWith("t3team_reconnect_") ? (
            gt("Sign in as {pseudo}", {
              pseudo: preview?.prefilledPseudo ?? "",
              $id: "team.reconnect.confirm",
            })
          ) : (
            <T>Join team</T>
          )}
        </Button>
      </div>
    </form>
  );
}
