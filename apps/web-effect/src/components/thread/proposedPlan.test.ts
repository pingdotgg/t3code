import { expect, it } from "vite-plus/test";

import { messagesFor } from "../../i18n/messages.ts";
import { collapsedPlanPreview } from "./proposedPlan.ts";

it("falls back to the title as authored, since the preview renders Markdown, as apps/web (#52664)", () => {
  expect(collapsedPlanPreview("# Fix \\*.ts\n", 8, messagesFor("en"))).toBe("Fix \\*.ts");
});
