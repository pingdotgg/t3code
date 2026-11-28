import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import "~/index.css";
import { render } from "../../../test/render";

vi.mock(import("./SecretRequestCard"), () => {
  throw new Error("Failed to fetch dynamically imported module");
});
vi.mock(import("./LinkRequestCard"), () => {
  throw new Error("Failed to fetch dynamically imported module");
});

import { TimelineRowCtx } from "./timelineRowContext";
import { V2EventTimelineRow } from "./TimelineV2EventRow";

describe("V2EventTimelineRow", () => {
  it.each(["secret_request", "link_request"])(
    "keeps a %s row whose card fails to load",
    async (type) => {
      await using screen = await render(
        <TimelineRowCtx
          value={{ activeThreadEnvironmentId: EnvironmentId.make("environment") } as never}
        >
          <V2EventTimelineRow
            row={
              {
                kind: "event",
                id: "row",
                projectedItem: { visibility: "local", item: { id: "item", type } },
              } as never
            }
          />
        </TimelineRowCtx>,
      );
      await expect.element(screen.getByRole("button", { name: "Reload app" })).toBeVisible();
    },
  );
});
