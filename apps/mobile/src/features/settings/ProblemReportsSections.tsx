import { useAtomValue } from "@effect/atom-react";
import {
  PROBLEM_REPORT_COPY,
  problemReportFailureMessage,
  problemReportRowState,
  problemReportSentMessage,
  takesTandemReports,
} from "@t3tools/client-runtime/problem-reports";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { isManagedSettingPath } from "@t3tools/contracts/managedPolicy";
import {
  PROBLEM_NOTE_MAX_CHARS,
  type ProblemReportSubmitInput,
  type ProblemReportSubmitResult,
} from "@t3tools/contracts/problemReports";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { Keyboard, View } from "react-native";

import { ListInputRow } from "../../components/ui/ListInputRow";
import { ListRow } from "../../components/ui/ListRow";
import { ListSection } from "../../components/ui/ListSection";
import { Sheet } from "../../components/ui/Sheet";
import { SheetFormScrollView } from "../../components/ui/SheetFormScrollView";
import { tryOpenWebLink } from "../../lib/openExternalUrl";
import { uuidv4 } from "../../lib/uuid";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";
import type { SettingsTarget } from "./settings-environment-filter";

/** The setting and the report form of each connected machine that takes reports. */
export function ProblemReportsSections({
  targets,
  writable,
}: {
  readonly targets: readonly SettingsTarget[];
  readonly writable: ReadonlySet<EnvironmentId>;
}) {
  return targets.map((environment) => (
    <ProblemReportsSection
      key={environment.environmentId}
      environment={environment}
      single={targets.length === 1}
      writable={writable.has(environment.environmentId)}
    />
  ));
}

function ProblemReportsSection({
  environment,
  single,
  writable,
}: {
  readonly environment: SettingsTarget;
  readonly single: boolean;
  readonly writable: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const { environmentId, serverConfig } = environment;
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, {
    label: "problemReportsEnabled update",
    reportFailure: true,
  });
  const canSubmit = useAtomValue(
    serverEnvironment.submitProblemReport.permissionAtom(environmentId),
  );
  const [reporting, setReporting] = useState(false);
  const enabled = serverConfig.settings.problemReportsEnabled;
  const row = problemReportRowState(serverConfig.environment.capabilities.problemReports, enabled);
  if (row === "hidden") return null;
  const policy = serverConfig.managedPolicy;
  const managed = isManagedSettingPath(policy, "problemReportsEnabled");
  return (
    <View>
      <SettingsSection
        separated
        {...(single ? {} : { title: environment.label })}
        {...(managed ? { footer: gt`Managed by ${{ organization: policy?.organization }}.` } : {})}
      >
        <SettingsSwitchRow
          icon="exclamationmark.triangle"
          label={m(PROBLEM_REPORT_COPY.settingTitle)}
          subtitle={m(PROBLEM_REPORT_COPY.settingDescription)}
          value={enabled}
          disabled={managed || !writable}
          onValueChange={(value) =>
            void updateSettings({
              environmentId,
              input: { patch: { problemReportsEnabled: value } },
            })
          }
        />
        <ListRow
          icon="arrow.up.circle"
          label={m(PROBLEM_REPORT_COPY.reportTitle)}
          {...(row === "off" ? { description: m(PROBLEM_REPORT_COPY.turnOnHint) } : {})}
          disabled={row === "off" || !canSubmit}
          onPress={() => setReporting(true)}
        />
      </SettingsSection>
      {reporting ? (
        <ReportProblemSheet environmentId={environmentId} onClose={() => setReporting(false)} />
      ) : null}
    </View>
  );
}

/** Reports a problem with the Tandem of one machine, from its Tandem settings. */
export function TandemReportSection({
  environment,
  title,
}: {
  readonly environment: SettingsTarget;
  readonly title: string;
}) {
  const m = useMessages();
  const { environmentId, serverConfig } = environment;
  const canSubmit = useAtomValue(
    serverEnvironment.submitProblemReport.permissionAtom(environmentId),
  );
  const [reporting, setReporting] = useState(false);
  const row = problemReportRowState(
    takesTandemReports(serverConfig),
    serverConfig.settings.problemReportsEnabled,
  );
  if (row === "hidden") return null;
  return (
    <View>
      <SettingsSection
        separated
        title={title}
        footer={m(PROBLEM_REPORT_COPY.tandemReportDescription)}
      >
        <ListRow
          icon="arrow.up.circle"
          label={m(PROBLEM_REPORT_COPY.tandemReportTitle)}
          {...(row === "off" ? { description: m(PROBLEM_REPORT_COPY.turnOnHint) } : {})}
          disabled={row === "off" || !canSubmit}
          onPress={() => setReporting(true)}
        />
      </SettingsSection>
      {reporting ? (
        <ReportProblemSheet
          environmentId={environmentId}
          area="tandem"
          onClose={() => setReporting(false)}
        />
      ) : null}
    </View>
  );
}

function ReportProblemSheet(props: {
  readonly environmentId: EnvironmentId;
  readonly area?: ProblemReportSubmitInput["area"];
  readonly onClose: () => void;
}) {
  const m = useMessages();
  const title = m(
    props.area === "tandem"
      ? PROBLEM_REPORT_COPY.tandemReportTitle
      : PROBLEM_REPORT_COPY.reportTitle,
  );
  const submitReport = useAtomCommand(serverEnvironment.submitProblemReport, {
    reportFailure: false,
  });
  // One id for this sheet, so a retry is the same report.
  const [reportId] = useState(uuidv4);
  const [note, setNote] = useState("");
  const [sending, setSending] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [sent, setSent] = useState<ProblemReportSubmitResult | null>(null);

  const send = async () => {
    if (sending) return;
    Keyboard.dismiss();
    setSending(true);
    setProblem(null);
    const result = await submitReport({
      environmentId: props.environmentId,
      input: {
        reportId,
        note,
        detected: null,
        ...(props.area === undefined ? {} : { area: props.area }),
      },
    });
    setSending(false);
    if (result._tag === "Success") setSent(result.value);
    else if (!isAtomCommandInterrupted(result)) {
      setProblem(problemReportFailureMessage(squashAtomCommandFailure(result), m));
    }
  };

  return (
    <Sheet
      title={title}
      dismissDisabled={sending}
      {...(sent === null
        ? {
            confirm: {
              label: m(PROBLEM_REPORT_COPY.send),
              loading: sending,
              onPress: () => void send(),
            },
          }
        : {})}
      onClose={props.onClose}
    >
      <SheetFormScrollView>
        {sent === null ? (
          <ListSection problem={problem ?? undefined}>
            <ListInputRow
              accessibilityLabel={title}
              value={note}
              onChangeText={setNote}
              placeholder={m(PROBLEM_REPORT_COPY.notePlaceholder)}
              maxLength={PROBLEM_NOTE_MAX_CHARS}
              multiline
              autoFocus
              disabled={sending}
            />
          </ListSection>
        ) : (
          <ListSection footer={problemReportSentMessage(sent, m)}>
            <ListRow
              icon="arrow.up.right"
              label={m(PROBLEM_REPORT_COPY.openItem)}
              onPress={() => void tryOpenWebLink(sent.itemUrl)}
            />
          </ListSection>
        )}
      </SheetFormScrollView>
    </Sheet>
  );
}
