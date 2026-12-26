import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { writeAgentMcpServerOff } from "@t3tools/client-runtime/state/server";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type {
  EnvironmentId,
  ProjectId,
  ProviderThreadId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import type { ServerSettings } from "@t3tools/contracts/settings";
import { isAgentMcpServerOff, isT3McpServer } from "@t3tools/shared/agentTools";
import { T3UIKit } from "app-t3uikit";
import * as DateTime from "effect/DateTime";
import { msg } from "gt-i18n";
import * as Atom from "effect/reactivity/Atom";
import { useRef, useState } from "react";
import { renderRoot, Text, ViewController } from "nitro-ui-renderer";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { t3Platform } from "../../platform/native.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment, useEnvironmentScope } from "../../state/server.ts";
import { threadEnvironment } from "../../state/threads.ts";
import { TextScaleProvider } from "../../ui/AppText.tsx";
import { Button } from "../../ui/Button.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { impactHaptic } from "../../ui/uikit.ts";
import { RequestError, RequestField } from "./RequestCards.tsx";

type McpSignInTarget =
  | {
      readonly threadId: ThreadId;
      readonly providerThreadId: ProviderThreadId;
      readonly server: string;
    }
  /** A server of the environment's or a project's, signed in from Settings → Tools; T3 keeps it. */
  | { readonly gateway: true; readonly server: string; readonly projectId?: ProjectId };

const NOT_SIGNED_IN = Atom.make(false);
const NO_SETTINGS = Atom.make<ServerSettings | null>(null);

/**
 * apps/mobile's sign-in notice row: a system notice naming an MCP server that needs a sign-in
 * opens the sign-in sheet, until the server is signed in or turned off. Null for any other row.
 */
export function useMcpSignIn(environmentId: EnvironmentId, item: OrchestrationV2TurnItem) {
  const notice = item.type === "system_notice" && item.mcpSignIn !== undefined ? item : null;
  const canSignIn = useAtomValue(
    notice === null
      ? NOT_SIGNED_IN
      : threadEnvironment.mcpSignInStart.permissionAtom(environmentId),
  );
  const signedIn = useAtomValue(
    notice === null || notice.mcpSignIn === undefined
      ? NOT_SIGNED_IN
      : threadEnvironment.mcpSignedInAtom(environmentId, {
          threadId: notice.threadId,
          server: notice.mcpSignIn.server,
          noticeAt: DateTime.toEpochMillis(notice.updatedAt),
        }),
  );
  const settings = useAtomValue(
    notice === null ? NO_SETTINGS : serverEnvironment.settingsValueAtom(environmentId),
  );
  if (!canSignIn || notice?.mcpSignIn === undefined || notice.providerThreadId === null) {
    return null;
  }
  const target: McpSignInTarget = {
    threadId: notice.threadId,
    providerThreadId: notice.providerThreadId,
    server: notice.mcpSignIn.server,
  };
  const turnedOff = settings !== null && isAgentMcpServerOff(settings, target.server);
  return { signedIn, turnedOff, open: () => openMcpSignInSheet({ environmentId, target }) };
}

type SheetTarget = { readonly environmentId: EnvironmentId; readonly target: McpSignInTarget };

// One native sheet, reused; `session` keeps a result that lands after a close from acting.
const sheetTargetAtom = Atom.make<(SheetTarget & { readonly session: number }) | null>(null).pipe(
  Atom.keepAlive,
);
let sheet: ViewController | undefined;
let native: T3UIKit | undefined;
let sessions = 0;
const uikit = () => (native ??= new T3UIKit());

export function openMcpSignInSheet(target: SheetTarget) {
  const session = ++sessions;
  appAtomRegistry.set(sheetTargetAtom, { ...target, session });
  if (sheet === undefined) {
    sheet = new ViewController();
    renderRoot(
      <RegistryContext.Provider value={appAtomRegistry}>
        <TextScaleProvider>
          <SheetContent />
        </TextScaleProvider>
      </RegistryContext.Provider>,
      sheet,
    );
  }
  uikit().presentSheet(
    sheet,
    mNow(msg`Sign in to ${{ server: target.target.server }}`),
    "",
    () => {},
    () => {
      if (isOpen(session)) appAtomRegistry.set(sheetTargetAtom, null);
    },
  );
}

export const isMcpSignInSheetOpen = () => appAtomRegistry.get(sheetTargetAtom) !== null;

const isOpen = (session: number) => appAtomRegistry.get(sheetTargetAtom)?.session === session;

function SheetContent() {
  const target = useAtomValue(sheetTargetAtom);
  return target === null ? null : (
    <McpSignIn
      key={target.session}
      environmentId={target.environmentId}
      target={target.target}
      session={target.session}
    />
  );
}

const quiet = { reportFailure: false, reportDefect: false } as const;

/**
 * apps/mobile's McpSignInSheet: the agent keeps the credential; the user approves in a browser,
 * then pastes back the address it lands on, which is often a localhost page on another machine.
 */
function McpSignIn(props: {
  readonly environmentId: EnvironmentId;
  readonly target: McpSignInTarget;
  readonly session: number;
}) {
  const theme = useTheme();
  const m = useMessages();
  const canDismiss = useEnvironmentScope(props.environmentId, AuthSettingsWriteScope);
  const settings = useAtomValue(serverEnvironment.settingsValueAtom(props.environmentId));
  const dismissedServers = settings?.dismissedMcpSignIns;
  // A server T3 gives agents is switched in Settings; the agent's own one is turned off.
  // Codex config overrides split keys on every dot, so a dotted name cannot be turned off there.
  const target = props.target;
  const gateway = "gateway" in target;
  const gatewayInput = {
    server: target.server,
    ...(gateway && target.projectId !== undefined ? { projectId: target.projectId } : {}),
  };
  const ownServer =
    !gateway &&
    settings != null &&
    !isT3McpServer(settings, props.target.server) &&
    !props.target.server.includes(".");
  const [url, setUrl] = useState<string | null>(null);
  const callbackUrl = useRef("");
  const [hasCallback, setHasCallback] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const closed = () => !isOpen(props.session);
  const close = () => {
    if (closed()) return;
    appAtomRegistry.set(sheetTargetAtom, null);
    uikit().dismissSheet();
  };

  const failed = (result: AtomCommandResult<unknown, unknown> & { readonly _tag: "Failure" }) => {
    if (isAtomCommandInterrupted(result)) return;
    setError(
      errorDisplayMessage(squashAtomCommandFailure(result), mNow) ??
        mNow(msg("The sign-in couldn't continue. Try again.")),
    );
  };
  // The command marks the server signed in for the thread, which every notice about it shows.
  const signedIn = () => {
    impactHaptic();
    close();
  };
  const openSignInPage = async () => {
    setBusy(true);
    setError(null);
    let page = url;
    if (page === null) {
      const result = gateway
        ? await runAtomCommand(
            appAtomRegistry,
            serverEnvironment.mcpGatewaySignInStart,
            { environmentId: props.environmentId, input: gatewayInput },
            quiet,
          )
        : await runAtomCommand(
            appAtomRegistry,
            threadEnvironment.mcpSignInStart,
            { environmentId: props.environmentId, input: target },
            quiet,
          );
      if (closed()) return;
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
    if (!(await t3Platform().openURL(page)))
      setError(mNow(msg("Could not open the sign-in page.")));
  };
  const finish = async () => {
    const pasted = callbackUrl.current.trim();
    if (pasted.length === 0) return;
    setBusy(true);
    setError(null);
    const result = gateway
      ? await runAtomCommand(
          appAtomRegistry,
          serverEnvironment.mcpGatewaySignInComplete,
          {
            environmentId: props.environmentId,
            input: { ...gatewayInput, callbackUrl: pasted },
          },
          quiet,
        )
      : await runAtomCommand(
          appAtomRegistry,
          threadEnvironment.mcpSignInComplete,
          { environmentId: props.environmentId, input: { ...target, callbackUrl: pasted } },
          quiet,
        );
    if (closed()) return;
    setBusy(false);
    if (result._tag === "Success") signedIn();
    else failed(result);
  };

  return (
    <ScrollPage
      lazy
      gap={20}
      paddingTop={20}
      paddingBottom={20}
      paddingHorizontal={20}
      background={theme.sheet}
    >
      <Text fontSize={14} lineHeight={20} color={theme.muted}>
        {m(
          msg(
            "Approve access in your browser. It then opens a page that may not load: copy that page's address and paste it here.",
          ),
        )}
      </Text>
      <Button
        label={m(msg("Open sign-in page"))}
        icon="globe"
        tone="secondary"
        fullWidth
        disabled={busy}
        onPress={() => void openSignInPage()}
      />
      {url !== null ? (
        <RequestField
          placeholder="http://127.0.0.1:…/callback?code=…"
          editable={!busy}
          onChange={(text) => {
            callbackUrl.current = text;
            setHasCallback(text.trim().length > 0);
          }}
        />
      ) : null}
      <RequestError message={error} />
      {url !== null ? (
        <Button
          label={m(msg("Finish sign-in"))}
          tone="primary"
          fullWidth
          disabled={busy || !hasCallback}
          onPress={() => void finish()}
        />
      ) : null}
      {canDismiss && settings != null && ownServer ? (
        <Button
          label={m(msg("Turn off"))}
          tone="secondary"
          fullWidth
          disabled={busy}
          onPress={async () => {
            setBusy(true);
            setError(null);
            const result = await writeAgentMcpServerOff(
              props.environmentId,
              settings.disabledAgentMcpServers,
              { server: props.target.server, off: true },
              (disabledAgentMcpServers) =>
                runAtomCommand(
                  appAtomRegistry,
                  serverEnvironment.updateSettings,
                  {
                    environmentId: props.environmentId,
                    input: { patch: { disabledAgentMcpServers } },
                  },
                  quiet,
                ),
            );
            if (closed()) return;
            setBusy(false);
            if (result._tag === "Success") close();
            else failed(result);
          }}
        />
      ) : !gateway &&
        canDismiss &&
        dismissedServers !== undefined &&
        !dismissedServers.includes(props.target.server) ? (
        <Button
          label={m(msg("Don't ask again"))}
          tone="secondary"
          fullWidth
          disabled={busy}
          onPress={async () => {
            setBusy(true);
            setError(null);
            const result = await runAtomCommand(
              appAtomRegistry,
              serverEnvironment.updateSettings,
              {
                environmentId: props.environmentId,
                input: {
                  patch: { dismissedMcpSignIns: [...dismissedServers, props.target.server] },
                },
              },
              quiet,
            );
            if (closed()) return;
            setBusy(false);
            if (result._tag === "Success") close();
            else failed(result);
          }}
        />
      ) : null}
      <Button label={m(msg("Cancel"))} tone="secondary" fullWidth onPress={close} />
    </ScrollPage>
  );
}
