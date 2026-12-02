const refProperties = {
  snapshotId: { type: "string", minLength: 1, maxLength: 256 },
  refId: { type: "string", minLength: 1, maxLength: 256 },
} as const;

const observationTools = [
  {
    name: "computer_use_request_access",
    description:
      "Ask the person at this Mac for access to one window they select. Pairing does not grant window access.",
    inputSchema: {
      type: "object",
      properties: {
        requestedAccessLevel: { type: "string", enum: ["view", "control"] },
        reason: { type: "string", maxLength: 1024 },
      },
      required: ["requestedAccessLevel", "reason"],
      additionalProperties: false,
    },
  },
  {
    name: "computer_use_get_window_state",
    description:
      "Read accessibility elements and optionally a PNG of the approved window. Use the latest snapshot and element references for actions.",
    inputSchema: {
      type: "object",
      properties: { includeScreenshot: { type: "boolean", default: true } },
      additionalProperties: false,
    },
  },
] as const;

const controlTools = [
  {
    name: "computer_use_click_control",
    description: "Press an enabled button from the latest window state. Requires control access.",
    inputSchema: {
      type: "object",
      properties: refProperties,
      required: ["snapshotId", "refId"],
      additionalProperties: false,
    },
  },
  {
    name: "computer_use_enter_text",
    description:
      "Enter plain text into an editable non-secure element from the latest window state. Requires control access. If delivery is unconfirmed, inspect the readback before acting; do not retry blindly.",
    inputSchema: {
      type: "object",
      properties: { ...refProperties, text: { type: "string", minLength: 1, maxLength: 500 } },
      required: ["snapshotId", "refId", "text"],
      additionalProperties: false,
    },
  },
] as const;

const allTools = [...observationTools, ...controlTools];
export const toolsForHost = (supportsControl: boolean) =>
  supportsControl ? allTools : observationTools;
export const requiresControl = (name: string) => controlTools.some((tool) => tool.name === name);
