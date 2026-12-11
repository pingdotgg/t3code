import { describe, expect, it } from "vite-plus/test";

import {
  namespaceDeviceHostDraft,
  newNamespaceDeviceHost,
  parseNamespaceDeviceHostDraft,
  updateNamespaceDeviceHosts,
} from "./namespaceDeviceHostsSettings.logic";

describe("Namespace device host settings", () => {
  it("saves blank optional fields as unset, and needs a label", () => {
    const host = newNamespaceDeviceHost("namespace");
    expect(parseNamespaceDeviceHostDraft(host.id, namespaceDeviceHostDraft(host))).toEqual({
      host: { kind: "namespace", id: "namespace", label: "Namespace Macs" },
    });
    expect(
      parseNamespaceDeviceHostDraft(host.id, {
        label: " ios-verify Macs ",
        instanceId: " ",
        labelFilter: " verify-ios ",
        nscBinary: "/home/me/.local/bin/nsc",
      }),
    ).toEqual({
      host: {
        kind: "namespace",
        id: "namespace",
        label: "ios-verify Macs",
        labelFilter: "verify-ios",
        nscBinary: "/home/me/.local/bin/nsc",
      },
    });
    expect(
      parseNamespaceDeviceHostDraft(host.id, { ...namespaceDeviceHostDraft(host), label: " " }),
    ).toEqual({ problem: "Give the host a label." });
  });

  it("adds, replaces, and removes one host, leaving the others", () => {
    const other = { ...newNamespaceDeviceHost("other"), label: "Other" };
    const host = newNamespaceDeviceHost("namespace");
    const added = updateNamespaceDeviceHosts([other], host, false);
    expect(added).toEqual([other, host]);
    const renamed = { ...host, label: "Renamed" };
    expect(updateNamespaceDeviceHosts(added, renamed, false)).toEqual([other, renamed]);
    expect(updateNamespaceDeviceHosts(added, host, true)).toEqual([other]);
  });
});
