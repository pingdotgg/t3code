import { kinAccessEndedCopy } from "@t3tools/client-runtime/kin/kinJoin";
import { KIN_DEAD_END } from "@t3tools/client-runtime/kin/kinScreenState";

import { m } from "~/i18n/messages";

const KEY = "t3code:kin:teammate";

/**
 * Remembers whether this browser was signed in as a Kin teammate, so once that session ends
 * (removed, or signed out by the owner) it says so instead of asking for a pairing token.
 */
export function rememberKinTeammate(teammate: boolean | "left") {
  try {
    if (teammate !== false) window.localStorage.setItem(KEY, teammate === "left" ? "left" : "1");
    else window.localStorage.removeItem(KEY);
  } catch {
    // Storage off: the pairing page is the fallback.
  }
}

function mark() {
  try {
    return window.localStorage.getItem(KEY);
  } catch {
    return null;
  }
}

export function wasKinTeammate() {
  const was = mark();
  return was === "1" || was === "left";
}

/** Why this browser has no session: they left the team here, or their access ended. */
export const kinAccessEnded = () => kinAccessEndedCopy("browser", mark() === "left");

/** A chat or the chat list that can't open; a teammate whose session ended reads that instead. */
export function kinDeadEndCopy(tag: keyof typeof KIN_DEAD_END) {
  return (tag === "noIdentity" || tag === "unauthorized") && wasKinTeammate()
    ? kinAccessEnded()
    : { title: m(KIN_DEAD_END[tag].title), detail: m(KIN_DEAD_END[tag].detail) };
}
