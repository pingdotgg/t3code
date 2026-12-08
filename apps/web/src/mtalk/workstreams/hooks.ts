import { useAtomValue } from "@effect/atom-react";
import { Atom } from "effect/reactivity";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts";
import { environmentSession, sessionHasScope } from "../../state/session";
import { groupWorkstreams } from "@t3tools/client-runtime/mtalk/workstreams";
import { environmentProjects } from "../../state/projects";
import { environmentThreadShells } from "../../state/threads";
import { environmentPresentations } from "../../state/presentation";
import { useEnvironments } from "../../state/environments";
import { useClientSettings } from "../../hooks/useSettings";
import { useWorkstreamState } from "./state";
import { workstreamShellsAtom } from "./threadInputs";
import { workstreamThread } from "./model";

const stateAtom = Atom.make((get) => {
  get.addFinalizer(useWorkstreamState.subscribe((state) => get.setSelf(state)));
  return useWorkstreamState.getState();
});
const evidenceAtom = Atom.map(stateAtom, (s) => s.evidence);
const digestsAtom = Atom.map(stateAtom, (s) => s.digests);
const nowAtom = Atom.map(stateAtom, (s) => s.now);
const accountsAtom = Atom.map(stateAtom, (s) => s.accounts);
const workstreamsAtom = Atom.family((enabled: boolean) =>
  Atom.make((get) => {
    const shells = get(
      enabled ? workstreamShellsAtom : environmentThreadShells.quietThreadShellsAtom,
    );
    if (!enabled) return { shells, threads: [], workstreams: [], ungrouped: [], needsYou: [] };
    const projects = get(environmentProjects.projectsAtom);
    const hidden = get(environmentThreadShells.hiddenThreadKeysAtom);
    const evidence = get(evidenceAtom);
    const digests = get(digestsAtom);
    const now = get(nowAtom);
    const accounts = get(accountsAtom);
    const presentations = get(environmentPresentations.presentationsAtom);
    const threads = shells.map((t) => ({
      ...workstreamThread(t, projects, evidence, digests, now, hidden, shells),
      automaticEligible:
        sessionHasScope(
          get(environmentSession.sessionStateAtom(t.environmentId)),
          AuthOrchestrationOperateScope,
        ) && presentations.get(t.environmentId)?.connection.phase === "connected",
    }));
    return { shells, threads, ...groupWorkstreams(threads, accounts, now) };
  }),
);

export function useWorkstreams() {
  const enabled = useClientSettings((s) => s.workstreamsEnabled);
  const data = useAtomValue(workstreamsAtom(enabled));
  const state = useWorkstreamState();
  const environments = useEnvironments();
  return { ...data, environments, enabled, ...state };
}
