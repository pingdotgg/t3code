import { describe, expect, it } from "vite-plus/test";

import { azureCliInstall, type AzureCliLauncherFiles } from "./azureCliLauncher.ts";

const files = (entries: Readonly<Record<string, string | null>>): AzureCliLauncherFiles => ({
  exists: (filePath) => filePath in entries,
  read: (filePath) => entries[filePath] ?? null,
  realPath: (filePath) => filePath,
});

describe("azureCliInstall", () => {
  it("runs the MSI launcher's interpreter", () => {
    const root = "C:\\Program Files\\Microsoft SDKs\\Azure\\CLI2";
    expect(
      azureCliInstall(
        `${root}\\wbin\\az.cmd`,
        {},
        files({ [`${root}\\python.exe`]: null, [`${root}\\Lib\\site-packages\\azure\\cli`]: null }),
      ),
    ).toEqual({
      interpreters: [`${root}\\python.exe`],
      options: ["-I"],
      env: { AZ_INSTALLER: "MSI" },
    });
  });

  // Each script is the one its package installs, copied whole.
  const binDir = 'bin_dir=`cd "$(dirname "$BASH_SOURCE[0]")"; pwd`';
  const deb = `#!/usr/bin/env bash\n${binDir}\nAZ_INSTALLER=DEB "$bin_dir"/../../opt/az/bin/python3 -Im azure.cli "$@"\n`;
  const arch = `#!/usr/bin/env bash\n/opt/azure-cli/bin/python -m azure.cli "$@"\n`;
  const rpm = `#!/usr/bin/env bash\n${binDir}\npython_cmd=python3\nif command -v python3.12 &>/dev/null; then python_cmd=python3.12; fi\nAZ_INSTALLER=RPM PYTHONPATH="$bin_dir/../lib64/az/lib/python3.12/site-packages" $python_cmd -sPm azure.cli "$@"\n`;
  const pip = `#!/usr/bin/env python

import sys
import os

dir = os.path.join(os.path.dirname(os.path.realpath(__file__)), 'src')

if not os.environ.get('PYTHONPATH'):
    os.environ['PYTHONPATH'] = dir
else:
    os.environ['PYTHONPATH'] = os.pathsep.join([
        dir,
        os.environ.get('PYTHONPATH'),
    ])

if os.environ.get('AZ_INSTALLER') is None:
    os.environ['AZ_INSTALLER'] = 'PIP'

# Run in safe path mode (-P, Python 3.11+).
os.execl(sys.executable, sys.executable, '-P', '-m', 'azure.cli', *sys.argv[1:])
`;

  it.each([
    {
      name: "Debian",
      script: deb,
      present: ["/opt/az/bin/python3"],
      install: {
        interpreters: ["/opt/az/bin/python3"],
        options: ["-I"],
        env: { AZ_INSTALLER: "DEB" },
      },
    },
    {
      name: "Arch",
      script: arch,
      present: ["/opt/azure-cli/bin/python"],
      install: { interpreters: ["/opt/azure-cli/bin/python"], options: ["-P"], env: {} },
    },
    {
      name: "RPM",
      script: rpm,
      present: [],
      install: {
        interpreters: ["python3.12", "python3"],
        options: ["-sP"],
        env: {
          AZ_INSTALLER: "RPM",
          PYTHONPATH: "/usr/lib64/az/lib/python3.12/site-packages",
        },
      },
    },
    {
      name: "pip",
      script: pip,
      present: [],
      install: {
        interpreters: ["python"],
        options: ["-P"],
        env: { AZ_INSTALLER: "PIP", PYTHONPATH: "/usr/bin/src:/home/me/lib" },
      },
    },
  ])("starts az as the $name launcher does", ({ script, present, install }) => {
    const entries = Object.fromEntries(present.map((filePath) => [filePath, null]));
    expect(
      azureCliInstall(
        "/usr/bin/az",
        { PYTHONPATH: "/home/me/lib" },
        files({ ...entries, "/usr/bin/az": script }),
      ),
    ).toEqual(install);
  });

  it("leaves a launcher that does anything more to run by itself", () => {
    const wrapped = deb.replace("AZ_INSTALLER=DEB", "source ~/.az-proxy\nAZ_INSTALLER=DEB");
    expect(
      azureCliInstall(
        "/usr/bin/az",
        {},
        files({ "/opt/az/bin/python3": null, "/usr/bin/az": wrapped }),
      ),
    ).toBeUndefined();
  });
});
