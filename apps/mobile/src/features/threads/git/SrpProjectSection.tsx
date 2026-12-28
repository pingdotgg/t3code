import { srpBadge, srpPanelSummaryLines } from "@t3tools/client-runtime/srp";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useGT, useMessages } from "gt-react-native";

import { AppText as Text } from "../../../components/ui/AppText";
import { ListSection } from "../../../components/ui/ListSection";
import { useEnvironmentQuery } from "../../../state/query";
import { srpEnvironment } from "../../../state/srp";

/**
 * SRP state for this repository, read-only on mobile: the badge and summary
 * come from the shared client-runtime logic, and generating or applying a
 * proposal stays on web/desktop where the files can be reviewed.
 */
export function SrpProjectSection(props: {
  readonly environmentId: EnvironmentId;
  readonly cwd: string | null;
}) {
  const gt = useGT();
  const m = useMessages();
  const stateQuery = useEnvironmentQuery(
    props.cwd === null
      ? null
      : srpEnvironment.projectState({
          environmentId: props.environmentId,
          input: { cwd: props.cwd },
        }),
  );
  if (props.cwd === null) return null;
  const state = stateQuery.data;
  return (
    <ListSection title={gt`SRP declaration`}>
      {state === null ? (
        <Text textRole="footnote" className="p-4 text-foreground-muted">
          {stateQuery.error ?? gt`Reading SRP state...`}
        </Text>
      ) : (
        <>
          <Text
            textRole="footnote"
            className={
              srpBadge(state).tone === "error"
                ? "px-4 pt-4 font-t3-medium text-danger-foreground"
                : "px-4 pt-4 font-t3-medium text-foreground"
            }
          >
            {m(srpBadge(state).label)}
          </Text>
          {srpPanelSummaryLines(state).map((line) => (
            <Text key={m(line)} textRole="footnote" className="px-4 pb-1 text-foreground-muted">
              {m(line)}
            </Text>
          ))}
        </>
      )}
    </ListSection>
  );
}
