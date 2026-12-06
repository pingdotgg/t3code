import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { msg, T, useMessages } from "gt-react";
import { useState } from "react";

import {
  desktopCliCommandStateAtom,
  getDesktopCliCommandBridge,
  refreshDesktopCliCommandState,
} from "~/state/desktopCliCommand";
import { useEnvironmentQuery } from "~/state/query";
import { Button } from "../ui/button";
import { m } from "../../i18n/messages";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

const FAILURE_TITLES = {
  install: msg("Could not install t3"),
  uninstall: msg("Could not remove t3"),
  addToPath: msg("Could not add t3 to PATH"),
  installWsl: msg("Could not install t3 in WSL"),
  uninstallWsl: msg("Could not remove t3 from WSL"),
} as const;

/** The desktop `t3` command's state, and its actions with a toast on failure. */
export function useDesktopCliCommand() {
  const bridge = getDesktopCliCommandBridge();
  const query = useEnvironmentQuery(bridge ? desktopCliCommandStateAtom : null);
  const [pending, setPending] = useState(false);

  const run = (action: keyof typeof FAILURE_TITLES) => {
    if (!bridge || pending) return;
    setPending(true);
    void bridge[action]()
      .then(refreshDesktopCliCommandState)
      .catch((error: unknown) => {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: m(FAILURE_TITLES[action]),
            description:
              error instanceof Error
                ? (thrownErrorMessage(error, m) ?? error.message)
                : m(msg("Something went wrong.")),
          }),
        );
      })
      .finally(() => setPending(false));
  };

  return {
    state: bridge ? query.data : undefined,
    busy: pending || query.isPending,
    run,
  };
}

export function CliCommandSettingsRow() {
  const searchableSetting = useSearchableSetting();
  const { state, busy, run } = useDesktopCliCommand();
  const resolve = useMessages();

  if (!state?.supported) return null;
  const installed = state.installedPath !== null;
  const wslInstalled = state.wslInstalledPath !== null;
  const description = state.shadowedBy
    ? resolve(
        msg`Another t3 at ${{ path: state.shadowedBy }} runs first in a new terminal. Remove it to use T3 Code's.`,
      )
    : !installed
      ? resolve(msg`Run T3 Code's CLI as \`t3\` from any terminal.`)
      : state.onPath
        ? resolve(
            msg`Installed at ${{ path: state.installedPath }}. Open a new terminal to use it.`,
          )
        : state.pathSetup?.added
          ? resolve(
              msg`Installed at ${{ path: state.installedPath }} and added to PATH in ${{ file: state.pathSetup.file }}. Open a new terminal to use it.`,
            )
          : state.pathSetup
            ? resolve(
                msg`Installed at ${{ path: state.installedPath }}, which is not on your PATH yet.`,
              )
            : resolve(
                msg`Installed at ${{ path: state.installedPath }}, which is not on your PATH yet. Add its folder to your PATH to run \`t3\`.`,
              );

  return (
    <>
      <SettingsRow
        {...searchableSetting("cli-command")}
        description={description}
        control={
          <div className="flex gap-2">
            {state.pathSetup && !state.pathSetup.added ? (
              <Button size="sm" variant="outline" disabled={busy} onClick={() => run("addToPath")}>
                <T>Add to PATH</T>
              </Button>
            ) : null}
            <Button
              size="sm"
              variant="outline"
              disabled={busy || (!installed && Boolean(state.shadowedBy))}
              onClick={() => run(installed ? "uninstall" : "install")}
            >
              {installed
                ? resolve(msg({ context: "verb, uninstalls the t3 command" })`Remove`)
                : resolve(msg({ context: "verb, installs the t3 command" })`Install`)}
            </Button>
          </div>
        }
      />
      {state.wslSupported ? (
        <SettingsRow
          {...searchableSetting("wsl-cli-command")}
          title={resolve(msg("t3 command in WSL"))}
          description={
            state.wslStatusUnavailable
              ? resolve(
                  msg`Could not check the t3 command in ${{ distro: state.wslInstalledDistro ?? "WSL" }}. Check that the distro is available.`,
                )
              : wslInstalled
                ? state.wslBackendEnabled
                  ? resolve(
                      msg`Installed at ${{ path: state.wslInstalledPath }} in ${{ distro: state.wslInstalledDistro ?? "WSL" }}. Ensure ~/.local/bin is on your shell PATH.`,
                    )
                  : resolve(
                      msg`Installed at ${{ path: state.wslInstalledPath }} in ${{ distro: state.wslInstalledDistro ?? "WSL" }}. Ensure ~/.local/bin is on your shell PATH. Enable the WSL backend to open projects.`,
                    )
                : !state.wslBackendEnabled
                  ? resolve(
                      msg(
                        "Enable the WSL backend in Sharing & access before installing the WSL command.",
                      ),
                    )
                  : resolve(
                      msg(
                        "Run t3 app from WSL to open the current Linux project in the Windows desktop app.",
                      ),
                    )
          }
          control={
            <Button
              size="sm"
              variant="outline"
              disabled={busy || (!wslInstalled && !state.wslBackendEnabled)}
              onClick={() => run(wslInstalled ? "uninstallWsl" : "installWsl")}
            >
              {wslInstalled
                ? resolve(msg({ context: "verb, uninstalls the t3 command" })`Remove`)
                : resolve(msg({ context: "verb, installs the t3 command" })`Install`)}
            </Button>
          }
        />
      ) : null}
    </>
  );
}
