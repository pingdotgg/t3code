import { useAtomValue } from "@effect/atom-react";
import {
  type McpApp,
  mcpApprovalStep,
  mcpHandoffAction,
  mcpHandoffStep,
  OTHER_MCP_APP_STEPS,
  remoteMcpGateMessage,
  resolveRemoteMcpGate,
} from "@t3tools/client-runtime/bot-apps";
import { managedRelaySessionAtom } from "@t3tools/client-runtime/relay";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { T, useGT, useMessages } from "gt-react-native";
import { type ReactNode, useState } from "react";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { Sheet } from "../../components/ui/Sheet";
import { SheetScrollView } from "../../components/ui/SheetScrollView";
import { tryCopyTextWithHaptic } from "../../lib/copyTextWithHaptic";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import { relayEnvironmentDiscovery } from "../../state/relay";
import { useAtomCommand } from "../../state/use-atom-command";
import { openAccount } from "../layout/account-presentation";
import { CopyTextButton } from "../threads/CopyTextButton";

/** Connects one bot to an environment through its Cue Connect address. */
export function BotSetupSheet(props: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  /** Whether the sign-in page can ask for the access level itself. */
  readonly hostedApproval: boolean;
  readonly choice: McpApp | "other";
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const signedIn = useAtomValue(managedRelaySessionAtom) !== null;
  const discovery = useAtomValue(relayEnvironmentDiscovery.stateValueAtom);
  const refresh = useAtomCommand(relayEnvironmentDiscovery.refresh, "relay environment refresh");
  const gate = resolveRemoteMcpGate({
    signedIn,
    discovery,
    environmentId: props.environmentId,
    hostedApproval: props.hostedApproval,
  });
  const blocked = remoteMcpGateMessage(gate, props.environmentLabel, m);
  const app = props.choice === "other" ? null : props.choice;
  return (
    <Sheet
      title={app === null ? gt`Connect another bot` : gt`Connect ${{ bot: app.name }}`}
      onClose={props.onClose}
    >
      <SheetScrollView className="flex-1 bg-sheet-solid" contentContainerClassName="gap-5 p-5">
        {gate.kind === "open" ? (
          <ConnectSteps app={app} mcpUrl={gate.mcpUrl} />
        ) : (
          <View className="gap-3">
            <Text textRole="headline" className="font-t3-medium">
              {blocked?.title}
            </Text>
            {blocked?.detail === undefined ? null : (
              <Text className="text-foreground-muted">{blocked.detail}</Text>
            )}
            {gate.kind === "sign-in" ? (
              <Button
                label={gt`Sign in to Cue Connect`}
                tone="primary"
                onPress={() => {
                  props.onClose();
                  openAccount();
                }}
              />
            ) : gate.kind === "on-computer" ? null : (
              <Button
                label={gt`Check again`}
                loading={gate.kind === "checking" || discovery.refreshing}
                onPress={() => void refresh()}
              />
            )}
          </View>
        )}
      </SheetScrollView>
    </Sheet>
  );
}

function ConnectSteps({ app, mcpUrl }: { readonly app: McpApp | null; readonly mcpUrl: string }) {
  const gt = useGT();
  const m = useMessages();
  const [anotherWay, setAnotherWay] = useState(false);
  if (app === null || anotherWay) {
    const message = app?.handoff.kind === "copy-message" ? app.handoff.message(mcpUrl) : null;
    return (
      <>
        <CopyBlock label={gt`URL`} text={mcpUrl} />
        {message === null ? null : (
          <CopyBlock label={gt({ context: "message to send" })`Message`} text={message} />
        )}
        {[
          ...(app?.steps ?? OTHER_MCP_APP_STEPS).map((step) => m(step)),
          mcpApprovalStep(app, m),
        ].map((step, index) => (
          <Step key={step} number={index + 1}>
            <Text>{step}</Text>
          </Step>
        ))}
        {app === null ? (
          <Text textRole="footnote" className="text-foreground-muted">
            <T>Apps that require their own client ID cannot connect.</T>
          </Text>
        ) : (
          <Button
            tone="text"
            label={app.handoff.kind === "commands" ? gt`Back to commands` : gt`Back to one click`}
            onPress={() => setAnotherWay(false)}
          />
        )}
      </>
    );
  }
  return (
    <>
      <Step number={1}>
        <Handoff app={app} mcpUrl={mcpUrl} />
      </Step>
      <Step number={2}>
        <Text>{mcpApprovalStep(app, m)}</Text>
      </Step>
      <Button tone="text" label={gt`Set up another way`} onPress={() => setAnotherWay(true)} />
    </>
  );
}

function Handoff({ app, mcpUrl }: { readonly app: McpApp; readonly mcpUrl: string }) {
  const gt = useGT();
  const m = useMessages();
  const action = mcpHandoffAction(app, mcpUrl, m);
  const handOff = async () => {
    if (action === null) return;
    // The app opens only once the copy lands, so it never gets an older clipboard.
    if (action.copy !== null && !(await tryCopyTextWithHaptic(action.copy.text))) {
      Dialog.alert(gt`Could not copy`, gt`Use Set up another way.`);
      return;
    }
    if (action.appLink !== null && (await tryOpenExternalUrl(action.appLink, "mcp-app"))) return;
    if (!(await tryOpenExternalUrl(action.link, "mcp-app"))) {
      Dialog.alert(gt`Could not open the link`, action.link);
    }
  };
  return (
    <View className="gap-3">
      <Text>{mcpHandoffStep(app, m)}</Text>
      {app.handoff.kind === "commands"
        ? app.handoff.commands(mcpUrl).map((command) => <CopyBlock key={command} text={command} />)
        : null}
      {action === null ? null : (
        <>
          {action.copy === null ? null : (
            <Text className="rounded-xl bg-subtle px-3 py-2.5 font-mono text-sm">
              {action.copy.text}
            </Text>
          )}
          <Button tone="primary" label={action.label} onPress={() => void handOff()} />
        </>
      )}
      {app.note ? (
        <Text textRole="footnote" className="text-foreground-muted">
          {m(app.note)}
        </Text>
      ) : null}
    </View>
  );
}

function Step({ number, children }: { readonly number: number; readonly children: ReactNode }) {
  return (
    <View className="flex-row gap-3">
      <View className="size-6 items-center justify-center rounded-full bg-subtle">
        <Text textRole="caption" className="font-t3-medium text-foreground-muted">
          {number}
        </Text>
      </View>
      <View className="min-w-0 flex-1">{children}</View>
    </View>
  );
}

function CopyBlock({ label, text }: { readonly label?: string; readonly text: string }) {
  const gt = useGT();
  return (
    <View className="flex-row items-center gap-2 rounded-xl bg-subtle px-3 py-1.5">
      <View className="min-w-0 flex-1 py-1">
        {label === undefined ? null : (
          <Text textRole="caption" className="text-foreground-muted">
            {label}
          </Text>
        )}
        <Text selectable className="font-mono text-sm">
          {text}
        </Text>
      </View>
      <CopyTextButton
        text={text}
        accessibilityLabel={label === undefined ? gt`Copy command` : gt`Copy ${{ label }}`}
      />
    </View>
  );
}
