import { selectOperatorBlockers } from "@t3tools/client-runtime/state/operator-blockers";
import type { EnvironmentId, ProviderInstanceId } from "@t3tools/contracts";
import { useEffect, useRef, useState } from "react";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { SidebarNeedsYouPanel } from "./SidebarNeedsYouPanel";
import { SidebarNeedsYouSystemGroup } from "./SidebarNeedsYouSystemGroup";
import { needsYouFocusTargetProps, useNeedsYouFocusFallback } from "./useNeedsYouFocusFallback";

const environmentId = "environment-mac" as EnvironmentId;

const state = vi.hoisted(() => ({ lift: () => {} }));

vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: () => async () => {
    state.lift();
    return { _tag: "Success", value: {} };
  },
}));

vi.mock("../../state/server", async (importOriginal) => {
  const { Atom } = await import("effect/reactivity");
  const actual = await importOriginal<typeof import("../../state/server")>();
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      retryUsageLimit: {
        ...actual.serverEnvironment.retryUsageLimit,
        permissionAtom: () => Atom.make(true),
      },
    },
  };
});

/** The sidebar around the box: the box leaves with its last blocker, the sidebar stays. */
function SidebarWithBox(props: { readonly accounts?: ReadonlyArray<string> }) {
  const accounts = props.accounts ?? ["codex"];
  const [held, setHeld] = useState(true);
  useEffect(() => {
    state.lift = () => setHeld(false);
  }, []);
  const selection = selectOperatorBlockers({
    threads: [],
    manualSteps: null,
    memoryStarvations: [],
    usageHolds: held
      ? accounts.map((account) => ({
          environmentId,
          machine: "Mac",
          instanceId: account as ProviderInstanceId,
          accountName: account,
          hold: { instanceId: account as ProviderInstanceId },
        }))
      : [],
    canRetryHold: () => true,
  });
  const shown = selection.blockers.length > 0;
  const fallbackRef = useRef<HTMLDivElement>(null);
  const focusProps = useNeedsYouFocusFallback(shown, fallbackRef);
  return (
    <div>
      <div ref={fallbackRef} {...needsYouFocusTargetProps()} />
      {shown ? (
        <SidebarNeedsYouPanel
          rows={[]}
          laterRows={[]}
          system={<SidebarNeedsYouSystemGroup selection={selection} onSignIn={() => {}} />}
          systemCount={selection.blockers.length}
          finishedRows={[]}
          onSettleAllFinished={() => {}}
          whileAway={null}
          onCaughtUp={() => {}}
          focusProps={focusProps}
        />
      ) : null}
    </div>
  );
}

it("resolving the only Needs you item hands focus to the sidebar, not the page body", async () => {
  await using screen = await render(<SidebarWithBox />, { router: "/" });
  const retry = screen.getByRole("button", { name: "Try again: codex (Mac)" });
  (retry.element() as HTMLElement).focus();
  await userEvent.keyboard("{Enter}");
  await expect.element(screen.getByRole("group", { name: "System items" })).not.toBeInTheDocument();
  await expect.element(screen.getByRole("group", { name: "Threads" })).toHaveFocus();
});

it("moving focus between two controls of the box, then resolving the last item, still lands on the sidebar", async () => {
  await using screen = await render(<SidebarWithBox accounts={["claude", "codex"]} />, {
    router: "/",
  });
  (
    screen.getByRole("button", { name: "Try again: claude (Mac)" }).element() as HTMLElement
  ).focus();
  // One task, as when the group moves focus itself: the first control's blur and the second
  // control's focus are both handled before any queued work runs.
  const second = screen.getByRole("button", { name: "Try again: codex (Mac)" });
  (second.element() as HTMLElement).focus();
  await expect.element(second).toHaveFocus();
  await userEvent.keyboard("{Enter}");
  await expect.element(screen.getByRole("group", { name: "System items" })).not.toBeInTheDocument();
  await expect.element(screen.getByRole("group", { name: "Threads" })).toHaveFocus();
});
