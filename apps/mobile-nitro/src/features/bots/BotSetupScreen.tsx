import { useAtomValue } from "@effect/atom-react";
import {
  MCP_APPS,
  type McpApp,
  mcpApprovalStep,
  mcpHandoffAction,
  mcpHandoffStep,
  OTHER_MCP_APP_STEPS,
  remoteMcpGateMessage,
  resolveRemoteMcpGate,
} from "@t3tools/client-runtime/bot-apps";
import { managedRelaySessionAtom } from "@t3tools/client-runtime/relay";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { msg } from "gt-i18n";
import { useNavigation, useRoute } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";
import { type ReactNode, useState } from "react";

import { type MessageResolver, useMessages } from "../../i18n/messages.ts";
import { copyText, t3Platform } from "../../platform/native.ts";
import type { SettingsRoutes } from "../../routes.ts";
import { relayEnvironmentDiscovery } from "../../state/cloud.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { Button } from "../../ui/Button.tsx";
import { useAppearanceTypography } from "../../ui/fonts.ts";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { rem, useTextRoles } from "../../ui/typography.ts";
import { settingsTargetsAtom } from "../settings/EnvironmentPicker.tsx";
import { Note, SettingsPage } from "../settings/controls.tsx";
import { openAccount } from "../settings/T3ConnectProfilePage.tsx";

const botApp = (id: SettingsRoutes["BotSetup"]["app"]) =>
  MCP_APPS.find((app) => app.id === id) ?? null;

export function botSetupTitle(id: SettingsRoutes["BotSetup"]["app"], m: MessageResolver): string {
  const app = botApp(id);
  return app === null ? m(msg("Connect another bot")) : m(msg`Connect ${{ bot: app.name }}`);
}

/** apps/mobile's BotSetupSheet: connects one bot to an environment through Cue Connect. */
export function BotSetupScreen() {
  const m = useMessages();
  const navigation = useNavigation();
  const params = useRoute().params as SettingsRoutes["BotSetup"];
  const target = useAtomValue(settingsTargetsAtom).find(
    (entry) => entry.environmentId === params.environmentId,
  );
  const signedIn = useAtomValue(managedRelaySessionAtom) !== null;
  const discovery = useAtomValue(relayEnvironmentDiscovery.stateValueAtom);
  const app = botApp(params.app);
  if (target === undefined) {
    return (
      <SettingsPage>
        <Note>{m(msg("Connect to an environment first."))}</Note>
      </SettingsPage>
    );
  }
  const gate = resolveRemoteMcpGate({
    signedIn,
    discovery,
    environmentId: params.environmentId,
    hostedApproval: target.serverConfig.environment.capabilities.mcpHostedApproval === true,
  });
  const blocked = remoteMcpGateMessage(gate, target.label, m);
  const checking = gate.kind === "checking" || discovery.refreshing;
  return (
    <SettingsPage>
      {gate.kind === "open" ? <ConnectSteps app={app} mcpUrl={gate.mcpUrl} /> : null}
      {blocked === null ? null : (
        <View layout={{ gap: rem(0.75) }}>
          <Body strong>{blocked.title}</Body>
          {blocked.detail === undefined ? null : <Body muted>{blocked.detail}</Body>}
          {gate.kind === "sign-in" ? (
            <Button
              label={m(msg("Sign in to Cue Connect"))}
              tone="primary"
              onPress={() => {
                navigation.goBack();
                openAccount();
              }}
            />
          ) : gate.kind === "on-computer" ? null : (
            <Button
              label={m(msg("Check again"))}
              disabled={checking}
              onPress={() =>
                void runAtomCommand(appAtomRegistry, relayEnvironmentDiscovery.refresh, undefined)
              }
            />
          )}
        </View>
      )}
    </SettingsPage>
  );
}

function ConnectSteps({ app, mcpUrl }: { readonly app: McpApp | null; readonly mcpUrl: string }) {
  const m = useMessages();
  const [anotherWay, setAnotherWay] = useState(false);
  if (app === null || anotherWay) {
    const message = app?.handoff.kind === "copy-message" ? app.handoff.message(mcpUrl) : null;
    const steps = [
      ...(app?.steps ?? OTHER_MCP_APP_STEPS).map((step) => m(step)),
      mcpApprovalStep(app, m),
    ];
    return (
      <View layout={{ gap: rem(1.25) }}>
        <CopyBlock label={m(msg("URL"))} text={mcpUrl} />
        {message === null ? null : (
          <CopyBlock label={m(msg({ context: "message to send" })`Message`)} text={message} />
        )}
        {steps.map((step, index) => (
          <Step key={step} number={index + 1}>
            <Body>{step}</Body>
          </Step>
        ))}
        {app === null ? (
          <Note>{m(msg("Apps that require their own client ID cannot connect."))}</Note>
        ) : (
          <Button
            tone="text"
            label={
              app.handoff.kind === "commands"
                ? m(msg("Back to commands"))
                : m(msg("Back to one click"))
            }
            onPress={() => setAnotherWay(false)}
          />
        )}
      </View>
    );
  }
  return (
    <View layout={{ gap: rem(1.25) }}>
      <Step number={1}>
        <Handoff app={app} mcpUrl={mcpUrl} />
      </Step>
      <Step number={2}>
        <Body>{mcpApprovalStep(app, m)}</Body>
      </Step>
      <Button
        tone="text"
        label={m(msg("Set up another way"))}
        onPress={() => setAnotherWay(true)}
      />
    </View>
  );
}

function Handoff({ app, mcpUrl }: { readonly app: McpApp; readonly mcpUrl: string }) {
  const m = useMessages();
  const theme = useTheme();
  const size = useTextRoles();
  const { monoFont } = useAppearanceTypography();
  const action = mcpHandoffAction(app, mcpUrl, m);
  const handOff = async () => {
    if (action === null) return;
    if (action.copy !== null) copyText(action.copy.text);
    const opened =
      action.appLink !== null &&
      (await t3Platform()
        .openURL(action.appLink)
        .catch(() => false));
    if (!opened) void t3Platform().openURL(action.link);
  };
  return (
    <View layout={{ gap: rem(0.75) }}>
      <Body>{mcpHandoffStep(app, m)}</Body>
      {app.handoff.kind === "commands"
        ? app.handoff.commands(mcpUrl).map((command) => <CopyBlock key={command} text={command} />)
        : null}
      {action?.copy ? (
        <View
          layout={{ paddingTop: 10, paddingBottom: 10, paddingLeft: 12, paddingRight: 12 }}
          style={{ background: theme.subtleStrong, cornerRadius: 12 }}
        >
          <Text
            font={monoFont}
            fontSize={size("footnote")}
            color={theme.foreground}
            numberOfLines={0}
          >
            {action.copy.text}
          </Text>
        </View>
      ) : null}
      {action === null ? null : (
        <Button tone="primary" label={action.label} onPress={() => void handOff()} />
      )}
      {app.note ? <Body muted>{m(app.note)}</Body> : null}
    </View>
  );
}

function Body(props: {
  readonly children: string;
  readonly strong?: boolean;
  readonly muted?: boolean;
}) {
  const theme = useTheme();
  const size = useTextRoles();
  return (
    <Text
      fontSize={size(props.strong === true ? "headline" : "body")}
      fontWeight={props.strong === true ? "medium" : "regular"}
      color={props.muted === true ? theme.muted : theme.foreground}
      numberOfLines={0}
    >
      {props.children}
    </Text>
  );
}

function Step({ number, children }: { readonly number: number; readonly children: ReactNode }) {
  const theme = useTheme();
  const size = useTextRoles();
  return (
    <View layout={{ flexDirection: "row", gap: rem(0.75) }}>
      <View
        layout={{ width: 24, height: 24, alignItems: "center", justifyContent: "center" }}
        style={{ background: theme.subtleStrong, cornerRadius: 12 }}
      >
        <Text fontSize={size("caption")} fontWeight="medium" color={theme.muted}>
          {String(number)}
        </Text>
      </View>
      <View layout={{ flex: 1 }}>{children}</View>
    </View>
  );
}

function CopyBlock({ label, text }: { readonly label?: string; readonly text: string }) {
  const theme = useTheme();
  const size = useTextRoles();
  const { monoFont } = useAppearanceTypography();
  const [copied, setCopied] = useState(false);
  return (
    <Pressable
      onPress={() => {
        copyText(text);
        setCopied(true);
      }}
      layout={{
        flexDirection: "row",
        alignItems: "center",
        gap: rem(0.5),
        paddingTop: 10,
        paddingBottom: 10,
        paddingLeft: 12,
        paddingRight: 12,
      }}
      style={{ background: theme.subtleStrong, cornerRadius: 12 }}
    >
      <View layout={{ flex: 1, gap: 2 }}>
        {label === undefined ? null : (
          <Text fontSize={size("caption")} color={theme.muted}>
            {label}
          </Text>
        )}
        <Text
          font={monoFont}
          fontSize={size("footnote")}
          color={theme.foreground}
          numberOfLines={0}
        >
          {text}
        </Text>
      </View>
      <Icon name={copied ? "checkmark" : "doc.on.doc"} size={15} color={theme.icon} />
    </Pressable>
  );
}
