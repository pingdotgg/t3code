import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";

import {
  CLIENT_SETTINGS_DEFAULTS_REVISION,
  ClientSettingsSchema,
  DEFAULT_CLIENT_SETTINGS,
  DEFAULT_SERVER_SETTINGS,
  migrateClientSettingsDefaults,
} from "./settings.ts";

const decodeSettings = Schema.decodeSync(ClientSettingsSchema);
const encodeSettings = Schema.encodeSync(ClientSettingsSchema);
const decode = (stored: Record<string, unknown>) =>
  decodeSettings(migrateClientSettingsDefaults(stored));

describe("The Hub's defaults", () => {
  it("turns on the Labs features and titles threads with Claude Haiku", () => {
    expect(DEFAULT_SERVER_SETTINGS.guestSharingEnabled).toBe(true);
    expect(DEFAULT_SERVER_SETTINGS.threadGroupsEnabled).toBe(true);
    expect(DEFAULT_SERVER_SETTINGS.workflowsEnabled).toBe(true);
    expect(DEFAULT_SERVER_SETTINGS.mcpGatewayEnabled).toBe(true);
    expect(DEFAULT_SERVER_SETTINGS.textGenerationModelSelection).toEqual({
      instanceId: "claudeAgent",
      model: "claude-haiku-5-5",
    });
  });

  it("starts a new device on the new chat, sidebar and thread details defaults", () => {
    expect(DEFAULT_CLIENT_SETTINGS).toMatchObject({
      boringSidebarEnabled: true,
      threadPopoutWindowsEnabled: true,
      toolCallVisibility: "hideSuccessful",
      screenReaderAnnouncements: "everything",
      screenReaderWindowTitle: true,
      threadDetailsUsageEnabled: true,
      defaultsRevision: CLIENT_SETTINGS_DEFAULTS_REVISION,
    });
  });

  it("moves a device saved before the change from each old default to the new one", () => {
    const settings = decode({
      boringSidebarEnabled: false,
      threadPopoutWindowsEnabled: false,
      toolCallVisibility: "showAll",
      screenReaderAnnouncements: "status",
      screenReaderWindowTitle: false,
      threadDetailsUsageEnabled: false,
    });
    expect(settings).toMatchObject({
      boringSidebarEnabled: true,
      threadPopoutWindowsEnabled: true,
      toolCallVisibility: "hideSuccessful",
      screenReaderAnnouncements: "everything",
      screenReaderWindowTitle: true,
      threadDetailsUsageEnabled: true,
      defaultsRevision: CLIENT_SETTINGS_DEFAULTS_REVISION,
    });
  });

  it("keeps a value someone chose that was never a default, and every other setting", () => {
    const settings = decode({
      toolCallVisibility: "hideAll",
      screenReaderAnnouncements: "messages",
      notificationMode: "sound",
    });
    expect(settings.toolCallVisibility).toBe("hideAll");
    expect(settings.screenReaderAnnouncements).toBe("messages");
    expect(settings.notificationMode).toBe("sound");
  });

  it("runs once: a choice made after the change stays, even the old default", () => {
    const upgraded = decode({ toolCallVisibility: "showAll" });
    const encoded = encodeSettings({
      ...upgraded,
      toolCallVisibility: "showAll",
      boringSidebarEnabled: false,
    });
    const reloaded = decode(encoded as Record<string, unknown>);
    expect(reloaded.toolCallVisibility).toBe("showAll");
    expect(reloaded.boringSidebarEnabled).toBe(false);
  });
});
