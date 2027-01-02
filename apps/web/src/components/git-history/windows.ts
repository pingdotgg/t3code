import type {
  EnvironmentId,
  GitHistoryDetail,
  GitHistoryFile,
  ScopedThreadRef,
} from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { msg } from "gt-react";
import { m } from "~/i18n/messages";
import { registerChildWindow } from "~/lib/ownerWindow";
import {
  ensureChildPierreCustomElement,
  observeChildDocumentAppearance,
} from "~/popout/childDocumentAppearance";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { toastManager } from "../ui/toast";

export type GitToolTab = "local-changes" | "log" | "console";

export interface HistoryTarget {
  readonly environmentId: EnvironmentId;
  readonly cwd: string;
  readonly name: string;
}

export const activeGitTargetsAtom = Atom.make<readonly HistoryTarget[] | null>(null).pipe(
  Atom.keepAlive,
);
export const activeGitComposerTargetAtom = Atom.make<ScopedThreadRef | null>(null).pipe(
  Atom.keepAlive,
);

export interface DiffCompareTarget {
  readonly files: readonly GitHistoryFile[];
  readonly path: string;
  readonly revision?: string | undefined;
  readonly parent?: string | null | undefined;
  readonly workingTree?: boolean | undefined;
  readonly stashRef?: string | undefined;
  readonly titleLabel: string;
  readonly truncated?: boolean | undefined;
}

export type ReviewSelection =
  | { readonly detail: GitHistoryDetail; readonly path: string; readonly compare?: undefined }
  | { readonly compare: DiffCompareTarget; readonly path: string; readonly detail?: undefined };

interface HistoryWindow {
  readonly review: ReviewSelection | null;
  readonly key: string;
  readonly frameName: string;
  readonly target: HistoryTarget;
  readonly window: Window;
  readonly container: HTMLElement | null;
}

export const historyWindowsAtom = Atom.make<readonly HistoryWindow[]>([]).pipe(Atom.keepAlive);

const rememberedTabsByRepo = new Map<string, GitToolTab>();

function repoKey(target: Pick<HistoryTarget, "environmentId" | "cwd">): string {
  return JSON.stringify([target.environmentId, target.cwd]);
}

export function getRememberedGitTab(
  target: Pick<HistoryTarget, "environmentId" | "cwd">,
): GitToolTab {
  return rememberedTabsByRepo.get(repoKey(target)) ?? "log";
}

export function setRememberedGitTab(
  target: Pick<HistoryTarget, "environmentId" | "cwd">,
  tab: GitToolTab,
): void {
  rememberedTabsByRepo.set(repoKey(target), tab);
}

function compactHashHex(input: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i);
    h1 = Math.imul(h1 ^ code, 0x01000193);
    h2 = Math.imul(h2 ^ (code + i), 0x85ebca6b);
  }
  return `${(h1 >>> 0).toString(16).padStart(8, "0")}${(h2 >>> 0).toString(16).padStart(8, "0")}`;
}

function gitWindowFrameName(key: string, isDiffReview: boolean): string {
  const prefix = isDiffReview ? "git-history-diff-" : "git-history-";
  return `${prefix}${compactHashHex(key)}`;
}

function attachWindow(entry: HistoryWindow) {
  const container = entry.window.document.getElementById("git-history-root");
  if (!container) {
    toastManager.add({
      type: "error",
      title: m(msg("Git window could not load. Update the desktop app and try again.")),
    });
    entry.window.close();
    appAtomRegistry.update(historyWindowsAtom, (windows) =>
      windows.filter((item) => item.window !== entry.window),
    );
    return;
  }
  entry.window.document.title = `${entry.target.name} · ${entry.review ? "Diff" : "Git"}`;
  ensureChildPierreCustomElement(entry.window);
  const stopAppearance = observeChildDocumentAppearance(
    entry.window.document,
    "data-history-style",
  );
  const unregisterChildWindow = registerChildWindow(entry.window);
  entry.window.addEventListener(
    "pagehide",
    () => {
      stopAppearance();
      unregisterChildWindow();
      entry.window.close();
      appAtomRegistry.update(historyWindowsAtom, (windows) =>
        windows.filter((item) => item.window !== entry.window),
      );
    },
    { once: true },
  );
  appAtomRegistry.update(historyWindowsAtom, (windows) =>
    windows.map((item) => (item.window === entry.window ? { ...item, container } : item)),
  );
}

export function openGitHistoryWindow(
  target: HistoryTarget,
  review: ReviewSelection | null = null,
): boolean {
  const isDiffReview = review !== null;
  const key = JSON.stringify([target.environmentId, target.cwd, isDiffReview ? "diff" : "history"]);
  const frameName = gitWindowFrameName(key, isDiffReview);
  const existing = appAtomRegistry
    .get(historyWindowsAtom)
    .find((entry) => entry.key === key && !entry.window.closed);
  if (existing) {
    if (review) {
      appAtomRegistry.update(historyWindowsAtom, (windows) =>
        windows.map((item) => (item === existing ? { ...item, review } : item)),
      );
    }
    void window.desktopBridge?.revealChildWindow?.({ frameName: existing.frameName });
    existing.window.focus();
    return true;
  }
  const features = isDiffReview ? "popup,width=1200,height=800" : "popup,width=1280,height=820";
  const child = window.open(
    new URL("/git-history.html", window.location.href),
    frameName,
    features,
  );
  if (!child) return false;
  const entry: HistoryWindow = { key, frameName, target, review, window: child, container: null };
  appAtomRegistry.update(historyWindowsAtom, (windows) => [
    ...windows.filter((item) => !item.window.closed),
    entry,
  ]);
  if (
    child.document.readyState === "complete" &&
    child.document.getElementById("git-history-root") !== null
  ) {
    attachWindow(entry);
  } else {
    child.addEventListener("load", () => attachWindow(entry), { once: true });
  }
  return true;
}
