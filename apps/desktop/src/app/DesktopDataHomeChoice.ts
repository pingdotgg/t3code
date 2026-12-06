import {
  type DataHome,
  type DataHomeInput,
  DataHomeError,
  copyLegacyHome,
  useLegacyInPlace,
  useOwnHome,
} from "@l3tools/shared/dataHome";
import { LEGACY_PRODUCT_NAME } from "@l3tools/shared/legacyT3";
import * as Schema from "effect/Schema";
import type * as Electron from "electron";
import { msg } from "gt-i18n";

import { m } from "../i18n/messages.ts";

export type ShowMessageBox = (
  options: Electron.MessageBoxOptions,
) => Promise<{ readonly response: number }>;

const product = LEGACY_PRODUCT_NAME;
const isDataHomeError = Schema.is(DataHomeError);
const firstLaunch = { firstLaunch: true } as const;

/**
 * The first-launch choice for the upstream app's data. Runs after Electron is ready and before
 * any layer reads the data home. Resolves false when the user quits.
 */
export async function chooseDesktopDataHome(input: {
  readonly dataHome: DataHome;
  readonly dataHomeInput: DataHomeInput;
  readonly showMessageBox: ShowMessageBox;
  readonly title: string;
}): Promise<boolean> {
  const { legacyHome, l3Home } = input.dataHome;
  const actions = [
    () => useLegacyInPlace(input.dataHomeInput, firstLaunch),
    () => copyLegacyHome(input.dataHomeInput, firstLaunch),
    () => useOwnHome(input.dataHomeInput, firstLaunch),
  ] as const;
  for (;;) {
    const { response } = await input.showMessageBox({
      type: "question",
      title: input.title,
      message: m(msg`${{ product }} data was found. How should L3 Code use it?`),
      detail: m(
        msg`Use in place: L3 Code uses the data in ${{ legacyHome }}. Only one of the two apps can run at a time.

Copy: L3 Code copies the data to ${{ l3Home }}. ${{ product }} files are not changed.

Start fresh: L3 Code starts with empty data.

You can change this later with the l3 data command.`,
      ),
      buttons: [
        m(msg`Use ${{ product }} data in place`),
        m(msg`Copy to L3 Code`),
        m(msg`Start fresh`),
        m(msg`Quit`),
      ],
      defaultId: 1,
      cancelId: 3,
      noLink: true,
    });
    const action = actions[response];
    if (action === undefined) return false;
    for (;;) {
      try {
        await action();
        return true;
      } catch (error) {
        if (isDataHomeError(error) && error.code === "legacy-running") {
          const retry = await input.showMessageBox({
            type: "warning",
            title: input.title,
            message: m(msg`Quit ${{ product }}, then Retry.`),
            detail: m(msg`${{ product }} is running and using ${{ legacyHome }}.`),
            buttons: [m(msg`Retry`), m(msg`Back`)],
            defaultId: 0,
            cancelId: 1,
            noLink: true,
          });
          if (retry.response === 0) continue;
          break;
        }
        await input.showMessageBox({
          type: "error",
          title: input.title,
          message: m(msg`L3 Code could not use this data.`),
          detail: error instanceof Error ? error.message : String(error),
          buttons: [m(msg`Back`)],
          noLink: true,
        });
        break;
      }
    }
  }
}
