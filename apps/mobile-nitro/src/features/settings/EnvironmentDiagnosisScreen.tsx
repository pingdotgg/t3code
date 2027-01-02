import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentPresentation } from "@t3tools/client-runtime/connection";
import { msg } from "gt-i18n";
import { useNavigation, useRoute } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";
import { useLayoutEffect } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { openUrl } from "../../platform/native.ts";
import type { SettingsRoutes } from "../../routes.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { useTheme } from "../../ui/theme.ts";
import { ActionRow, Note, SettingsPage, StatusRow, TextBlock } from "./controls.tsx";
import {
  reconnectEnvironment,
  runEnvironmentAction,
  useConnectionDiagnosis,
} from "./environmentActions.ts";

/** Why an environment can't connect: how far it got, what to try, and the facts to send along. */
export function EnvironmentDiagnosisScreen() {
  const { environmentId } = useRoute().params as SettingsRoutes["EnvironmentDiagnosis"];
  const presentation = useAtomValue(environmentPresentations.presentationAtom(environmentId));
  const m = useMessages();
  const navigation = useNavigation();
  const title = presentation?.connection.expectedOffline
    ? m(msg("Connection details"))
    : m(msg("What went wrong"));
  useLayoutEffect(() => navigation.setOptions({ title }), [navigation, title]);
  return presentation === null ? (
    <SettingsPage>
      <Note>{m(msg("This environment is no longer saved on this device."))}</Note>
    </SettingsPage>
  ) : (
    <Diagnosis presentation={presentation} />
  );
}

function NoFailure() {
  const m = useMessages();
  return (
    <SettingsPage>
      <Note>{m(msg("Nothing is wrong with this connection now."))}</Note>
    </SettingsPage>
  );
}

const HOP_ICONS = {
  ok: "checkmark.circle",
  failed: "xmark.circle",
  unchecked: "circle.dashed",
} as const;

function Diagnosis({ presentation }: { readonly presentation: EnvironmentPresentation }) {
  const m = useMessages();
  const theme = useTheme();
  const { environmentId } = presentation.entry.target;
  const { diagnosis } = useConnectionDiagnosis(presentation);
  if (diagnosis === null) return <NoFailure />;
  const { moreInfoUrl } = diagnosis;
  return (
    <SettingsPage>
      <Text fontSize={20} fontWeight="bold" color={theme.foreground} numberOfLines={0}>
        {diagnosis.headline}
      </Text>
      <GroupedSection separated>
        {diagnosis.hops.map(({ hop, label, result }) => (
          <StatusRow
            key={hop}
            mark={
              <View layout={{ paddingRight: 8 }}>
                <Icon
                  name={HOP_ICONS[result]}
                  size={18}
                  color={result === "failed" ? theme.danger : theme.muted}
                />
              </View>
            }
            title={label}
            value={
              result === "failed"
                ? m(msg({ context: "a connection step" })`Failed`)
                : result === "unchecked"
                  ? m(msg("Not checked"))
                  : m(msg({ context: "a connection step" })`Works`)
            }
          />
        ))}
      </GroupedSection>
      <GroupedSection title={m(msg("What to try"))}>
        <TextBlock lines={diagnosis.steps.map((step, index) => `${index + 1}. ${step}`)} />
      </GroupedSection>
      <GroupedSection title={m(msg({ context: "facts about a failed connection" })`Details`)}>
        <TextBlock lines={diagnosis.facts.map(([label, value]) => `${label}: ${value}`)} />
      </GroupedSection>
      <GroupedSection separated>
        <ActionRow
          icon="arrow.clockwise"
          title={m(msg("Try now"))}
          onPress={() => reconnectEnvironment(environmentId)}
        />
        <ActionRow
          icon="doc.on.doc"
          title={m(msg("Copy diagnostics"))}
          onPress={() => void runEnvironmentAction("copy-diagnostics", environmentId)}
        />
        {moreInfoUrl === null ? null : (
          <ActionRow
            icon="safari"
            title={m(msg("More info"))}
            onPress={() => openUrl(moreInfoUrl)}
          />
        )}
      </GroupedSection>
    </SettingsPage>
  );
}
