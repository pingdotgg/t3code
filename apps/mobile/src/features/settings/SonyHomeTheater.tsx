import { useAtomValue } from "@effect/atom-react";
import { sonyPanel, sonyPanelAtom } from "@t3tools/client-runtime/sony-home-theater";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { isSonySpeakerAddress } from "@t3tools/contracts/sonyHomeTheater";
import { useState } from "react";
import { useMessages } from "gt-react-native";
import { View } from "react-native";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { ListSection } from "../../components/ui/ListSection";
import { ListInputRow } from "../../components/ui/ListInputRow";
import { appAtomRegistry } from "../../state/atom-registry";
import { serverEnvironment } from "../../state/server";

export function SonyHomeTheater({ environmentId }: { environmentId: EnvironmentId }) {
  const m = useMessages();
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
    <ListSection
      title={panel.title}
      {...(!address ? { footer: panel.hint } : {})}
      problem={panel.error ?? (!address && draft && !valid ? panel.invalid : undefined)}
    >
      {!address && (
        <ListInputRow
          keyboard="verbatim"
          accessibilityLabel={panel.field}
          placeholder={panel.field}
          disabled={panel.busy}
          value={draft}
          onChangeText={setDraft}
        />
      )}
      <View className="gap-3 p-4">
        {address && <Text textRole="body">{address}</Text>}
        {panel.status && <Text textRole="footnote">{panel.status}</Text>}
        {canConfigure && (
          <>
            <Button
              size="compact"
              label={panel.find}
              disabled={panel.busy}
              onPress={() => void panel.discover()}
            />
            {panel.empty && <Text textRole="footnote">{panel.empty}</Text>}
            {panel.devices.map((device) => (
              <Button
                key={device.address}
                size="compact"
                label={`${device.name} · ${device.address}`}
                disabled={panel.busy || device.address === address}
                onPress={() => void panel.configure(device.address)}
              />
            ))}
          </>
        )}
        {panel.levels.map((row) => (
          <View key={row.channel} className="flex-row items-center gap-2">
            <Text textRole="body" className="flex-1">
              {row.label}
            </Text>
            <Button
              size="compact"
              label="−"
              accessibilityLabel={row.decrease}
              disabled={panel.busy || !row.down}
              onPress={() => void panel.run(row.down)}
            />
            <Text textRole="body" className="min-w-7 text-center tabular-nums">
              {row.value}
            </Text>
            <Button
              size="compact"
              label="+"
              accessibilityLabel={row.increase}
              disabled={panel.busy || !row.up}
              onPress={() => void panel.run(row.up)}
            />
          </View>
        ))}
        <View className="flex-row flex-wrap items-center gap-2">
          {address ? (
            <>
              <Button
                size="compact"
                tone="primary"
                label={panel.refresh}
                disabled={panel.busy}
                onPress={() => void panel.run("refresh")}
              />
              {panel.playback.map(({ action, label }) => (
                <Button
                  key={action}
                  size="compact"
                  label={label}
                  disabled={panel.busy}
                  onPress={() => void panel.run(action)}
                />
              ))}
              {mute && (
                <Button
                  size="compact"
                  label={mute.label}
                  disabled={panel.busy}
                  onPress={() => void panel.run(mute.action)}
                />
              )}
              {canConfigure && (
                <Button
                  size="compact"
                  tone="text"
                  label={panel.disable}
                  disabled={panel.busy}
                  onPress={() => void panel.configure(null)}
                />
              )}
            </>
          ) : (
            <Button
              size="compact"
              tone="primary"
              label={panel.enable}
              disabled={panel.busy || !valid}
              onPress={() => void panel.configure(draft)}
            />
          )}
        </View>
      </View>
    </ListSection>
  );
}
