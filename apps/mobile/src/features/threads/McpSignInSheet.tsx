import { useAtomValue } from "@effect/atom-react";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type {
  EnvironmentId,
  ProjectId,
  ProviderThreadId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { writeAgentMcpServerOff } from "@t3tools/client-runtime/state/server";
import { isT3McpServer } from "@t3tools/shared/agentTools";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import * as Haptics from "expo-haptics";
import { msg, T, useGT, useMessages } from "gt-react-native";
import { useRef, useState } from "react";
import { ScrollView } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text, AppTextInput as TextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { Sheet } from "../../components/ui/Sheet";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";

export type McpSignInTarget =
  | {
      readonly threadId: ThreadId;
      readonly providerThreadId: ProviderThreadId;
      readonly server: string;
    }
  /** A server of the environment's or a project's, signed in from Settings → Tools; T3 keeps it. */
  | { readonly gateway: true; readonly server: string; readonly projectId?: ProjectId };

/**
 * Signs an agent's MCP server in from the notice that says it needs one, or one of the
 * environment's servers from Settings → Tools. The user approves in a browser, then pastes back
 * the address it lands on, which is often a localhost page on another machine.
 */
export function McpSignInSheet(props: {
  readonly environmentId: EnvironmentId;
  readonly target: McpSignInTarget;
  readonly onShown?: () => void;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const insets = useSafeAreaInsets();
  const { server } = props.target;
  const start = useAtomCommand(threadEnvironment.mcpSignInStart, {
    label: "start MCP sign-in",
    reportFailure: false,
    reportDefect: false,
  });
  const complete = useAtomCommand(threadEnvironment.mcpSignInComplete, {
    label: "finish MCP sign-in",
    reportFailure: false,
    reportDefect: false,
  });
  const startGateway = useAtomCommand(serverEnvironment.mcpGatewaySignInStart, {
    label: "start MCP sign-in",
    reportFailure: false,
    reportDefect: false,
  });
  const completeGateway = useAtomCommand(serverEnvironment.mcpGatewaySignInComplete, {
    label: "finish MCP sign-in",
    reportFailure: false,
    reportDefect: false,
  });
  const target = props.target;
  const gateway = "gateway" in target;
  const gatewayInput = {
    server,
    ...(gateway && target.projectId !== undefined ? { projectId: target.projectId } : {}),
  };
  const canDismiss = useEnvironmentScope(props.environmentId, AuthSettingsWriteScope);
  const settings = useAtomValue(serverEnvironment.settingsValueAtom(props.environmentId));
  const dismissedServers = settings?.dismissedMcpSignIns;
  // A server T3 gives agents is switched in Settings; the agent's own one is turned off.
  // Codex config overrides split keys on every dot, so a dotted name cannot be turned off there.
  const ownServer =
    !gateway && settings != null && !isT3McpServer(settings, server) && !server.includes(".");
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, {
    label: "stop MCP sign-in notices",
    reportFailure: false,
    reportDefect: false,
  });
  const [url, setUrl] = useState<string | null>(null);
  const [callbackUrl, setCallbackUrl] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // A result that lands after the sheet closed must not open a browser or report anything.
  const closed = useRef(false);
  const [open, setOpen] = useState(true);
  const close = () => {
    closed.current = true;
    setOpen(false);
  };

  const failed = (result: AtomCommandResult<unknown, unknown> & { readonly _tag: "Failure" }) => {
    if (isAtomCommandInterrupted(result)) return;
    setError(
      errorDisplayMessage(squashAtomCommandFailure(result), m) ??
        m(msg("The sign-in couldn't continue. Try again.")),
    );
  };
  // The command marks the server signed in for the thread, which every notice about it shows.
  const signedIn = () => {
    void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
    close();
  };
  const openSignInPage = async () => {
    setBusy(true);
    setError(null);
    let page = url;
    if (page === null) {
      const result = gateway
        ? await startGateway({ environmentId: props.environmentId, input: gatewayInput })
        : await start({ environmentId: props.environmentId, input: target });
      if (closed.current) return;
      if (result._tag === "Failure") {
        setBusy(false);
        failed(result);
        return;
      }
      if (result.value.authorizationUrl === null) {
        setBusy(false);
        signedIn();
        return;
      }
      page = result.value.authorizationUrl;
      setUrl(page);
    }
    setBusy(false);
    if (!(await tryOpenExternalUrl(page, "provider-auth"))) {
      setError(gt`Could not open the sign-in page.`);
    }
  };
  const finish = async () => {
    const pasted = callbackUrl.trim();
    if (pasted.length === 0) return;
    setBusy(true);
    setError(null);
    const result = gateway
      ? await completeGateway({
          environmentId: props.environmentId,
          input: { ...gatewayInput, callbackUrl: pasted },
        })
      : await complete({
          environmentId: props.environmentId,
          input: { ...target, callbackUrl: pasted },
        });
    if (closed.current) return;
    setBusy(false);
    if (result._tag === "Success") signedIn();
    else failed(result);
  };

  return (
    <Sheet
      title={gt`Sign in to ${{ server }}`}
      open={open}
      onShown={props.onShown}
      onClose={() => {
        closed.current = true;
        props.onClose();
      }}
    >
      <ScrollView
        className="flex-1 bg-sheet-solid"
        contentInsetAdjustmentBehavior="automatic"
        contentContainerClassName="gap-5 p-5"
        contentContainerStyle={{ paddingBottom: insets.bottom + 20 }}
        keyboardShouldPersistTaps="handled"
      >
        <Text className="font-sans text-sm leading-5 text-foreground-muted">
          <T>
            Approve access in your browser. It then opens a page that may not load: copy that page's
            address and paste it here.
          </T>
        </Text>
        <Button
          label={gt`Open sign-in page`}
          icon="globe"
          tone="secondary"
          disabled={busy}
          onPress={() => void openSignInPage()}
          fullWidth
        />
        {url !== null ? (
          <TextInput
            accessibilityLabel={gt`Address of the page your browser opened`}
            placeholder="http://127.0.0.1:…/callback?code=…"
            value={callbackUrl}
            onChangeText={setCallbackUrl}
            editable={!busy}
            autoCorrect={false}
            autoCapitalize="none"
            keyboardType="url"
            spellCheck={false}
            returnKeyType="done"
            onSubmitEditing={() => void finish()}
          />
        ) : null}
        {error !== null ? (
          <Text
            accessibilityRole="alert"
            accessibilityLiveRegion="polite"
            className="font-sans text-sm text-danger-foreground"
          >
            {error}
          </Text>
        ) : null}
        {url !== null ? (
          <Button
            label={gt`Finish sign-in`}
            tone="primary"
            loading={busy}
            disabled={busy || callbackUrl.trim().length === 0}
            onPress={() => void finish()}
            fullWidth
          />
        ) : null}
        {canDismiss && settings != null && ownServer ? (
          <Button
            label={gt`Turn off`}
            accessibilityLabel={gt`Turn off ${{ server }} for agents in base-layer`}
            tone="secondary"
            disabled={busy}
            onPress={async () => {
              setBusy(true);
              setError(null);
              const result = await writeAgentMcpServerOff(
                props.environmentId,
                settings.disabledAgentMcpServers,
                { server, off: true },
                (disabledAgentMcpServers) =>
                  updateSettings({
                    environmentId: props.environmentId,
                    input: { patch: { disabledAgentMcpServers } },
                  }),
              );
              if (closed.current) return;
              setBusy(false);
              if (result._tag === "Success") close();
              else failed(result);
            }}
            fullWidth
          />
        ) : !gateway &&
          canDismiss &&
          dismissedServers !== undefined &&
          !dismissedServers.includes(server) ? (
          <Button
            label={gt`Don't ask again`}
            tone="secondary"
            disabled={busy}
            onPress={async () => {
              setBusy(true);
              setError(null);
              const result = await updateSettings({
                environmentId: props.environmentId,
                input: { patch: { dismissedMcpSignIns: [...dismissedServers, server] } },
              });
              if (closed.current) return;
              setBusy(false);
              if (result._tag === "Success") close();
              else failed(result);
            }}
            fullWidth
          />
        ) : null}
        <Button label={gt`Cancel`} tone="secondary" onPress={close} fullWidth />
      </ScrollView>
    </Sheet>
  );
}
