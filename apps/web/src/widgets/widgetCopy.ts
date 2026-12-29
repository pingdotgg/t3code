import { msg } from "gt-react";

/**
 * Every place the user reads what this feature is called. To rename it (say, to Apps), edit the
 * text here. Code, storage keys and the `t3/` messages apps send do not carry the name.
 */
export const WIDGET_COPY = {
  toolbar: msg("Minis"),
  pin: msg("Pin as mini"),
  unpin: msg("Unpin mini"),
  send: msg("Send"),
  agentThread: (name: string) => msg`${{ name }} agent`,
  openToSee: msg("Nothing new. Open the mini to see more."),
  background: msg("Keep running when closed"),
  /** Agents are told to look for this line, so it stays English. */
  sentFrom: (title: string, id?: string) =>
    `(Sent from the ${title}${id === undefined ? "" : ` [${id}]`} mini)`,
  notPinned: (title: string) => msg`${{ title }} is no longer pinned to this thread`,
  closedRefusal: msg("Open the mini to do this."),
};
