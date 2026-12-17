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
    ).toEqual({ interpreter: `${msiRoot}\\python.exe`, installer: "MSI" });
  });
});
