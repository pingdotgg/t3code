import { type AnychatStatus, EnvironmentId } from "@t3tools/contracts";
import { createRef, type Ref, useImperativeHandle } from "react";
import { describe, expect, it, vi } from "vite-plus/test";

import { act, render } from "../../../test/render";
import { AppAtomRegistryProvider } from "../../rpc/atomRegistry";
import { isClassicDraft, useClassicThreadToggle } from "./classicDraft";

const mockState = vi.hoisted(() => ({
  status: null as AnychatStatus | null,
}));

vi.mock(import("./anychatConnection"), async (original) => ({
  ...(await original()),
  useAnychatStatus: () => mockState.status,
}));

const environmentId = EnvironmentId.make("environment-1");
type Toggle = ReturnType<typeof useClassicThreadToggle>;

function Picker({ draftId, ref }: { draftId: string; ref: Ref<Toggle> }) {
  const toggle = useClassicThreadToggle(draftId, environmentId);
  useImperativeHandle(ref, () => toggle);
  return (
    <div>
      <ul>
        {toggle.items.map((item) => (
          <li key={item.value} data-value={item.value}>
            {item.label}
            {toggle.indicator(item.value) === null ? null : <span>checked</span>}
          </li>
        ))}
      </ul>
      {toggle.hint}
    </div>
  );
}

describe("Classic thread toggle", () => {
  it("adds nothing while Chat threads are off", async () => {
    mockState.status = { enabled: false, project: "" };
    await using screen = await render(
      <AppAtomRegistryProvider>
        <Picker draftId="draft-off" ref={createRef()} />
      </AppAtomRegistryProvider>,
    );
    expect(screen.container.querySelectorAll("li")).toHaveLength(0);
    expect(screen.container.textContent).toBe("");
    expect(isClassicDraft("draft-off")).toBe(false);
  });

  it("starts a draft as a Chat thread and toggles it to Classic and back", async () => {
    mockState.status = { enabled: true, project: "t3" };
    const toggle = createRef<Toggle>();
    await using screen = await render(
      <AppAtomRegistryProvider>
        <Picker draftId="draft-on" ref={toggle} />
      </AppAtomRegistryProvider>,
    );
    await expect.element(screen.getByText("Classic thread")).toBeVisible();
    // Chat is the default: no check, no hint.
    expect(screen.container.textContent).toBe("Classic thread");
    expect(isClassicDraft("draft-on")).toBe(false);

    const value = screen.container.querySelector("li")!.dataset.value!;
    expect(toggle.current?.select("some-project")).toBe(false);
    await act(() => toggle.current?.select(value));
    await expect.element(screen.getByText("checked")).toBeVisible();
    await expect.element(screen.getByText("Classic", { exact: true })).toBeVisible();
    expect(isClassicDraft("draft-on")).toBe(true);
    // Another draft keeps its own mode.
    expect(isClassicDraft("draft-other")).toBe(false);

    await act(() => toggle.current?.select(value));
    expect(screen.container.textContent).toBe("Classic thread");
    expect(isClassicDraft("draft-on")).toBe(false);
  });
});
