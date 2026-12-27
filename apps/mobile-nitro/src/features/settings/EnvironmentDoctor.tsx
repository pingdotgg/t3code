// Inspired by stablyai/orca (https://github.com/stablyai/orca), MIT License.
import { useAtomValue } from "@effect/atom-react";
import {
  createEnvironmentDoctor,
  doctorFilters,
  doctorLabels,
  doctorStatus,
  doctorSummary,
  doctorCheckTitle,
  groupDoctorChecks,
  type DoctorFilter,
} from "@t3tools/client-runtime/environment-doctor";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { DoctorFixAction } from "@t3tools/contracts/environmentDoctor";
import { msg } from "gt-i18n";
import { useState, useSyncExternalStore } from "react";
import { type StackNavigationProp, useNavigation } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";
import { useMessages } from "../../i18n/messages.ts";
import type { SettingsRoutes } from "../../routes.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { Button } from "../../ui/Button.tsx";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { useTheme } from "../../ui/theme.ts";
import { confirmAlert, copyText } from "../../ui/uikit.ts";

export function EnvironmentDoctor({ environmentId }: { environmentId: EnvironmentId }) {
  const m = useMessages();
  const theme = useTheme();
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  const canRun = useAtomValue(serverEnvironment.runDoctor.permissionAtom(environmentId));
  const canFix = useAtomValue(serverEnvironment.applyDoctorFix.permissionAtom(environmentId));
  const [doctor] = useState(() =>
    createEnvironmentDoctor(appAtomRegistry, environmentId, serverEnvironment),
  );
  const { report, busy, error } = useSyncExternalStore(doctor.subscribe, doctor.getSnapshot);
  const [filter, setFilter] = useState<DoctorFilter>("all");
  const [expanded, setExpanded] = useState<string | null>(null);
  const [copied, setCopied] = useState<string | null>(null);
  const summary = report && doctorSummary(report, m);
  const act = async (checkId: string, fix: DoctorFixAction) => {
    if (fix.kind === "open-settings") return navigation.push("Providers");
    if (fix.kind === "copy-command") {
      copyText(fix.command);
      setCopied(fix.command);
      return;
    }
    if (
      fix.requiresConfirmation &&
      !(await confirmAlert({
        title: fix.label,
        message: fix.description + "\n" + fix.command,
        confirmTitle: fix.label,
      }))
    )
      return;
    await doctor.run(m, { checkId, fixId: fix.id });
  };
  return (
    <View layout={{ gap: 16 }}>
      <GroupedSection
        title={m(msg("Environment Doctor"))}
        problem={
          error ??
          (!canRun ? m(msg("You don’t have permission to check this environment.")) : undefined)
        }
      >
        <View layout={{ padding: 16, gap: 10 }}>
          {summary ? (
            <Text fontSize={14} color={theme.muted} numberOfLines={0}>
              {summary.score === null ? "" : summary.score + "% · "}
              {summary.counts}
            </Text>
          ) : (
            <Text fontSize={14} color={theme.muted} numberOfLines={0}>
              {m(msg("Check agent sign-in, tools and services on this environment."))}
            </Text>
          )}
          <Button
            label={busy ? m(msg("Checking…")) : m(msg("Run Diagnostics"))}
            fullWidth
            tone="primary"
            disabled={!canRun || busy}
            onPress={() => {
              setCopied(null);
              void doctor.run(m);
            }}
          />
        </View>
      </GroupedSection>
      {report ? (
        <>
          <View layout={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
            {doctorFilters.map((key) => (
              <Button
                compact
                key={key}
                label={m(doctorLabels[key])}
                tone={filter === key ? "primary" : "secondary"}
                onPress={() => setFilter(key)}
              />
            ))}
          </View>
          {groupDoctorChecks(report.checks, filter).map((group) => (
            <GroupedSection key={group.category} separated title={m(doctorLabels[group.category])}>
              {group.rows.map((check) => (
                <View key={check.id}>
                  <GroupedRow
                    title={doctorCheckTitle(check)}
                    subtitle={check.summary}
                    detail={m(doctorStatus[check.status])}
                    chevron={expanded !== check.id}
                    onPress={() => setExpanded(expanded === check.id ? null : check.id)}
                  />
                  {expanded === check.id ? (
                    <View layout={{ padding: 16, gap: 10 }}>
                      <Text fontSize={14} color={theme.muted} numberOfLines={0}>
                        {check.detail}
                      </Text>
                      {check.fixActions.map((fix) => (
                        <View key={fix.id}>
                          {fix.command ? (
                            <Text fontSize={14} color={theme.muted} numberOfLines={0}>
                              {fix.command}
                            </Text>
                          ) : null}
                          <Button
                            label={fix.command === copied ? m(msg("Copied")) : fix.label}
                            disabled={fix.kind === "run-command" && (!canFix || busy)}
                            onPress={() => void act(check.id, fix)}
                          />
                        </View>
                      ))}
                    </View>
                  ) : null}
                </View>
              ))}
            </GroupedSection>
          ))}
        </>
      ) : null}
    </View>
  );
}
