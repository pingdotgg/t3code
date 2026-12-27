import { useAtom, useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Atom from "effect/reactivity/Atom";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { environmentAtomList, environmentIdsKey } from "../../state/environmentAtomList";
import { sidebarProfileScope } from "./profileScope";
import { useGT } from "gt-react";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";

const selectedProfile = Atom.family((_environmentId: EnvironmentId) =>
  Atom.make("default").pipe(Atom.keepAlive),
);

export function useProfiles(environmentId: EnvironmentId) {
  const query = useEnvironmentQuery(serverEnvironment.listProfiles({ environmentId, input: {} }));
  const [selected, select] = useAtom(selectedProfile(environmentId));
  const profiles = query.data ?? [];
  const { available, active } = sidebarProfileScope(profiles, selected);
  return { query, profiles, available, active, select };
}

const sidebarScopes = environmentAtomList("sidebar-profile-scopes", (environmentId) =>
  Atom.make((get) => {
    const query = get(serverEnvironment.listProfiles({ environmentId, input: {} }));
    const profiles = AsyncResult.getOrElse(query, () => []);
    return { environmentId, ...sidebarProfileScope(profiles, get(selectedProfile(environmentId))) };
  }),
);

export function useSidebarProfileScope(ids: readonly EnvironmentId[]) {
  const scopes = useAtomValue(sidebarScopes(environmentIdsKey(ids)));
  const filters = new Map(
    scopes.filter((scope) => scope.filtered).map((scope) => [scope.environmentId, scope]),
  );
  return {
    key: JSON.stringify(scopes.map(({ environmentId, id }) => [environmentId, id])),
    filtered: filters.size > 0,
    includes: (environmentId: EnvironmentId, projectId: string) =>
      filters.get(environmentId)?.includes(projectId) ?? true,
  };
}

export function ProfileSwitcher({ environmentId }: { environmentId: EnvironmentId }) {
  const gt = useGT();
  const { available, active, select, query } = useProfiles(environmentId);
  if (!active || query.error || available.length < 2) return null;
  return (
    <div className="px-2 pb-1">
      <Select
        value={active.id}
        onValueChange={(id) => {
          if (id) select(id);
        }}
      >
        <SelectTrigger size="sm" className="w-full" aria-label={gt`Active profile`}>
          <SelectValue>
            {active.icon} {active.name}
          </SelectValue>
        </SelectTrigger>
        <SelectPopup>
          {available.map((profile) => (
            <SelectItem key={profile.id} value={profile.id}>
              {profile.icon} {profile.name}
            </SelectItem>
          ))}
          <div className="max-w-64 px-2 py-1 text-xs text-muted-foreground">
            {gt`Switching profiles filters the sidebar. Server permissions are managed separately.`}
          </div>
        </SelectPopup>
      </Select>
    </div>
  );
}
