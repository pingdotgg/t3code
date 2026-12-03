import { useAtomRefresh } from "@effect/atom-react";
import { useState } from "react";

import { createKinGitHubGuardActions, type KinGitHubGuardOutcome } from "../kinGitHub.ts";
import type { KinScreenTarget } from "../kinScreenReads.ts";
import type { KinHookApp } from "./kinHookApp.ts";

export function makeKinGitHubHooks<R, ER>(app: KinHookApp<R, ER>) {
  /** Protect or Remove Kin's protection one run at a time, reading repos and status again after. */
  function useKinGitHubGuard({ environmentId, orgId }: KinScreenTarget) {
    const reloadRepos = useAtomRefresh(
      app.kinClient.githubRepos({ environmentId, input: { orgId } }),
    );
    const reloadStatus = useAtomRefresh(app.kinClient.github({ environmentId, input: { orgId } }));
    const set = app.useAtomCommand(app.kinClient.githubGuardSet, { reportFailure: false });
    const [busy, setBusy] = useState(false);
    const [outcome, setOutcome] = useState<KinGitHubGuardOutcome | null>(null);
    const change = createKinGitHubGuardActions({
      orgId,
      set: (input) => set({ environmentId, input }),
      refresh: () => {
        reloadRepos();
        reloadStatus();
      },
    });
    const run = (repos: ReadonlyArray<string>, on: boolean, all = false) => {
      if (busy || repos.length === 0) return;
      setBusy(true);
      setOutcome(null);
      void change(repos, on, all).then((answer) => {
        setBusy(false);
        setOutcome(answer);
      });
    };
    return { busy, outcome, run };
  }

  return { useKinGitHubGuard };
}
