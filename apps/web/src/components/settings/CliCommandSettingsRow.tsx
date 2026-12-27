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

import { stackedThreadToast, toastManager } from "../ui/toast";
import { SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

const FAILURE_TITLES = {
  install: msg("Could not install cabricode"),
  uninstall: msg("Could not remove cabricode"),
  addToPath: msg("Could not add cabricode to PATH"),
} as const;

/** The desktop `cabricode` command's state, and its actions with a toast on failure. */
export function useDesktopCliCommand() {
  const m = useMessages();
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
  const description = state.shadowedBy
    ? resolve(
        msg`Another cabricode at ${{ path: state.shadowedBy }} runs first in a new terminal. Remove it to use CabriCode's.`,
      )
    : state.wslDistro !== undefined
      ? !installed
        ? resolve(
            msg`Run CabriCode's CLI as \`cabricode\` from any terminal in WSL (${{ distro: state.wslDistro }}).`,
          )
        : state.onPath
          ? resolve(
              msg`Installed in WSL (${{ distro: state.wslDistro }}) at ${{ path: state.installedPath }}. Open a new WSL terminal to use it.`,
            )
          : resolve(
              msg`Installed in WSL (${{ distro: state.wslDistro }}) at ${{ path: state.installedPath }}, which is not on your PATH yet. Add its folder to your PATH to run \`cabricode\`.`,
            )
      : !installed
        ? resolve(msg("Run CabriCode's CLI as `cabricode` from any terminal."))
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
                  msg`Installed at ${{ path: state.installedPath }}, which is not on your PATH yet. Add its folder to your PATH to run \`cabricode\`.`,
                );

  return (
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
              ? resolve(msg({ context: "verb, uninstalls the cabricode command" })`Remove`)
              : resolve(msg({ context: "verb, installs the cabricode command" })`Install`)}
          </Button>
        </div>
      }
    />
  );
}
