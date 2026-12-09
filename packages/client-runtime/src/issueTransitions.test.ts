import { describe, expect, it } from "@effect/vitest";
import type { IssueTransition } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import { issueTransitionSubmission } from "./issueTransitions.ts";

const transition: IssueTransition = {
  id: "31",
  name: "Resolve issue",
  to: { name: "Done", category: "closed" },
  fields: [
    {
      id: "resolution",
      label: "Resolution",
      required: true,
      type: "select",
      options: [
        { value: "1", label: "Fixed" },
        { value: "2", label: "Won't do" },
      ],
    },
    { id: "estimate", label: "Estimate", required: false, type: "number", options: [] },
    {
      id: "labels",
      label: "Labels",
      required: false,
      type: "multiselect",
      options: [
        { value: "a", label: "A" },
        { value: "b", label: "B" },
      ],
    },
  ],
};

describe("issueTransitionSubmission", () => {
  it("requires an explicit resolution, retains zero, and rejects stale choices", () => {
    expect(issueTransitionSubmission(transition, {}).errors.resolution).toBeTruthy();
    expect(
      issueTransitionSubmission(transition, { resolution: "1", estimate: "0", labels: ["b"] }),
    ).toEqual({
      fields: { resolution: "1", estimate: 0, labels: ["b"] },
      errors: {},
      blocked: false,
    });
    const invalid = issueTransitionSubmission(transition, {
      resolution: "old",
      estimate: "NaN",
      labels: ["missing"],
    });
    expect(Object.keys(invalid.errors)).toEqual(["resolution", "estimate", "labels"]);
  });

  it("reads a browser datetime-local value, which has no zone, as local time", () => {
    const scheduled: IssueTransition = {
      ...transition,
      fields: [{ id: "at", label: "Scheduled", required: true, type: "datetime", options: [] }],
    };
    const local = new Intl.DateTimeFormat("en-GB", {
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    });
    const { at } = issueTransitionSubmission(scheduled, { at: "2026-11-17T13:00" }).fields;
    expect(local.format(DateTime.makeUnsafe(String(at)).epochMilliseconds)).toBe("13:00");
    expect(issueTransitionSubmission(scheduled, { at: "2026-11-17T13:00-08:00" }).fields).toEqual({
      at: "2026-11-17T21:00:00.000Z",
    });
  });

  it("validates the calendar date before converting transition datetimes", () => {
    const scheduled: IssueTransition = {
      ...transition,
      fields: [
        { id: "due", label: "Due", required: true, type: "date", options: [] },
        { id: "at", label: "Scheduled", required: true, type: "datetime", options: [] },
      ],
    };
    for (const at of ["2026-02-30T13:00", "2026-02-30T13:00:00-08:00"]) {
      expect(issueTransitionSubmission(scheduled, { due: "2026-02-29", at })).toEqual({
        fields: {},
        errors: { due: "invalid-date", at: "invalid-datetime" },
        blocked: false,
      });
    }
    expect(
      issueTransitionSubmission(scheduled, { due: "2024-02-29", at: "2024-02-29T00:15+14:00" })
        .fields,
    ).toEqual({ due: "2024-02-29", at: "2024-02-28T10:15:00.000Z" });
  });

  it("blocks unsupported required fields and omits empty optional inputs", () => {
    expect(
      issueTransitionSubmission(
        {
          ...transition,
          fields: [
            ...transition.fields,
            { id: "approval", label: "Approval", required: true, type: "unsupported", options: [] },
          ],
        },
        { resolution: "1" },
      ).blocked,
    ).toBe(true);
    expect(
      issueTransitionSubmission(transition, { resolution: "2", estimate: " ", labels: [] }).fields,
    ).toEqual({ resolution: "2" });
  });
});
