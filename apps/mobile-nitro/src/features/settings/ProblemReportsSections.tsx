import { useAtomValue } from "@effect/atom-react";
import {
  PROBLEM_REPORT_COPY,
  problemReportRowState,
  takesTandemReports,
} from "@t3tools/client-runtime/problem-reports";
import type { EnvironmentServerConfig } from "@t3tools/client-runtime/connection";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { isManagedSettingPath } from "@t3tools/contracts/managedPolicy";
import { msg } from "gt-i18n";
import { type StackNavigationProp, useNavigation } from "nitro-ui-navigation";

import { useMessages } from "../../i18n/messages.ts";
import type { SettingsRoutes } from "../../routes.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment, useEnvironmentScope } from "../../state/server.ts";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { ToggleRow } from "./controls.tsx";
import type { SettingsTarget } from "./EnvironmentPicker.tsx";

/** The setting and the report form of each connected machine that takes reports. */
export function ProblemReportsSections(props: { readonly targets: ReadonlyArray<SettingsTarget> }) {
  return props.targets.map((environment) => (
    <ProblemReportsSection
      key={`problem-reports:${environment.environmentId}`}
      environment={environment}
      single={props.targets.length === 1}
    />
  ));
}

/** Reports a problem with the Tandem of one machine, from its Tandem settings. */
export function TandemReportSection(props: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly config: EnvironmentServerConfig;
}) {
  const { environmentId, label, config } = props;
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  const canSubmit = useAtomValue(
    serverEnvironment.submitProblemReport.permissionAtom(environmentId),
  );
  const row = problemReportRowState(
    takesTandemReports(config),
    config.settings.problemReportsEnabled,
  );
  if (row === "hidden") return null;
  return (
    <GroupedSection
      title={m(msg`Tandem help on ${{ machine: label }}`)}
      footer={m(PROBLEM_REPORT_COPY.tandemReportDescription)}
    >
      <GroupedRow
        title={m(PROBLEM_REPORT_COPY.tandemReportTitle)}
        {...(row === "off" ? { subtitle: m(PROBLEM_REPORT_COPY.turnOnHint) } : {})}
        chevron
        disabled={row === "off" || !canSubmit}
        onPress={() => navigation.push("ReportProblem", { environmentId, area: "tandem" })}
      />
    </GroupedSection>
  );
}

function ProblemReportsSection(props: {
  readonly environment: SettingsTarget;
  readonly single: boolean;
}) {
  const { environmentId, label, serverConfig } = props.environment;
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  const writable = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const canSubmit = useAtomValue(
    serverEnvironment.submitProblemReport.permissionAtom(environmentId),
  );
  const enabled = serverConfig.settings.problemReportsEnabled;
  const row = problemReportRowState(serverConfig.environment.capabilities.problemReports, enabled);
  if (row === "hidden") return null;
  const policy = serverConfig.managedPolicy;
  const managed = isManagedSettingPath(policy, "problemReportsEnabled");
  return (
    <GroupedSection
      {...(props.single ? {} : { title: label })}
      {...(managed
        ? { footer: m(msg`Managed by ${{ organization: policy?.organization }}.`) }
        : {})}
    >
      <ToggleRow
        title={m(PROBLEM_REPORT_COPY.settingTitle)}
        description={m(PROBLEM_REPORT_COPY.settingDescription)}
        value={enabled}
        disabled={managed || !writable}
        onChange={(value) =>
          void runAtomCommand(appAtomRegistry, serverEnvironment.updateSettings, {
            environmentId,
            input: { patch: { problemReportsEnabled: value } },
          })
        }
      />
      <GroupedRow
        title={m(PROBLEM_REPORT_COPY.reportTitle)}
        {...(row === "off" ? { subtitle: m(PROBLEM_REPORT_COPY.turnOnHint) } : {})}
        chevron
        disabled={row === "off" || !canSubmit}
        onPress={() => navigation.push("ReportProblem", { environmentId })}
      />
    </GroupedSection>
  );
}
