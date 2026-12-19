import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { PANEL_WIDGET_DATA_METHOD } from "@t3tools/shared/htmlRender";
import { expect, it, onTestFinished, vi } from "vite-plus/test";

import "~/index.css";
import { render } from "../../../test/render";
import { PanelWidgetPage } from "./PanelWidgets";

const threadRef = scopeThreadRef(EnvironmentId.make("environment-1"), ThreadId.make("thread-1"));

// Reports all it was given since it loaded, so a reload would show as a shorter list.
const html = `<p>Build</p><script>
  const seen = [];
  addEventListener("message", ({ data }) => {
    if (data?.method !== "${PANEL_WIDGET_DATA_METHOD}") return;
    seen.push(data.params.data.n);
    parent.postMessage({ seen }, "*");
  });
</script>`;

it("gives the running page new data without reloading it", async () => {
  const reports: Array<ReadonlyArray<number>> = [];
  const onMessage = ({ data }: MessageEvent) => {
    if (data?.seen) reports.push(data.seen);
  };
  window.addEventListener("message", onMessage);
  onTestFinished(() => window.removeEventListener("message", onMessage));
  const widget = (json: string) => (
    <PanelWidgetPage html={html} title="Build" json={json} threadRef={threadRef} />
  );

  await using screen = await render(widget('{"n":1}'));
  await vi.waitFor(() => expect(reports.at(-1)?.at(-1)).toBe(1));
  const before = reports.at(-1) ?? [];
  await screen.rerender(widget('{"n":2}'));
  await vi.waitFor(() => expect(reports.at(-1)).toEqual([...before, 2]));
});
