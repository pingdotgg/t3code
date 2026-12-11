import * as Option from "effect/Option";
import { describe, expect, it } from "vite-plus/test";

import {
  decideWhatsNewLaunch,
  decideWhatsNewOpen,
  parseWhatsNewManifest,
  WHATS_NEW_BUDGETS,
  withoutShownWhatsNewEntries,
  type WhatsNewHighlight,
  type WhatsNewManifest,
  type WhatsNewSurface,
} from "./whatsNew.ts";

const MANIFEST_URL = "https://t3.codes/whats-new.json";

function entry(version: string, surfaces?: ReadonlyArray<WhatsNewSurface>) {
  const highlight: WhatsNewHighlight = {
    title: `In ${version}`,
    body: "Something new",
    ...(surfaces ? { surfaces } : {}),
  };
  return { version, date: "2026-12-01", headline: version, note: "Notes", highlights: [highlight] };
}

function manifest(...entries: ReadonlyArray<ReturnType<typeof entry>>): WhatsNewManifest {
  const text = JSON.stringify({ schemaVersion: 1, releasesUrl: "/releases", entries });
  return Option.getOrThrow(parseWhatsNewManifest(text, MANIFEST_URL));
}

const versions = (decision: ReturnType<typeof decideWhatsNewLaunch>) =>
  decision.kind === "show" ? decision.selection.entries.map((shown) => shown.version) : [];

describe("parseWhatsNewManifest", () => {
  it("yields nothing for malformed or oversized manifests", () => {
    expect(Option.isNone(parseWhatsNewManifest("{not json", MANIFEST_URL))).toBe(true);
    expect(
      Option.isNone(
        parseWhatsNewManifest(
          JSON.stringify({ schemaVersion: 1, releasesUrl: "/r", entries: [entry("nope")] }),
          MANIFEST_URL,
        ),
      ),
    ).toBe(true);
    const padded = JSON.stringify({
      schemaVersion: 1,
      releasesUrl: "/r",
      entries: [{ ...entry("1.0.0"), note: "x".repeat(WHATS_NEW_BUDGETS.manifestBytes) }],
    });
    expect(Option.isNone(parseWhatsNewManifest(padded, MANIFEST_URL))).toBe(true);
  });

  it("resolves relative links against the manifest", () => {
    expect(manifest(entry("1.0.0")).releasesUrl).toBe("https://t3.codes/releases");
  });
});

describe("decideWhatsNewLaunch", () => {
  const base = { current: "1.2.0", surface: "web" as const };

  it("keeps a fresh install quiet so it only records the version", () => {
    expect(
      decideWhatsNewLaunch({
        ...base,
        lastSeen: null,
        existingInstall: false,
        manifest: manifest(entry("1.2.0")),
      }),
    ).toEqual({ kind: "record-silently" });
  });

  it("shows an upgrading install the current entry once", () => {
    const current = manifest(entry("1.1.0"), entry("1.2.0"));
    expect(
      versions(
        decideWhatsNewLaunch({ ...base, lastSeen: null, existingInstall: true, manifest: current }),
      ),
    ).toEqual(["1.2.0"]);
    expect(
      decideWhatsNewLaunch({
        ...base,
        lastSeen: "1.2.0",
        existingInstall: true,
        manifest: current,
      }),
    ).toEqual({ kind: "nothing" });
  });

  it("combines skipped versions newest first, capped at three after the surface filter", () => {
    const decision = decideWhatsNewLaunch({
      ...base,
      lastSeen: "1.0.0",
      existingInstall: true,
      manifest: manifest(
        entry("1.0.0"),
        entry("1.0.1"),
        entry("1.0.2"),
        entry("1.1.0"),
        entry("1.1.1", ["mobile"]),
        entry("1.2.0"),
        entry("1.3.0"),
      ),
    });
    expect(versions(decision)).toEqual(["1.2.0", "1.1.0", "1.0.2"]);
    expect(decision.kind === "show" && decision.selection.truncated).toBe(true);
  });
});

describe("decideWhatsNewOpen", () => {
  const free = {
    enabled: true,
    lastSeen: "1.1.0",
    current: "1.2.0",
    appFocused: true,
    popupOpen: false,
    thread: "idle" as const,
  };

  it("waits while a turn runs or a popup is open, and opens once they clear", () => {
    expect(decideWhatsNewOpen({ ...free, thread: "busy" })).toBe("wait");
    expect(decideWhatsNewOpen({ ...free, thread: "loading" })).toBe("wait");
    expect(decideWhatsNewOpen({ ...free, popupOpen: true })).toBe("wait");
    expect(decideWhatsNewOpen({ ...free, appFocused: false })).toBe("wait");
    expect(decideWhatsNewOpen(free)).toBe("open");
    expect(decideWhatsNewOpen({ ...free, thread: "none" })).toBe("open");
  });

  it("drops when the preference is off or the version was seen elsewhere", () => {
    expect(decideWhatsNewOpen({ ...free, enabled: false })).toBe("drop");
    expect(decideWhatsNewOpen({ ...free, lastSeen: "1.2.0", thread: "busy" })).toBe("drop");
  });
});

describe("withoutShownWhatsNewEntries", () => {
  it("removes entries viewed by hand from a pending request", () => {
    const [newest, older] = manifest(entry("1.2.0"), entry("1.1.0")).entries;
    if (!newest || !older) throw new Error("expected two entries");
    const pending = { entries: [newest, older], truncated: true };
    expect(withoutShownWhatsNewEntries(pending, [newest])).toEqual({
      entries: [older],
      truncated: true,
    });
    expect(withoutShownWhatsNewEntries({ entries: [newest], truncated: false }, [newest])).toBe(
      null,
    );
  });
});
