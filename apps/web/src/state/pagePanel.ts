import { useAtomValue } from "@effect/atom-react";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useLocation } from "@tanstack/react-router";
import * as Atom from "effect/reactivity/Atom";

import { ISSUES_PANEL_REF, PULL_REQUESTS_PANEL_REF } from "../rightPanelStore";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentSummaries } from "./presentation";

const NO_PANEL_ATOM = Atom.make<ScopedThreadRef | null>(null);
const pullRequestsPanelAtom = Atom.make((get) =>
  get(environmentSummaries.pullRequestsSupportedAtom) ? PULL_REQUESTS_PANEL_REF : null,
);
const issuesPanelAtom = Atom.make((get) =>
  get(environmentSummaries.issuesSupportedAtom) ? ISSUES_PANEL_REF : null,
);

function pagePanelAtom(pathname: string): Atom.Atom<ScopedThreadRef | null> {
  if (pathname === "/pull-requests") return pullRequestsPanelAtom;
  if (pathname === "/issues") return issuesPanelAtom;
  return NO_PANEL_ATOM;
}

/**
 * The panel of a page that has its own instead of a thread's. Null while no environment supports
 * the page: it hides the panel then, but the store keeps it open for when one returns.
 */
export function usePagePanelRef(): ScopedThreadRef | null {
  return useAtomValue(useLocation({ select: (location) => pagePanelAtom(location.pathname) }));
}

/** `usePagePanelRef` at event time, for handlers that should not re-render on every change. */
export function readPagePanelRef(pathname: string): ScopedThreadRef | null {
  return appAtomRegistry.get(pagePanelAtom(pathname));
}
