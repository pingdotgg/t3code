/* oxlint-disable t3code/no-untranslated-copy -- the fork's words, in English until it translates them (FORK.md) */
import {
  AuthTerminalOperateScope,
  type EnvironmentId,
  type ServerProvider,
} from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { TerminalIcon } from "lucide-react";
import { useState } from "react";

import { resolveOnboardingProviderLoginCommand } from "../../onboarding/providerReadiness.logic";
import { signsInByTerminal } from "../../onboarding/forkProviderLoginCommands";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { AgentInstallTerminal, type AgentTerminalSession } from "../onboarding/WelcomePage";
import { Button } from "../ui/button";

/**
 * Pi, Muse Code, Kiro and fx sign in only by a command on the machine they run on. The card
 * shows that command, and opens a terminal there with it typed in, run only when the user presses
 * Enter (the terminal scope, as the Welcome page's setup terminal).
 */
export function ProviderTerminalSignIn(props: {
  readonly environmentId: EnvironmentId;
  readonly provider: ServerProvider | undefined;
  readonly agent: string;
  readonly hidden: boolean;
}) {
  const { environmentId, provider } = props;
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const canOperateTerminal = useEnvironmentScope(environmentId, AuthTerminalOperateScope);
  const refreshProviders = useAtomCommand(serverEnvironment.refreshProviders, {
    reportFailure: false,
  });
  const [session, setSession] = useState<AgentTerminalSession | null>(null);
  if (
    props.hidden ||
    provider === undefined ||
    config === null ||
    !provider.installed ||
    provider.auth.status === "authenticated" ||
    !signsInByTerminal(provider.driver)
  ) {
    return null;
  }
  const command = resolveOnboardingProviderLoginCommand(
    provider,
    config.settings,
    config.environment.platform.os,
  );
  if (command === null) return null;
  const refresh = () =>
    void refreshProviders({ environmentId, input: { instanceId: provider.instanceId } });
  return (
    <div className="grid max-w-xl gap-1.5 pt-1 text-xs">
      <p className="text-muted-foreground [overflow-wrap:anywhere]">
        {"Sign in on the machine this agent runs on: "}
        <code className="rounded bg-muted px-1 font-mono">{command}</code>
        {provider.driver === "pi" ? ", then type /login." : "."}
      </p>
      {canOperateTerminal ? (
        <Button
          type="button"
          size="xs"
          variant="outline"
          className="w-fit"
          disabled={session !== null}
          onClick={() =>
            setSession({
              environmentId,
              providerInstanceId: provider.instanceId,
              agent: props.agent,
              cwd: config.cwd,
              command,
              keybindings: config.keybindings,
            })
          }
        >
          <TerminalIcon />
          Sign in in a terminal
        </Button>
      ) : null}
      {session !== null ? (
        <AgentInstallTerminal
          session={session}
          onCommandFinished={refresh}
          onClose={() => {
            setSession(null);
            refresh();
          }}
        />
      ) : null}
    </div>
  );
}
