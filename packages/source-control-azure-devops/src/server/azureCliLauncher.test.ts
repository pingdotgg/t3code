import { describe, expect, it } from "vite-plus/test";

import { azureCliInstall, azureCliPosixInstall } from "./azureCliLauncher.ts";

describe("azureCliInstall", () => {
  const msiRoot = "C:\\Program Files\\Microsoft SDKs\\Azure\\CLI2";
  const cliPackage = (root: string) => `${root}\\Lib\\site-packages\\azure\\cli`;

  const paths =
    (...entries: Array<string>) =>
    (filePath: string) =>
      entries.includes(filePath);

  it("runs the MSI launcher's interpreter", () => {
    expect(
      azureCliInstall(
        `${msiRoot}\\wbin\\az.cmd`,
        paths(`${msiRoot}\\python.exe`, cliPackage(msiRoot)),
      ),
    ).toEqual({ interpreter: `${msiRoot}\\python.exe`, installer: "MSI" });
  });

  it("resolves Debian/Ubuntu DEB wrapper scripts", () => {
    const script = [
      "#!/usr/bin/env bash",
      'bin_dir=`cd "$(dirname "$BASH_SOURCE[0]")"; pwd`',
      'AZ_INSTALLER=DEB "$bin_dir"/../../opt/az/bin/python3 -Im azure.cli "$@"',
    ].join("\n");
    expect(azureCliPosixInstall("/usr/bin/az", () => script, paths("/opt/az/bin/python3"))).toEqual(
      { interpreter: "/opt/az/bin/python3", installer: "DEB" },
    );
  });

  it("resolves macOS Homebrew wrapper scripts (both -Im and separate -I -m)", () => {
    const armInterp = "/opt/homebrew/Cellar/azure-cli/2.67.0/libexec/bin/python";
    const armScript = `#!/bin/bash\nexec "${armInterp}" -Im azure.cli "$@"\n`;
    expect(azureCliInstall("/opt/homebrew/bin/az", paths(armInterp), () => armScript)).toEqual({
      interpreter: armInterp,
    });

    const intelInterp = "/usr/local/Cellar/azure-cli/2.67.0/libexec/bin/python";
    const intelScript = `#!/bin/bash\nexec ${intelInterp} -I -m azure.cli "$@"\n`;
    expect(azureCliInstall("/usr/local/bin/az", paths(intelInterp), () => intelScript)).toEqual({
      interpreter: intelInterp,
    });
  });

  it("leaves custom branching, env-mutating, or binary wrappers to spawn az directly", () => {
    const custom = [
      "#!/bin/bash",
      'if [[ -n "$CUSTOM" ]]; then exec /usr/bin/python3 /tmp/custom.py "$@"; fi',
      'exec /opt/az/bin/python3 -Im azure.cli "$@"',
    ].join("\n");
    expect(
      azureCliPosixInstall("/usr/local/bin/az", () => custom, paths("/opt/az/bin/python3")),
    ).toBeUndefined();

    const envExport = [
      "#!/bin/bash",
      "export AZURE_CONFIG_DIR=/tmp/custom-az",
      'exec /opt/az/bin/python3 -Im azure.cli "$@"',
    ].join("\n");
    expect(
      azureCliPosixInstall("/usr/local/bin/az", () => envExport, paths("/opt/az/bin/python3")),
    ).toBeUndefined();

    const inlineEnv = [
      "#!/bin/bash",
      'AZURE_CONFIG_DIR=/tmp/custom-az /opt/az/bin/python3 -Im azure.cli "$@"',
    ].join("\n");
    expect(
      azureCliPosixInstall("/usr/local/bin/az", () => inlineEnv, paths("/opt/az/bin/python3")),
    ).toBeUndefined();

    expect(
      azureCliPosixInstall(
        "/usr/local/bin/az",
        () => "#!/bin/sh\0binary",
        paths("/opt/az/bin/python3"),
      ),
    ).toBeUndefined();

    // Non-isolated `-m azure.cli` wrappers may rely on user-site packages or PYTHONPATH.
    const userSiteWrapper = '#!/bin/sh\nexec /usr/bin/python3 -m azure.cli "$@"\n';
    expect(
      azureCliPosixInstall("/usr/local/bin/az", () => userSiteWrapper, paths("/usr/bin/python3")),
    ).toBeUndefined();
  });
});
