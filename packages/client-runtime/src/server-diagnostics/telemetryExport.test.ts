import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import {
  editTelemetryDraft,
  sharedTelemetryUrl,
  telemetryDraftPatch,
  type TelemetryExportMember,
} from "./telemetryExport.ts";

const member = (id: string, otlpTracesUrl: string): TelemetryExportMember => ({
  environmentId: EnvironmentId.make(id),
  label: id,
  settings: {
    observability: { otlpTracesUrl, otlpMetricsUrl: "http://metrics", otlpLogsUrl: "" },
  },
  running: undefined,
  canCheck: true,
});

describe("telemetry export over several environments", () => {
  const members = [member("laptop", "http://one"), member("studio", "http://two")];

  it("saves only what was changed, so endpoints that differ stay as they are", () => {
    expect(sharedTelemetryUrl(members, "otlpTracesUrl")).toBeNull();
    const draft = editTelemetryDraft(members, {}, "otlpLogsUrl", " http://logs ");
    expect(telemetryDraftPatch(draft)).toEqual({ observability: { otlpLogsUrl: "http://logs" } });
    expect(editTelemetryDraft(members, draft, "otlpLogsUrl", "")).toEqual({});
  });
});
