import { useAtomValue } from "@effect/atom-react";
import { displaySandboxName } from "@t3tools/shared/sandbox/sandboxNames";
import { useGT } from "gt-react-native";
import { View } from "react-native";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { sandboxNameScriptAtom } from "../../state/preferences";
import {
  cancelSandboxOperation,
  dismissSandboxOperation,
  sandboxOperationAtom,
} from "../../state/sandbox";
import { SettingsSection } from "../settings/components/SettingsSection";

const VISIBLE_LOG_LINES = 8;

/** The sandbox operation in progress, or the one that just failed, with its latest log lines. */
export function SandboxOperationCard() {
  const gt = useGT();
  const operation = useAtomValue(sandboxOperationAtom);
  const sandboxNameScript = useAtomValue(sandboxNameScriptAtom);
  if (!operation) return null;
  const failed = operation.phase === "failed";
  const name =
    operation.sandboxName === null
      ? null
      : displaySandboxName(operation.sandboxName, sandboxNameScript);
  const lastLine = operation.logs.at(-1);
  // A failure usually is the last lines of the log; do not print them twice.
  const logs =
    failed && lastLine !== undefined && operation.message.includes(lastLine)
      ? []
      : operation.logs.slice(-VISIBLE_LOG_LINES);
  const title = failed
    ? gt`Sandbox failed`
    : operation.kind === "create"
      ? name
        ? gt`Creating ${{ sandbox: name }}`
        : gt`Creating sandbox`
      : operation.kind === "open"
        ? gt`Opening ${{ sandbox: name ?? "" }}`
        : operation.kind === "connect-all"
          ? gt`Connecting sandboxes`
          : gt`Building image`;
  return (
    <SettingsSection title={title}>
      <View className="gap-3 p-4">
        <View className="flex-row items-center gap-3">
          {failed ? (
            <SymbolView
              name="exclamationmark.triangle"
              size={18}
              tintColorClassName="accent-danger-foreground"
              type="monochrome"
            />
          ) : (
            <AppActivityIndicator colorClassName="accent-foreground-muted" />
          )}
          <Text
            textRole="body"
            className={
              failed ? "min-w-0 flex-1 text-danger-foreground" : "min-w-0 flex-1 text-foreground"
            }
          >
            {operation.message}
          </Text>
        </View>
        {logs.length > 0 ? (
          <Text selectable className="font-mono text-xs text-foreground-muted">
            {logs.join("\n")}
          </Text>
        ) : null}
        <Button
          label={failed ? gt`Dismiss` : gt`Cancel`}
          size="compact"
          onPress={failed ? dismissSandboxOperation : cancelSandboxOperation}
        />
      </View>
    </SettingsSection>
  );
}
