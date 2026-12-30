import { useAtomValue } from "@effect/atom-react";
import { sonyPanel, sonyPanelAtom } from "@t3tools/client-runtime/sony-home-theater";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { isSonySpeakerAddress } from "@t3tools/contracts/sonyHomeTheater";
import { useState } from "react";
import { Text, View } from "nitro-ui-renderer";
import { useMessages } from "../../i18n/messages.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { Button } from "../../ui/Button.tsx";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { useTheme } from "../../ui/theme.ts";
import { FieldRow } from "./controls.tsx";

export function SonyHomeTheater({ environmentId }: { environmentId: EnvironmentId }) {
  const m = useMessages();
  const theme = useTheme();
  const address = useAtomValue(
    serverEnvironment.settingsValueAtom(environmentId),
    (s) => s?.sonySpeakerAddress,
  );
  const canControl = useAtomValue(serverEnvironment.controlSony.permissionAtom(environmentId));
  const canConfigure = useAtomValue(serverEnvironment.setupSony.permissionAtom(environmentId));
  const state = useAtomValue(sonyPanelAtom(environmentId));
  const [draft, setDraft] = useState("");
  if (!canControl || address === undefined || (!address && !canConfigure)) return null;
  const panel = sonyPanel(appAtomRegistry, serverEnvironment, environmentId, address, state, m);
  const valid = isSonySpeakerAddress(draft.trim());
  const { mute } = panel;
  return (
    <GroupedSection
      title={panel.title}
      {...(!address ? { footer: panel.hint } : {})}
      problem={panel.error ?? (!address && draft && !valid ? panel.invalid : undefined)}
    >
      {!address && (
        <FieldRow
          verbatim
          placeholder={panel.field}
          disabled={panel.busy}
          defaultValue={draft}
          onChange={setDraft}
        />
      )}
      <View layout={{ gap: 12, padding: 16 }}>
        {address && (
          <Text fontSize={16} color={theme.foreground}>
            {address}
          </Text>
        )}
        {panel.status && (
          <Text fontSize={14} color={theme.secondary}>
            {panel.status}
          </Text>
        )}
        {canConfigure && (
          <>
            <Button
              compact
              label={panel.find}
              disabled={panel.busy}
              onPress={() => void panel.discover()}
            />
            {panel.empty && (
              <Text fontSize={14} color={theme.secondary}>
                {panel.empty}
              </Text>
            )}
            {panel.devices.map((device) => (
              <Button
                key={device.address}
                compact
                label={`${device.name} · ${device.address}`}
                disabled={panel.busy || device.address === address}
                onPress={() => void panel.configure(device.address)}
              />
            ))}
          </>
        )}
        {panel.levels.map((row) => (
          <View key={row.channel} layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
            <Text fontSize={16} color={theme.foreground} layout={{ flex: 1 }} numberOfLines={0}>
              {row.label}
            </Text>
            <Button
              compact
              label="−"
              disabled={panel.busy || !row.down}
              onPress={() => void panel.run(row.down)}
            />
            <Text
              fontSize={16}
              color={theme.foreground}
              layout={{ minWidth: 28 }}
              textAlign="center"
            >
              {String(row.value)}
            </Text>
            <Button
              compact
              label="+"
              disabled={panel.busy || !row.up}
              onPress={() => void panel.run(row.up)}
            />
          </View>
        ))}
        <View layout={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
          {address ? (
            <>
              <Button
                compact
                tone="primary"
                label={panel.refresh}
                disabled={panel.busy}
                onPress={() => void panel.run("refresh")}
              />
              {panel.playback.map(({ action, label }) => (
                <Button
                  key={action}
                  compact
                  label={label}
                  disabled={panel.busy}
                  onPress={() => void panel.run(action)}
                />
              ))}
              {mute && (
                <Button
                  compact
                  label={mute.label}
                  disabled={panel.busy}
                  onPress={() => void panel.run(mute.action)}
                />
              )}
              {canConfigure && (
                <Button
                  compact
                  tone="text"
                  label={panel.disable}
                  disabled={panel.busy}
                  onPress={() => void panel.configure(null)}
                />
              )}
            </>
          ) : (
            <Button
              compact
              tone="primary"
              label={panel.enable}
              disabled={panel.busy || !valid}
              onPress={() => void panel.configure(draft)}
            />
          )}
        </View>
      </View>
    </GroupedSection>
  );
}
