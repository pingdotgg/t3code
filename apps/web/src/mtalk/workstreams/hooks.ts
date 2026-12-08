import { groupWorkstreams } from "@t3tools/client-runtime/mtalk/workstreams";
import { useProjects, useHiddenThreadKeys } from "../../state/entities";
import { useEnvironments } from "../../state/environments";
import { useClientSettings } from "../../hooks/useSettings";
import { useWorkstreamState } from "./state";
import { useWorkstreamShells } from "./threadInputs";
import { workstreamThread } from "./model";
export function useWorkstreams() {
  const enabled = useClientSettings((s) => s.workstreamsEnabled);
  const shells = useWorkstreamShells(enabled);
  const projects = useProjects();
  const hidden = useHiddenThreadKeys();
  const state = useWorkstreamState();
  const environments = useEnvironments();
  const threads = shells.map((t) =>
    workstreamThread(t, projects, state.evidence, state.digests, state.now, hidden, shells),
  );
  const accounts = state.accounts;
  return {
    ...groupWorkstreams(threads, accounts, state.now),
    threads,
    shells,
    environments,
    enabled,
    ...state,
  };
}
