// rocc fork: the message for a home that another rocc server owns. Upstream's text recommends
// `t3 service` and `t3 update` commands, which this fork refuses because they install upstream t3.
import * as Option from "effect/Option";
import { msg } from "gt-i18n";

import { m } from "../i18n/messages.ts";
import type { HomeOwner } from "./DesktopHomeOwner.ts";

export const runningServerDetail = (owner: Option.Option<HomeOwner>): string =>
  Option.match(owner, {
    onNone: () =>
      m(msg("Another rocc server is using this data folder, so the app cannot start its own.")),
    onSome: (owner) =>
      m(
        msg`Another rocc server is using this data folder (PID ${{ pid: String(owner.pid) }}, port ${{ port: String(owner.port) }}), so the app cannot start its own.`,
      ),
  });

/** Shown when another server takes the home while the app is already running. */
export const stateDirOwnedMessage = (owner: Option.Option<HomeOwner>): string =>
  `${runningServerDetail(owner)} ${m(msg("Quit it, or reopen the app and choose Use the running server."))}`;
