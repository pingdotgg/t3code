import { describe, expect, it } from "vite-plus/test";

import { azureCliInstall } from "./azureCliLauncher.ts";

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
    ).toEqual({ interpreter: `${msiRoot}\\python.exe`, isolated: true, installer: "MSI" });
  });

  const deb = [
    "#!/usr/bin/env bash",
    'bin_dir=`cd "$(dirname "$BASH_SOURCE[0]")"; pwd`',
    'AZ_INSTALLER=DEB "$bin_dir"/../../opt/az/bin/python3 -Im azure.cli "$@"',
    "",
  ].join("\n");
  const homebrew = (python: string) => `#!/bin/bash\n${python} "$@"\n`;

  it.each([
    {
      script: deb,
      expected: { interpreter: "/opt/az/bin/python3", isolated: true, installer: "DEB" },
    },
    {
      script: homebrew("AZ_INSTALLER=HOMEBREW /opt/az/bin/python3 -Im azure.cli"),
      expected: { interpreter: "/opt/az/bin/python3", isolated: true, installer: "HOMEBREW" },
    },
    // Arch Linux's package.
    {
      script: '#!/usr/bin/env bash\n/opt/az/bin/python3 -m azure.cli "$@"\n',
      expected: { interpreter: "/opt/az/bin/python3", isolated: false },
    },
    // Each of these sets up something a bare interpreter would miss.
    { script: homebrew("AZURE_CONFIG_DIR=/tmp/az /opt/az/bin/python3 -Im azure.cli") },
    { script: deb.replace("AZ_INSTALLER", "export PROXY=1\nAZ_INSTALLER") },
    { script: homebrew("PYTHONPATH=/opt/az/lib /opt/az/bin/python3 -sm azure.cli") },
  ])("reads the interpreter out of the package's own script only: $script", (row) => {
    expect(azureCliInstall("/usr/bin/az", paths("/opt/az/bin/python3"), () => row.script)).toEqual(
      row.expected,
    );
  });
});
