import { TicketIcon } from "lucide-react";
import { describe, expect, it } from "vite-plus/test";

import { issueTrackerPresentation } from "./issuePresentation";

describe("issueTrackerPresentation", () => {
  it("falls back to a ticket for a URL-only link's host that names an Object prototype key", () => {
    expect(issueTrackerPresentation("constructor")).toEqual({
      providerName: "constructor",
      Icon: TicketIcon,
    });
  });
});
