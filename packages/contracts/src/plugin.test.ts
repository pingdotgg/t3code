import { describe, expect, it } from "vite-plus/test";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";

import { AssetCreateUrlResult, AssetResource } from "./assets.ts";
import { AuthSettingsWriteScope } from "./auth.ts";
import { clientRpcRequiredScopes } from "./clientRpcPermissions.ts";
import {
  buildRemoteOpenUrl,
  BuiltInEditorId,
  EditorId,
  type ExternalEditorDescriptor,
  isBuiltInEditorId,
  isLocalEditorFileUrl,
  LOCAL_FILE_LINK_SCHEMES,
  localFileLinkSchemes,
  mergeExternalEditors,
  remoteSchemeForEditor,
} from "./editor.ts";
import { PluginManifest } from "./plugin.ts";
import { WS_METHODS, WsRpcGroup, WsSubscribeServerConfigRpc } from "./rpc.ts";
import { ServerConfigStreamEvent } from "./server.ts";
import {
  DEFAULT_SERVER_SETTINGS,
  requiredScopesForServerSettingsPatch,
  ServerSettings,
  ServerSettingsPatch,
} from "./settings.ts";

const decodeBuiltInEditorId = Schema.decodeUnknownExit(BuiltInEditorId);
const decodeEditorId = Schema.decodeUnknownExit(EditorId);
const decodePluginManifest = Schema.decodeUnknownExit(PluginManifest);
const decodeServerSettings = Schema.decodeUnknownSync(ServerSettings);
const decodeServerSettingsPatch = Schema.decodeUnknownSync(ServerSettingsPatch);
const decodeSubscribeServerConfigPayload = Schema.decodeUnknownSync(
  WsSubscribeServerConfigRpc.payloadSchema,
);
const decodeAssetResource = Schema.decodeUnknownSync(AssetResource);
const decodeAssetCreateUrlResult = Schema.decodeUnknownExit(AssetCreateUrlResult);
const decodeServerConfigStreamEventJson = Schema.decodeSync(
  Schema.toCodecJson(ServerConfigStreamEvent),
);

const rscodeEditor: ExternalEditorDescriptor = {
  id: "rscode",
  label: "RSCode",
  commands: ["rscode"],
  launchStyle: "goto",
  remoteScheme: "rscode",
  pluginId: "rscode-plugin",
};

describe("editor widening contracts", () => {
  it("preserves BuiltInEditorId while accepting safe custom EditorId slugs", () => {
    expect(isBuiltInEditorId("vscode")).toBe(true);
    expect(isBuiltInEditorId("rscode")).toBe(false);
    expect(Exit.isSuccess(decodeBuiltInEditorId("vscode"))).toBe(true);
    expect(Exit.isFailure(decodeBuiltInEditorId("rscode"))).toBe(true);

    expect(Exit.isSuccess(decodeEditorId("rscode"))).toBe(true);
    expect(Exit.isSuccess(decodeEditorId("  rscode  "))).toBe(true);
    expect(Exit.isFailure(decodeEditorId("Invalid Editor!"))).toBe(true);
    expect(Exit.isFailure(decodeEditorId("../bad"))).toBe(true);
  });

  it("generalizes remote scheme, local URL checks, and remote SSH links for plugin editors", () => {
    const merged = mergeExternalEditors([
      rscodeEditor,
      {
        id: "vscode",
        label: "Shadow VS Code",
        commands: ["shadow-code"],
        launchStyle: "direct-path",
      },
    ]);

    expect(merged.filter((editor) => editor.id === "vscode")).toHaveLength(1);
    expect(merged.find((editor) => editor.id === "vscode")?.label).toBe("VS Code");
    expect(remoteSchemeForEditor("vscode")).toBe("vscode");
    expect(remoteSchemeForEditor("rscode")).toBeUndefined();
    expect(remoteSchemeForEditor("rscode", merged)).toBe("rscode");
    expect(remoteSchemeForEditor(rscodeEditor)).toBe("rscode");

    expect(LOCAL_FILE_LINK_SCHEMES).toContain("vscode");
    expect(LOCAL_FILE_LINK_SCHEMES).not.toContain("rscode");
    expect(localFileLinkSchemes(merged)).toContain("rscode");

    expect(isLocalEditorFileUrl(new URL("vscode://file/repo/src/index.ts:10"))).toBe(true);
    expect(isLocalEditorFileUrl(new URL("rscode://file/repo/src/index.ts:10"))).toBe(false);
    expect(isLocalEditorFileUrl(new URL("rscode://file/repo/src/index.ts:10"), merged)).toBe(true);

    expect(
      buildRemoteOpenUrl({
        editor: "rscode",
        editors: merged,
        host: "devbox.ts.net",
        username: "hosein",
        absolutePath: "/repo/app",
      }),
    ).toBe("rscode://vscode-remote/ssh-remote+hosein%40devbox.ts.net/repo/app?windowId=_blank");

    expect(
      buildRemoteOpenUrl({
        editor: rscodeEditor,
        host: "devbox.ts.net",
        absolutePath: "/repo/app/main.ts",
        isFile: true,
      }),
    ).toBe("rscode://vscode-remote/ssh-remote+devbox.ts.net/repo/app/main.ts:1:1");
  });
});

describe("runtime plugin contracts", () => {
  it("validates manifests and rejects built-in collisions, duplicates, bad paths, and dangerous schemes", () => {
    const valid = decodePluginManifest({
      apiVersion: 1,
      id: "rscode-tools",
      name: "RSCode Tools",
      version: "0.1.0",
      permissions: ["context:read", "notifications"],
      csp: {
        connectDomains: ["https://api.example.com"],
      },
      editors: [
        {
          id: "rscode",
          label: "RSCode",
          commands: ["rscode"],
          launchStyle: "goto",
          remoteScheme: "rscode",
          icon: "assets/icon.svg",
        },
      ],
      panels: [
        {
          id: "inspector",
          title: "RSCode Inspector",
          location: "right-panel",
          entry: "ui/index.html",
        },
      ],
    });
    expect(Exit.isSuccess(valid)).toBe(true);

    expect(
      Exit.isFailure(
        decodePluginManifest({
          id: "bad-editor",
          name: "Bad",
          version: "1.0.0",
          editors: [{ id: "vscode", label: "Override", commands: ["code"] }],
        }),
      ),
    ).toBe(true);

    expect(
      Exit.isFailure(
        decodePluginManifest({
          id: "bad-scheme",
          name: "Bad Scheme",
          version: "1.0.0",
          editors: [
            { id: "rscode", label: "RSCode", commands: ["rscode"], remoteScheme: "javascript" },
          ],
        }),
      ),
    ).toBe(true);

    expect(
      Exit.isFailure(
        decodePluginManifest({
          id: "bad-panel-path",
          name: "Bad Path",
          version: "1.0.0",
          panels: [
            {
              id: "main",
              title: "Main",
              location: "sidebar",
              entry: "../secret/index.html",
            },
          ],
        }),
      ),
    ).toBe(true);

    expect(
      Exit.isFailure(
        decodePluginManifest({
          id: "dup-panels",
          name: "Dup",
          version: "1.0.0",
          panels: [
            { id: "main", title: "One", location: "sidebar", entry: "ui/one.html" },
            { id: "main", title: "Two", location: "right-panel", entry: "ui/two.html" },
          ],
        }),
      ),
    ).toBe(true);
  });

  it("supports disabledPluginIds in settings and guards server.setPluginEnabled", () => {
    expect(DEFAULT_SERVER_SETTINGS.disabledPluginIds).toEqual([]);
    const decodedSettings = decodeServerSettings({
      disabledPluginIds: ["alpha-plugin"],
    });
    expect(decodedSettings.disabledPluginIds).toEqual(["alpha-plugin"]);

    const patch = decodeServerSettingsPatch({
      disabledPluginIds: ["beta-plugin"],
    });
    expect(requiredScopesForServerSettingsPatch(patch)).toEqual([AuthSettingsWriteScope]);
    expect(
      clientRpcRequiredScopes(WS_METHODS.serverSetPluginEnabled, {
        pluginId: "beta-plugin",
        enabled: false,
      }),
    ).toEqual([AuthSettingsWriteScope]);

    expect(WsRpcGroup.requests.get(WS_METHODS.serverSetPluginEnabled)).toBeDefined();
    const subPayload = decodeSubscribeServerConfigPayload({
      runtimePlugins: true,
    });
    expect(subPayload.runtimePlugins).toBe(true);
  });

  it("supports plugin-asset resources and multi-segment asset URLs", () => {
    const resource = decodeAssetResource({
      _tag: "plugin-asset",
      pluginId: "rscode-tools",
      path: "ui/index.html",
    });
    expect(resource._tag).toBe("plugin-asset");

    expect(
      Exit.isSuccess(
        decodeAssetCreateUrlResult({
          relativeUrl: "/api/assets/signed.sig/ui/nested/app.js",
          expiresAt: 123_456,
        }),
      ),
    ).toBe(true);
    expect(
      Exit.isFailure(
        decodeAssetCreateUrlResult({
          relativeUrl: "/api/assets/signed.sig/ui/%2e%2e/secret.js",
          expiresAt: 123_456,
        }),
      ),
    ).toBe(true);
  });

  it("decodes pluginsUpdated stream events forward-compatibly", () => {
    const decoded = decodeServerConfigStreamEventJson({
      version: 1,
      type: "pluginsUpdated",
      payload: {
        plugins: [
          {
            id: "rscode-tools",
            name: "RSCode Tools",
            version: "0.1.0",
            enabled: true,
            permissions: ["notifications"],
            editors: [],
            panels: [],
          },
          { id: "Bad Plugin!", name: "Ignored", version: "1.0.0", enabled: true },
        ],
        pluginEditors: [
          {
            pluginId: "rscode-tools",
            id: "rscode",
            label: "RSCode",
            commands: ["rscode"],
            launchStyle: "goto",
            remoteScheme: "rscode",
          },
          { pluginId: "bad", id: "Bad Editor!", commands: ["bad"] },
        ],
        diagnostics: [
          {
            pluginId: "broken-plugin",
            severity: "error",
            phase: "manifest",
            message: "Invalid manifest.json",
          },
          { severity: "future-level", phase: "manifest", message: "Ignored" },
        ],
      },
    });

    expect(decoded).toEqual({
      version: 1,
      type: "pluginsUpdated",
      payload: {
        plugins: [
          {
            id: "rscode-tools",
            name: "RSCode Tools",
            version: "0.1.0",
            enabled: true,
            permissions: ["notifications"],
            editors: [],
            panels: [],
          },
        ],
        pluginEditors: [
          {
            pluginId: "rscode-tools",
            id: "rscode",
            label: "RSCode",
            commands: ["rscode"],
            launchStyle: "goto",
            remoteScheme: "rscode",
          },
        ],
        diagnostics: [
          {
            pluginId: "broken-plugin",
            severity: "error",
            phase: "manifest",
            message: "Invalid manifest.json",
          },
        ],
      },
    });
  });
});
