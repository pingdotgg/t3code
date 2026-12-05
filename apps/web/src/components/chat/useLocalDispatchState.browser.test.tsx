import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { useLocalDispatchState } from "./useLocalDispatchState";

const threadId = ThreadId.make("thread:shared");
const local = EnvironmentId.make("environment:local");
const remote = EnvironmentId.make("environment:remote");

function Harness(props: { readonly environmentId: EnvironmentId }) {
  const dispatch = useLocalDispatchState({
    environmentId: props.environmentId,
    threadKey: scopedThreadKey(scopeThreadRef(props.environmentId, threadId)),
    activeThread: undefined,
    activeLatestRun: null,
    latestUserMessageId: null,
    phase: "ready",
    activePendingApproval: null,
    activePendingUserInput: null,
    threadError: null,
  });
  return (
    <button type="button" onClick={() => dispatch.beginLocalDispatch()}>
      {dispatch.isSendBusy ? "Sending" : "Idle"}
    </button>
  );
}

it.each([
  { to: local, busy: "Sending" },
  { to: remote, busy: "Idle" },
])("keeps a send only on its own environment's thread ($to)", async ({ to, busy }) => {
  await using screen = await render(<Harness environmentId={local} />);
  await page.getByRole("button", { name: "Idle" }).click();
  await expect.element(page.getByRole("button", { name: "Sending" })).toBeVisible();
  await screen.rerender(<Harness environmentId={to} />);
  await expect.element(page.getByRole("button", { name: busy })).toBeVisible();
});
