import type { KinAppGate } from "./kinAppGate.ts";
import type { KinLink } from "./kinHost.ts";

/** The words of the phone's update screen and of Settings › Kin's computer › Phone apps. */
export const KIN_APP_COPY = {
  update: {
    title: "Update Avalon Flow",
    detail:
      "This Avalon Flow app is older than your company's Avalon Flow. Install the newest version to keep going.",
    openFailed:
      "Couldn't open the link. Ask the person who runs your company's Avalon Flow for it.",
    alreadyUpdated: "Already updated? Close Avalon Flow and open it again.",
    noLink: "Ask the person who runs your company's Avalon Flow for the update link.",
  },
  updating: {
    title: "Updating Avalon Flow",
    detail: "Getting the newest Avalon Flow. It opens again by itself.",
  },
  hostOlder:
    "This company's Avalon Flow is older than this app. Ask its owner to update Avalon Flow's computer.",
  phoneApps: {
    title: "Phone apps",
    unreadable: "Couldn't load the phone apps.",
    minimum: (level: number) => `Oldest app Avalon Flow accepts: level ${level}`,
    anyVersion: "Any app version is accepted",
    iosLink: (set: boolean) => `iPhone update link: ${set ? "set" : "not set"}`,
    androidLink: (set: boolean) => `Android update link: ${set ? "set" : "not set"}`,
    unknownPerson: "Unknown person",
    os: (os: string | null) => (os === "iOS" ? "iPhone" : os === "Android" ? "Android" : null),
    build: (version: string, level: number | null) =>
      `${version}, ${level === null ? "level unknown" : `level ${level}`}`,
    below: "Can't open Avalon Flow",
    none: "No phone has opened Avalon Flow in the last 30 days.",
    footer:
      "The minimum and the links are set on Avalon Flow's computer. Avalon Flow restarts to apply them.",
  },
} as const;

const STORE_LABELS: Readonly<Record<string, string>> = {
  "testflight.apple.com": "Open TestFlight",
  "apps.apple.com": "Open the App Store",
  "play.google.com": "Open Google Play",
};

/** The update button's words, named for where the host's link leads. */
export function updateButtonLabel(link: string): string {
  const host = URL.canParse(link) ? new URL(link).hostname : "";
  return STORE_LABELS[host] ?? "Get the update";
}

/** The host only sets `https` links; anything else in an answer gets no button. */
function httpsLink(link: string | null): KinAppScreen | null {
  if (link === null || !URL.canParse(link)) return null;
  const url = new URL(link);
  return url.protocol === "https:"
    ? { _tag: "store", link: url.href, label: updateButtonLabel(url.href) }
    : null;
}

/** Where this launch's over-the-air step is: not in this build, under way, or over. */
export type KinOverTheAir = "unavailable" | "running" | "finished";

/** What the phone draws where the Kin home mounts. */
export type KinAppScreen =
  | { readonly _tag: "home"; readonly hostOlder: boolean }
  | { readonly _tag: "updating" }
  | { readonly _tag: "store"; readonly link: string; readonly label: string }
  | { readonly _tag: "noLink" };

export function kinAppScreen(input: {
  /** Until the host says this app is too old, the home draws: a cold start never waits on the gate. */
  readonly link: KinLink;
  readonly gate: KinAppGate;
  readonly overTheAir: KinOverTheAir;
}): KinAppScreen {
  const { link, gate, overTheAir } = input;
  if (link !== "connected") return { _tag: "home", hostOlder: false };
  switch (gate._tag) {
    case "ok":
      return { _tag: "home", hostOlder: false };
    case "hostOlder":
      return { _tag: "home", hostOlder: true };
    case "checking":
      return { _tag: "home", hostOlder: false };
    case "updateNeeded":
      if (overTheAir === "running") return { _tag: "updating" };
      return httpsLink(gate.link) ?? { _tag: "noLink" };
  }
}
