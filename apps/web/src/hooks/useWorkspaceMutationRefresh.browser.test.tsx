import { describe, expect, it, vi } from "vite-plus/test";

import { render } from "../../test/render";
import { useWorkspaceMutationRefresh } from "./useWorkspaceMutationRefresh";

function Probe(props: { mutationId: string | null; refresh: () => void }) {
  useWorkspaceMutationRefresh({ ...props, resourceKey: "files:env:/repo" });
  return null;
}

describe("useWorkspaceMutationRefresh", () => {
  it("leaves the mount load alone and refreshes once per later mutation", async () => {
    const refresh = vi.fn();
    await using screen = await render(<Probe mutationId="m1" refresh={refresh} />);
    expect(refresh).not.toHaveBeenCalled();

    await screen.rerender(<Probe mutationId="m2" refresh={refresh} />);
    await screen.rerender(<Probe mutationId="m2" refresh={refresh} />);
    expect(refresh).toHaveBeenCalledTimes(1);
  });
});
