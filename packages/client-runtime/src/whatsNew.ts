import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { compareSemverVersions, parseSemver } from "@t3tools/shared/semver";
import {
  parseWhatsNewManifest,
  type WhatsNewEntry,
  type WhatsNewManifest,
  type WhatsNewSurface,
} from "@t3tools/shared/whatsNew";
import * as Option from "effect/Option";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { threadRuntimeIsActive, type EnvironmentThreadShell } from "./state/models.ts";

export interface WhatsNewRequest {
  readonly entries: ReadonlyArray<WhatsNewEntry>;
  readonly truncated: boolean;
  readonly releasesUrl: string;
}

interface Launch {
  readonly existingInstall: boolean;
  readonly enabled: boolean;
  readonly lastSeenAppVersion: string | null;
  readonly lastSeenEntry?: string | null;
}

interface Client {
  readonly url: string | null;
  readonly surface: WhatsNewSurface;
  readonly registry: AtomRegistry.AtomRegistry;
  readonly version: () => string;
  readonly present: (request: WhatsNewRequest, onPresented: () => void) => void;
  readonly record: (entry: string | null) => void;
  readonly fetch?: typeof fetch;
  readonly cache?: { read(): string | null; write(text: string): void };
}

const MAX_ENTRIES = 3;

export function createWhatsNew(client: Client) {
  const { url, surface, registry, cache } = client;
  const mobile = surface === "mobile";
  const pendingAtom = Atom.make<WhatsNewRequest | null>(null).pipe(Atom.keepAlive);
  const shown = new Set<string>();
  let checked = false;
  let newest: string | null = null;
  let cached: WhatsNewManifest | undefined;
  let loading: Promise<WhatsNewManifest | undefined> | undefined;
  let opening: Promise<boolean> | undefined;

  async function fetchManifest(url: string) {
    try {
      const response = await (client.fetch ?? fetch)(url, { credentials: "omit" });
      if (!response.ok) return undefined;
      const text = await response.text();
      const manifest = Option.getOrUndefined(parseWhatsNewManifest(text, url));
      if (manifest) {
        cache?.write(text);
        cached = manifest;
      }
      return manifest;
    } catch {
      return undefined;
    }
  }

  async function load(manual: boolean) {
    if (!url) return;
    loading ??= fetchManifest(url).finally(() => {
      loading = undefined;
    });
    let manifest = await loading;
    if (!manifest && mobile) manifest = cached;
    if (!manifest && manual) {
      const text = cache?.read();
      if (text) manifest = Option.getOrUndefined(parseWhatsNewManifest(text, url));
    }
    if (!manifest) return;
    const entries = manifest.entries
      .filter((entry) => mobile || compareSemverVersions(entry.version, client.version()) <= 0)
      .map((entry) => ({
        ...entry,
        highlights: entry.highlights.filter(
          (item) => !item.surfaces || item.surfaces.includes(surface),
        ),
      }))
      .sort((a, b) => compareSemverVersions(b.version, a.version));
    return { entries, releasesUrl: manifest.releasesUrl };
  }

  function finishQueue() {
    registry.set(pendingAtom, null);
    client.record(newest);
  }

  // Settings can finish before startup loads preferences, policy or the manifest.
  function queue(request: WhatsNewRequest) {
    const entries = request.entries.filter((entry) => !shown.has(entry.version));
    if (entries.length === 0) return finishQueue();
    registry.set(pendingAtom, {
      ...request,
      entries: entries.slice(0, MAX_ENTRIES),
      truncated: request.truncated || entries.length > MAX_ENTRIES,
    });
  }

  function recordManualView() {
    const version = Array.from(shown).at(-1);
    if (version && (mobile || version === client.version())) client.record(version);
  }

  async function check(stored: Launch, signal: AbortSignal) {
    const current = client.version();
    const last = stored.lastSeenAppVersion;
    if (!url || signal.aborted) return;
    const fresh = last === null && !stored.existingInstall;
    if (fresh && !mobile) return client.record(null);
    if (last === current || (!stored.enabled && !fresh)) {
      checked = true;
      return recordManualView();
    }
    const manifest = await load(false);
    // If both actions shared the fetch, let Settings present before notifying the queue.
    if (opening) await opening;
    if (signal.aborted) return;
    checked = true;
    newest = manifest?.entries[0]?.version ?? null;
    if (fresh) return client.record(newest);
    if (!manifest) return recordManualView();
    // Mobile versions run independently of the manifest. Without a baseline, show just
    // the latest mobile entry or the entry matching the running web/desktop version.
    const baseline = mobile ? stored.lastSeenEntry : last;
    const eligible = manifest.entries.filter((entry) => entry.highlights.length > 0);
    const entries =
      baseline && parseSemver(baseline)
        ? eligible.filter((entry) => compareSemverVersions(entry.version, baseline) > 0)
        : mobile
          ? eligible.slice(0, 1)
          : eligible.filter((entry) => compareSemverVersions(entry.version, current) === 0);
    // Leave the update unacknowledged if its notes have not been published yet.
    if (entries.length === 0) return recordManualView();
    queue({ entries, truncated: false, releasesUrl: manifest.releasesUrl });
  }

  async function openLatest() {
    const manifest = await load(true);
    const entry = manifest?.entries[0];
    if (!manifest || !entry) return false;
    client.present(
      { entries: [entry], truncated: false, releasesUrl: manifest.releasesUrl },
      () => {
        shown.add(entry.version);
        const pending = registry.get(pendingAtom);
        if (!pending) {
          if (checked) recordManualView();
          return;
        }
        // Settings can fetch several newer releases while a turn blocks the dialog.
        const previous = newest;
        const added = manifest.entries.filter(
          (item) =>
            item.highlights.length > 0 &&
            previous &&
            compareSemverVersions(item.version, previous) > 0,
        );
        if (!previous || compareSemverVersions(entry.version, previous) > 0) newest = entry.version;
        queue({ ...pending, entries: [...added, ...pending.entries] });
      },
    );
    return true;
  }

  function discardSeen(lastSeen: string | null) {
    const pending = registry.get(pendingAtom);
    if (!pending || !lastSeen || !parseSemver(lastSeen)) return false;
    const entries = pending.entries.filter(
      (item) => compareSemverVersions(item.version, lastSeen) > 0,
    );
    if (entries.length === pending.entries.length) return false;
    if (newest && compareSemverVersions(lastSeen, newest) >= 0) registry.set(pendingAtom, null);
    else queue({ ...pending, entries });
    return true;
  }

  function presentPending(enabled: boolean, blocked: boolean) {
    const pending = registry.get(pendingAtom);
    if (!pending || (enabled && blocked)) return;
    if (!enabled) return registry.set(pendingAtom, null);
    client.present(pending, () => {
      if (registry.get(pendingAtom) !== pending) return;
      finishQueue();
    });
  }

  return {
    check,
    discardSeen,
    pendingAtom,
    presentPending,
    openLatest: () =>
      (opening ??= openLatest().finally(() => {
        opening = undefined;
      })),
  };
}

export function createMobileWhatsNew(
  client: Omit<Client, "surface" | "cache" | "present"> & {
    readonly present: (request: WhatsNewRequest) => void;
    readonly loadPreferences: () => Launch | Promise<Launch>;
    readonly enabled: () => boolean;
    readonly screen: () => { blocked: boolean; thread: ScopedThreadRef | null };
    readonly threadShellAtom: (ref: ScopedThreadRef) => Atom.Atom<EnvironmentThreadShell | null>;
    readonly subscribe: (onChange: () => void) => ReadonlyArray<() => void>;
  },
) {
  const { registry } = client;
  const notes = createWhatsNew({
    ...client,
    surface: "mobile",
    present(request, onPresented) {
      client.present(request);
      onPresented();
    },
  });
  let watched: Atom.Atom<EnvironmentThreadShell | null> | undefined;
  let stop: (() => void) | undefined;

  function presentPending() {
    const screen = registry.get(notes.pendingAtom) && client.screen();
    const atom = screen?.thread ? client.threadShellAtom(screen.thread) : undefined;
    if (atom !== watched) {
      stop?.();
      watched = atom;
      stop = atom && registry.subscribe(atom, presentPending);
    }
    if (!screen) return;
    const shell = atom && registry.get(atom);
    notes.presentPending(
      client.enabled(),
      screen.blocked || shell === null || threadRuntimeIsActive(shell?.runtime),
    );
  }

  function install() {
    if (!client.url) return () => {};
    const controller = new AbortController();
    const stops = [
      registry.subscribe(notes.pendingAtom, presentPending),
      ...client.subscribe(presentPending),
    ];
    void Promise.resolve(client.loadPreferences())
      .then((stored) => notes.check(stored, controller.signal))
      .catch(() => {});
    return () => {
      controller.abort();
      for (const unsubscribe of stops) unsubscribe();
      stop?.();
      watched = undefined;
    };
  }

  return { install, presentPending, openLatest: notes.openLatest };
}
