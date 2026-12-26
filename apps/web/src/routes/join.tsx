import {
  pollTeamJoinStatus,
  previewTeamJoinLink,
  submitTeamJoin,
} from "@t3tools/client-runtime/state/teamMesh";
import type { TeamJoinPublicPreview, TeamJoinRequestId } from "@t3tools/contracts/teamMesh";
import { createFileRoute } from "@tanstack/react-router";
import { T, useGT, Var } from "gt-react";
import { CheckCircle2Icon, ClockIcon, ServerIcon, UsersIcon } from "lucide-react";
import { useEffect, useState } from "react";

import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { Label } from "~/components/ui/label";
import { Spinner } from "~/components/ui/spinner";

export const Route = createFileRoute("/join")({
  component: TeamJoinPage,
});

function readJoinTokenFromHash(): string {
  const raw = window.location.hash.replace(/^#/u, "").trim();
  if (raw.length > 0) {
    // Strip the join secret from the URL bar once captured so it never lingers in browser history.
    window.history.replaceState(null, "", window.location.pathname);
  }
  return raw;
}

async function redeemHubSession(credential: string): Promise<void> {
  const response = await fetch("/api/auth/browser-session", {
    method: "POST",
    headers: { "content-type": "application/json" },
    credentials: "same-origin",
    body: JSON.stringify({ credential }),
  });
  if (!response.ok) {
    throw new Error("Could not sign into the team hub with the issued invite credential.");
  }
}

type JoinPageState =
  | { readonly phase: "loading" }
  | { readonly phase: "invalid"; readonly message: string }
  | { readonly phase: "ready"; readonly token: string; readonly preview: TeamJoinPublicPreview }
  | {
      readonly phase: "pending";
      readonly preview: TeamJoinPublicPreview;
      readonly requestId: TeamJoinRequestId;
      readonly claimSecret: string;
    }
  | { readonly phase: "declined"; readonly preview: TeamJoinPublicPreview }
  | { readonly phase: "signing-in" };

function TeamJoinPage() {
  const gt = useGT();
  const [initialToken] = useState<string>(() => readJoinTokenFromHash());
  const [state, setState] = useState<JoinPageState>(() =>
    initialToken.length > 0
      ? { phase: "loading" }
      : {
          phase: "invalid",
          message: gt`This invite link is missing its token. Ask your team admin for the full link.`,
        },
  );
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Fetches public join preview for the captured URL token.
  useEffect(() => {
    if (!initialToken) return;
    let cancelled = false;
    void previewTeamJoinLink(window.location.origin, initialToken)
      .then((preview) => {
        if (!cancelled) setState({ phase: "ready", token: initialToken, preview });
      })
      .catch((error: unknown) => {
        if (!cancelled) {
          setState({
            phase: "invalid",
            message:
              error instanceof Error
                ? error.message
                : gt`This team invite link is invalid or has expired.`,
          });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [gt, initialToken]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Polls server approval status while waiting in the approval queue.
  useEffect(() => {
    if (state.phase !== "pending") return;
    let cancelled = false;
    const { requestId, claimSecret, preview } = state;
    const tick = async () => {
      try {
        const result = await pollTeamJoinStatus(window.location.origin, requestId, claimSecret);
        if (cancelled) return;
        if (result.status === "declined") {
          setState({ phase: "declined", preview });
          return;
        }
        if (result.status === "approved") {
          setState({ phase: "signing-in" });
          await redeemHubSession(result.credential);
          window.location.replace("/team");
        }
      } catch {
        // Keep waiting across transient network drops while pending.
      }
    };
    const interval = window.setInterval(() => void tick(), 2_500);
    return () => {
      cancelled = true;
      window.clearInterval(interval);
    };
  }, [state]);

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (state.phase !== "ready" || name.trim() === "" || submitting) return;
    setSubmitting(true);
    setSubmitError(null);
    try {
      const result = await submitTeamJoin(window.location.origin, {
        token: state.token,
        name: name.trim(),
        ...(email.trim() !== "" ? { email: email.trim() } : {}),
      });
      if (result.status === "joined") {
        setState({ phase: "signing-in" });
        await redeemHubSession(result.credential);
        window.location.replace("/team");
        return;
      }
      setState({
        phase: "pending",
        preview: state.preview,
        requestId: result.requestId,
        claimSecret: result.claimSecret,
      });
    } catch (error: unknown) {
      setState({ phase: "ready", token: state.token, preview: state.preview });
      setSubmitError(error instanceof Error ? error.message : gt`Could not join this team.`);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="flex min-h-dvh items-center justify-center bg-background px-4 py-12">
      <div className="w-full max-w-md rounded-xl border border-border/70 bg-card p-6 shadow-sm">
        {state.phase === "loading" || state.phase === "signing-in" ? (
          <div className="flex flex-col items-center gap-3 py-8 text-center">
            <Spinner />
            <p className="text-sm text-muted-foreground">
              {state.phase === "signing-in" ? (
                <T>Signing you into the team workspace…</T>
              ) : (
                <T>Checking team invite link…</T>
              )}
            </p>
          </div>
        ) : state.phase === "invalid" ? (
          <div className="flex flex-col gap-3">
            <h1 className="text-lg font-semibold">
              <T>Invite link unavailable</T>
            </h1>
            <p className="text-sm text-muted-foreground">{state.message}</p>
          </div>
        ) : state.phase === "pending" ? (
          <div className="flex flex-col items-center gap-3 py-6 text-center">
            <ClockIcon className="size-8 text-muted-foreground" aria-hidden />
            <h1 className="text-lg font-semibold">
              <T>Waiting for admin approval</T>
            </h1>
            <p className="text-sm text-muted-foreground">
              <T>
                Your request to join <Var>{state.preview.companyName}</Var> was sent. Keep this tab
                open; you will sign in automatically once approved.
              </T>
            </p>
          </div>
        ) : state.phase === "declined" ? (
          <div className="flex flex-col gap-3">
            <h1 className="text-lg font-semibold">
              <T>Request declined</T>
            </h1>
            <p className="text-sm text-muted-foreground">
              <T>
                An admin of <Var>{state.preview.companyName}</Var> declined this join request.
              </T>
            </p>
          </div>
        ) : (
          <form onSubmit={(event) => void handleSubmit(event)} className="flex flex-col gap-5">
            <div className="flex flex-col gap-1.5">
              <div className="flex items-center gap-2 text-xs font-medium text-muted-foreground">
                <UsersIcon className="size-3.5" aria-hidden />
                <span>
                  <T>T4 Multiplayer Workspace</T>
                </span>
              </div>
              <h1 className="text-xl font-semibold">
                <T>
                  Join <Var>{state.preview.companyName}</Var>
                </T>
              </h1>
              <p className="text-sm text-muted-foreground">
                <T>
                  Hosted on <Var>{state.preview.hubLabel}</Var> · No Tailscale account required.
                </T>
              </p>
            </div>

            <div className="flex flex-wrap gap-2 text-xs text-muted-foreground">
              <span className="inline-flex items-center gap-1.5 rounded-md border border-border/60 bg-background/60 px-2.5 py-1">
                <ServerIcon className="size-3.5" aria-hidden />
                <T>
                  <Var>{state.preview.machineCount}</Var> shared machine(s)
                </T>
              </span>
              <span className="inline-flex items-center gap-1.5 rounded-md border border-border/60 bg-background/60 px-2.5 py-1">
                <CheckCircle2Icon className="size-3.5" aria-hidden />
                {state.preview.approvalMode === "instant" ? (
                  <T>Instant access</T>
                ) : (
                  <T>Admin approval</T>
                )}
              </span>
            </div>

            <div className="flex flex-col gap-3">
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="team-join-name">
                  <T>Your name</T>
                </Label>
                <Input
                  id="team-join-name"
                  autoFocus
                  required
                  placeholder={gt`Alex Rivera`}
                  value={name}
                  onChange={(event) => setName(event.target.value)}
                />
              </div>
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="team-join-email">
                  <T>Email (optional)</T>
                </Label>
                <Input
                  id="team-join-email"
                  type="email"
                  placeholder={gt`alex@company.com`}
                  value={email}
                  onChange={(event) => setEmail(event.target.value)}
                />
              </div>
            </div>

            {submitError !== null ? (
              <p role="alert" className="text-sm text-destructive">
                {submitError}
              </p>
            ) : null}

            <Button type="submit" disabled={name.trim() === "" || submitting}>
              {submitting ? (
                <T>Joining…</T>
              ) : state.preview.approvalMode === "instant" ? (
                <T>Join team</T>
              ) : (
                <T>Request to join</T>
              )}
            </Button>
          </form>
        )}
      </div>
    </div>
  );
}
