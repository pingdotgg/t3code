import type { HeldIssuePage } from "@t3tools/client-runtime/issue-list";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts";

import { inScope, issueListed, type ListScope, type ProjectScope } from "./scope";

export type ProjectPairs = ReadonlyArray<readonly [EnvironmentId, ProjectId]>;

/** T3 Code's issues are read by leaving projects out, so a Project leaves out all the others. */
export function pairsOutside(
  scope: ProjectScope | null,
  folders: ReadonlyArray<Pick<EnvironmentProject, "id" | "environmentId">>,
): ProjectPairs {
  return scope === null
    ? []
    : folders.flatMap((folder) =>
        inScope(scope, { environmentId: folder.environmentId, projectId: folder.id })
          ? []
          : [[folder.environmentId, folder.id] as const],
      );
}

/** The projects a person hid themselves, split into the Project's own and the rest. */
export function splitHidden(scope: ProjectScope | null, hidden: ProjectPairs | undefined) {
  const inside = (pair: ProjectPairs[number]) =>
    inScope(scope, { environmentId: pair[0], projectId: pair[1] });
  return {
    own: (hidden ?? []).filter(inside),
    rest: (hidden ?? []).filter((pair) => !inside(pair)),
  };
}

/** A fork's checkout also reads the issues of the repository it came from. */
export function issuePagesInScope(
  list: ListScope,
  held: ReadonlyMap<EnvironmentId, HeldIssuePage>,
): ReadonlyMap<EnvironmentId, HeldIssuePage> {
  const { scope } = list;
  if (scope === null && list.hidden.length === 0) return held;
  return new Map(
    [...held].map(([environmentId, page]) => {
      const trackerOf = (host: string) =>
        page.answer.trackers.find((tracker) => tracker.host === host)?.tracker;
      return [
        environmentId,
        {
          ...page,
          entries: page.entries.filter((entry) => issueListed(list, { ...entry, environmentId })),
          nextCursors: Object.fromEntries(
            Object.entries(page.nextCursors).filter(([key]) => {
              const space = key.indexOf(" ");
              const host = key.slice(0, space);
              const tracker = trackerOf(host);
              return (
                tracker === undefined ||
                (scope?.checkouts ?? [{ id: "" }]).some((checkout) =>
                  issueListed(list, {
                    environmentId,
                    projectId: checkout.id,
                    tracker,
                    host,
                    scope: key.slice(space + 1),
                  }),
                )
              );
            }),
          ),
          answer: {
            ...page.answer,
            scopes: page.answer.scopes?.filter((entry) =>
              issueListed(list, { ...entry, environmentId }),
            ),
          },
        },
      ] as const;
    }),
  );
}
