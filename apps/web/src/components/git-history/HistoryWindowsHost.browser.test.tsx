import { EnvironmentId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";

import { AppAtomRegistryProvider, appAtomRegistry } from "~/rpc/atomRegistry";
import { captureClientSpans } from "../../../test/clientSpans";
import { act, render } from "../../../test/render";
import { HistoryWindowsHost } from "./HistoryWindowsHost";
import { historyWindowsAtom } from "./windows";

vi.mock("./HistoryWorkspace", () => ({
  HistoryWorkspace: () => {
    throw new Error("Workspace render failed");
  },
}));

it("traces the error that replaced a Git window", async () => {
  using _consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
  using captured = captureClientSpans();
  const container = document.createElement("div");
  document.body.append(container);
  using _container = { [Symbol.dispose]: () => container.remove() };
  await using _screen = await render(
    <AppAtomRegistryProvider>
      <HistoryWindowsHost />
    </AppAtomRegistryProvider>,
  );

  await act(() =>
    appAtomRegistry.set(historyWindowsAtom, [
      {
        key: "git",
        frameName: "git",
        review: null,
        target: { environmentId: EnvironmentId.make("env"), cwd: "/repo", name: "repo" },
        window,
        container,
      },
    ]),
  );

  await vi.waitFor(() =>
    expect(container.textContent).toContain("Git window could not be displayed"),
  );
  expect(captured.spans).toHaveLength(1);
  expect(captured.spans[0]).toMatchObject({
    name: "web.gitWindow.render",
    status: {
      _tag: "Ended",
      exit: {
        _tag: "Failure",
        cause: {
          reasons: [{ defect: expect.objectContaining({ message: "Workspace render failed" }) }],
        },
      },
    },
  });
  expect(captured.spans[0]?.attributes.get("react.component_stack")).toContain("HistoryWorkspace");
  await act(() => appAtomRegistry.set(historyWindowsAtom, []));
});
