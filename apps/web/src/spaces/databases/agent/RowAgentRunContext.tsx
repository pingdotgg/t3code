import { spaceRowAgentRunMap } from "@t2code/client-runtime/spaces";
import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t2code/contracts/baseSchemas";
import type {
  SpaceDataSource,
  SpaceDataSourceId,
  SpaceRowAgentRun,
} from "@t2code/contracts/spaces";
import { createContext, useContext, type ReactNode } from "react";

import { useEnvironmentQueryData } from "~/state/query";
import { spacesEnvironment } from "~/state/spaces";
import { useSpacesFeatures } from "../../spacesFeatures";

interface RowAgentRunContextValue {
  readonly environmentId: EnvironmentId;
  readonly dataSourceId: SpaceDataSourceId;
  /** The latest run of each button on each row, by `spaceRowAgentRunKey`. */
  readonly runs: ReadonlyMap<string, SpaceRowAgentRun>;
  readonly canRun: boolean;
  /** A template row is not a row: its buttons stay off. */
  readonly template: boolean;
}

const RowAgentRunContext = createContext<RowAgentRunContextValue | null>(null);
const NO_RUNS: ReadonlyMap<string, SpaceRowAgentRun> = new Map();

/** Null outside a provider: buttons render nothing there (shared pages, calendar, charts). */
export const useRowAgentRuns = () => useContext(RowAgentRunContext);

/**
 * One run list per data source for every button below it, loaded only when the server can run
 * agents on rows and the data source has a button property.
 */
export function RowAgentRunProvider({
  environmentId,
  dataSource,
  template = false,
  children,
}: {
  readonly environmentId: EnvironmentId;
  readonly dataSource: Pick<SpaceDataSource, "id" | "properties">;
  readonly template?: boolean;
  readonly children: ReactNode;
}) {
  const dataSourceId = dataSource.id;
  const hasButtons = Object.values(dataSource.properties).some(
    (property) => property.type === "agent_button",
  );
  const supported = useSpacesFeatures(environmentId).databaseAgentButtons === true;
  const canRun = useAtomValue(spacesEnvironment.runRowAgent.permissionAtom(environmentId));
  const result = useEnvironmentQueryData(
    supported && hasButtons
      ? spacesEnvironment.rowAgentRuns({
          environmentId,
          input: { environmentId, dataSourceId },
        })
      : null,
  );
  const value = supported
    ? {
        environmentId,
        dataSourceId,
        runs: result === null ? NO_RUNS : spaceRowAgentRunMap(result),
        canRun,
        template,
      }
    : null;
  return <RowAgentRunContext.Provider value={value}>{children}</RowAgentRunContext.Provider>;
}
