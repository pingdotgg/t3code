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
import { useState, useSyncExternalStore } from "react";
import { useNavigation } from "@react-navigation/native";
import * as Clipboard from "expo-clipboard";
import { msg, useMessages } from "gt-react-native";
import { View } from "react-native";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { Chip } from "../../components/ui/Chip";
import * as Dialog from "../../components/ui/Dialog";
import { ListRow } from "../../components/ui/ListRow";
import { ListSection } from "../../components/ui/ListSection";
import { appAtomRegistry } from "../../state/atom-registry";
import { serverEnvironment } from "../../state/server";
import { pushSettingsPage } from "./settings-navigation";

export function EnvironmentDoctor({ environmentId }: { environmentId: EnvironmentId }) {
  const m = useMessages();
  const navigation = useNavigation();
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
    if (fix.kind === "open-settings")
      return pushSettingsPage(navigation, "SettingsProviderAccounts");
    if (fix.kind === "copy-command") {
      if (await Clipboard.setStringAsync(fix.command)) setCopied(fix.command);
      return;
    }
    const apply = () => doctor.run(m, { checkId, fixId: fix.id });
    if (fix.requiresConfirmation)
      return Dialog.confirm({
        title: fix.label,
        message: fix.description + "\n" + fix.command,
        confirmText: fix.label,
        onConfirm: apply,
      });
    await apply();
  };
  return (
    <View className="gap-4">
      <ListSection
        title={m(msg("Environment Doctor"))}
        problem={
          error ??
          (!canRun ? m(msg("You don’t have permission to check this environment.")) : undefined)
        }
      >
        <View className="gap-2.5 p-4">
          {summary ? (
            <Text selectable textRole="footnote" className="text-foreground-muted">
              {summary.score === null ? "" : summary.score + "% · "}
              {summary.counts}
            </Text>
          ) : (
            <Text selectable textRole="footnote" className="text-foreground-muted">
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
      </ListSection>
      {report ? (
        <>
          <View className="flex-row flex-wrap gap-2">
            {doctorFilters.map((key) => (
              <Chip
                key={key}
                label={m(doctorLabels[key])}
                selected={filter === key}
                onPress={() => setFilter(key)}
              />
            ))}
          </View>
          {groupDoctorChecks(report.checks, filter).map((group) => (
            <ListSection key={group.category} separated title={m(doctorLabels[group.category])}>
              {group.rows.map((check) => (
                <View key={check.id}>
                  <ListRow
                    label={doctorCheckTitle(check)}
                    description={check.summary}
                    detail={m(doctorStatus[check.status])}
                    onPress={() => setExpanded(expanded === check.id ? null : check.id)}
                  />
                  {expanded === check.id ? (
                    <View className="gap-2.5 p-4">
                      <Text selectable textRole="footnote" className="text-foreground-muted">
                        {check.detail}
                      </Text>
                      {check.fixActions.map((fix) => (
                        <View key={fix.id}>
                          {fix.command ? (
                            <Text selectable textRole="footnote" className="text-foreground-muted">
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
            </ListSection>
          ))}
        </>
      ) : null}
    </View>
  );
}
