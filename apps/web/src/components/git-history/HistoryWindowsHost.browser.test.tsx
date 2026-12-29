import { EnvironmentId } from "@t3tools/contracts";
import * as Tracer from "effect/Tracer";
import { expect, it, vi } from "vite-plus/test";

import * as ClientTracer from "~/observability/clientTracer";
import { AppAtomRegistryProvider, appAtomRegistry } from "~/rpc/atomRegistry";
import { act, render } from "../../../test/render";
import { HistoryWindowsHost } from "./HistoryWindowsHost";
import { historyWindowsAtom } from "./windows";

vi.mock("./HistoryWorkspace", () => ({
  HistoryWorkspace: () => {
    throw new Error("Workspace render failed");
  },
}));

it("traces the error that replaced a Git window", async () => {
  const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
  const spans: Tracer.Span[] = [];
  const container = document.createElement("div");
  document.body.append(container);
  using _cleanup = {
    [Symbol.dispose]: () => {
      ClientTracer.setDelegate(null);
      container.remove();
      consoleError.mockRestore();
    },
  };
  ClientTracer.setDelegate(
    Tracer.make({
      span: (options) => {
        const span = new Tracer.NativeSpan(options);
        spans.push(span);
        return span;
      },
    }),
  );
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
  expect(spans).toHaveLength(1);
  expect(spans[0]).toMatchObject({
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
  expect(spans[0]?.attributes.get("react.component_stack")).toContain("HistoryWorkspace");
  await act(() => appAtomRegistry.set(historyWindowsAtom, []));
});
