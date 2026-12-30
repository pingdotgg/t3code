import {
  PROBLEM_REPORT_COPY,
  problemReportFailureMessage,
  problemReportSentMessage,
} from "@t3tools/client-runtime/problem-reports";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  PROBLEM_NOTE_MAX_CHARS,
  type ProblemReportSubmitResult,
} from "@t3tools/contracts/problemReports";
import { msg } from "gt-i18n";
import { useNavigation, useRoute } from "nitro-ui-navigation";
import { View } from "nitro-ui-renderer";
import { useRef, useState } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { openUrl, randomUUID } from "../../platform/native.ts";
import type { SettingsRoutes } from "../../routes.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { dismissKeyboard } from "../../ui/uikit.ts";
import { ActionRow, FieldRow, SettingsPage } from "./controls.tsx";

/** apps/mobile's ReportProblemSheet: what the person saw, sent to TruSphere Work. */
export function ReportProblemScreen() {
  const { environmentId, area } = useRoute().params as SettingsRoutes["ReportProblem"];
  const m = useMessages();
  const navigation = useNavigation();
  // One id for this sheet, so a retry is the same report.
  const [reportId] = useState(randomUUID);
  const [note, setNote] = useState("");
  const [sending, setSending] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [sent, setSent] = useState<ProblemReportSubmitResult | null>(null);
  // Two taps can land before a re-render; this guard is synchronous.
  const inFlight = useRef(false);

  const send = async () => {
    if (inFlight.current) return;
    inFlight.current = true;
    dismissKeyboard();
    setSending(true);
    setProblem(null);
    const result = await runAtomCommand(
      appAtomRegistry,
      serverEnvironment.submitProblemReport,
      {
        environmentId,
        input: { reportId, note, detected: null, ...(area === undefined ? {} : { area }) },
      },
      { reportFailure: false },
    );
    inFlight.current = false;
    setSending(false);
    if (result._tag === "Success") setSent(result.value);
    else if (!isAtomCommandInterrupted(result)) {
      setProblem(problemReportFailureMessage(squashAtomCommandFailure(result), m));
    }
  };

  return (
    <View layout={{ flex: 1 }}>
      <NavigationBar
        itemStyle="standard"
        title={{
          text: m(
            area === "tandem"
              ? PROBLEM_REPORT_COPY.tandemReportTitle
              : PROBLEM_REPORT_COPY.reportTitle,
          ),
        }}
        {...(sent === null
          ? {
              confirm: {
                label: m(PROBLEM_REPORT_COPY.send),
                forward: true,
                busyLabel: sending ? m(msg("Sending…")) : undefined,
                onPress: () => void send(),
              },
            }
          : {})}
      />
      <SettingsPage lazy>
        {sent === null ? (
          <GroupedSection key="note" problem={problem ?? undefined}>
            <FieldRow
              defaultValue=""
              placeholder={m(PROBLEM_REPORT_COPY.notePlaceholder)}
              maxLength={PROBLEM_NOTE_MAX_CHARS}
              multiline
              autoFocus
              disabled={sending}
              onChange={setNote}
            />
          </GroupedSection>
        ) : (
          <GroupedSection key="sent" footer={problemReportSentMessage(sent, m)}>
            <ActionRow
              icon="arrow.up.right"
              title={m(PROBLEM_REPORT_COPY.openItem)}
              onPress={() => openUrl(sent.itemUrl)}
            />
          </GroupedSection>
        )}
        {sent === null ? (
          <GroupedSection key="cancel">
            <ActionRow
              icon="xmark"
              title={m(msg("Cancel"))}
              disabled={sending}
              onPress={() => navigation.goBack()}
            />
          </GroupedSection>
        ) : null}
      </SettingsPage>
    </View>
  );
}
