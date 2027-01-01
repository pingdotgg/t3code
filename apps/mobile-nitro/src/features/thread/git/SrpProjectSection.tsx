import { srpBadge, srpPanelSummaryLines } from "@t3tools/client-runtime/srp";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg } from "gt-i18n";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../../i18n/messages.ts";
import { formatQueryError } from "../../../state/forge.ts";
import { useOptionalAtomValue } from "../../../state/optionalAtom.ts";
import { srpEnvironment } from "../../../state/srp.ts";
import { GroupedSection } from "../../../ui/Grouped.tsx";
import { useTheme } from "../../../ui/theme.ts";

/**
 * SRP state for this repository, read-only on mobile: the badge and summary
 * come from the shared client-runtime logic, and generating or applying a
 * proposal stays on web/desktop where the files can be reviewed.
 */
export function SrpProjectSection(props: {
  readonly environmentId: EnvironmentId;
  readonly cwd: string | null;
}) {
  const theme = useTheme();
  const m = useMessages();
  const result = useOptionalAtomValue(
    props.cwd === null
      ? null
      : srpEnvironment.projectState({
          environmentId: props.environmentId,
          input: { cwd: props.cwd },
        }),
  );
  if (props.cwd === null) return null;
  const state = result === null ? null : AsyncResult.getOrElse(result, () => null);
  const error =
    result !== null && result._tag === "Failure" ? formatQueryError(result.cause) : null;
  return (
    <GroupedSection title={m(msg("SRP declaration"))}>
      <View
        layout={{ paddingLeft: 18, paddingRight: 18, paddingTop: 14, paddingBottom: 14, gap: 4 }}
      >
        {state === null ? (
          <Text fontSize={14} color={theme.secondary} numberOfLines={0}>
            {error ?? m(msg("Reading SRP state..."))}
          </Text>
        ) : (
          <>
            <Text
              fontSize={14}
              color={srpBadge(state).tone === "error" ? theme.danger : theme.primary}
              numberOfLines={0}
            >
              {m(srpBadge(state).label)}
            </Text>
            {srpPanelSummaryLines(state).map((line) => (
              <Text key={m(line)} fontSize={14} color={theme.secondary} numberOfLines={0}>
                {m(line)}
              </Text>
            ))}
          </>
        )}
      </View>
    </GroupedSection>
  );
}
