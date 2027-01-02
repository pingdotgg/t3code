import {
  type ConnectionDiagnosis,
  connectionDiagnosisText,
} from "@t3tools/client-runtime/connection";
import { msg } from "gt-i18n";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { copyText, openUrl } from "../../platform/native.ts";
import { Icon } from "../../ui/Icon.tsx";
import { useTheme } from "../../ui/theme.ts";
import { PillButton } from "./EnvironmentRows.tsx";

/** apps/mobile's ConnectionDiagnosisDetails: the hops, what to try, the facts and copy. */
export function ConnectionDiagnosisDetails(props: {
  readonly hostLabel: string;
  readonly diagnosis: ConnectionDiagnosis;
}) {
  const theme = useTheme();
  const m = useMessages();
  const { diagnosis } = props;
  const mark = {
    ok: "checkmark.circle",
    failed: "xmark.circle",
    unchecked: "circle.dashed",
  } as const;
  return (
    <View layout={{ gap: 12 }}>
      <View layout={{ gap: 2 }}>
        {diagnosis.hops.map((hop) => {
          const color = hop.result === "failed" ? theme.danger : theme.muted;
          return (
            <View key={hop.hop} layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
              <Icon name={mark[hop.result]} size={14} color={color} />
              <Text fontSize={14} color={color} layout={{ flexShrink: 1 }}>
                {hop.result === "failed"
                  ? m(msg`${{ hop: hop.label }} · Failed`)
                  : hop.result === "unchecked"
                    ? m(msg`${{ hop: hop.label }} · Not checked`)
                    : hop.label}
              </Text>
            </View>
          );
        })}
      </View>
      <View layout={{ gap: 2 }}>
        <Text fontSize={14} fontWeight="bold" color={theme.foreground}>
          {m(msg("What to try"))}
        </Text>
        {diagnosis.steps.map((step, index) => (
          <Text key={step} fontSize={14} color={theme.muted} numberOfLines={0}>
            {`${index + 1}. ${step}`}
          </Text>
        ))}
      </View>
      <Text fontSize={12} color={theme.muted} numberOfLines={0}>
        {diagnosis.facts.map(([label, value]) => `${label}: ${value}`).join("\n")}
      </Text>
      <PillButton
        icon="doc.on.doc"
        title={m(msg("Copy diagnostics"))}
        tone="secondary"
        onPress={() =>
          void copyText(connectionDiagnosisText(props.hostLabel, diagnosis)).catch(() => undefined)
        }
      />
      {diagnosis.moreInfoUrl ? (
        <PillButton
          icon="safari"
          title={m(msg("More info"))}
          tone="secondary"
          onPress={() => openUrl(diagnosis.moreInfoUrl!)}
        />
      ) : null}
    </View>
  );
}
