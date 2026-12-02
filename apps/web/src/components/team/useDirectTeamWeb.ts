import { isElectron } from "~/env";
import { usePrimaryEnvironmentId } from "~/state/environments";
import { useTeamStatesByEnvironment } from "~/state/team";

export function useDirectTeamWeb() {
  const primaryId = usePrimaryEnvironmentId();
  const states = useTeamStatesByEnvironment();
  return !isElectron && primaryId !== null && states.get(primaryId)?.team != null;
}
