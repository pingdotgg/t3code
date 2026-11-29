import { EnvironmentId, HomeId, ThreadId } from "@t3tools/contracts";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { expect, it, vi } from "vite-plus/test";

import { render } from "../../test/render";
import { useThreadGroupActions } from "./useThreadGroupActions";

const hub = EnvironmentId.make("hub");
const studio = EnvironmentId.make("studio");
const threadRef = scopeThreadRef(studio, ThreadId.make("chat-1"));

const state = vi.hoisted(() => ({
  watch: vi.fn(),
  unwatch: vi.fn(),
}));

vi.mock(import("../state/home"), () => ({
  homeEnvironment: { watch: "watch", unwatch: "unwatch" } as never,
  homeEnvironmentIdAtom: "environment-id" as never,
  homesAtom: "homes" as never,
}));
vi.mock(import("../rpc/atomRegistry"), () => ({
  appAtomRegistry: {
    get: (atom: string) => (atom === "environment-id" ? "hub" : []),
  } as never,
}));
vi.mock(import("../state/use-atom-command"), () => ({
  useAtomCommand: ((command: "watch" | "unwatch") => state[command]) as never,
}));

function Probe() {
  const { runGroupAction } = useThreadGroupActions();
  return (
    <>
      <button onClick={() => void runGroupAction("add-to-group:automations", threadRef)}>
        add
      </button>
      <button onClick={() => void runGroupAction("remove-from-group:automations", threadRef)}>
        remove
      </button>
    </>
  );
}

it("watches and unwatches the thread on the Home environment for the chosen group", async () => {
  state.watch.mockReset().mockResolvedValue({ _tag: "Success", value: undefined });
  state.unwatch.mockReset().mockResolvedValue({ _tag: "Success", value: undefined });
  await using screen = await render(<Probe />);
  const input = { homeId: HomeId.make("automations"), environmentId: studio, threadId: "chat-1" };

  await screen.getByRole("button", { name: "add" }).click();
  expect(state.watch).toHaveBeenCalledWith({ environmentId: hub, input });
  expect(state.unwatch).not.toHaveBeenCalled();

  await screen.getByRole("button", { name: "remove" }).click();
  expect(state.unwatch).toHaveBeenCalledWith({ environmentId: hub, input });
});
