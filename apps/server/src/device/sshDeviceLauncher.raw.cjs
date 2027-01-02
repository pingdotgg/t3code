// oxlint-disable t3code/no-global-process-runtime -- The SSH host runs this script without T3 dependencies.
async function start() {
  if (process.platform !== "win32" || !["start", "agent-start"].includes(mode))
    return bootstrap(owner, mode);
  // Windows detached children inherit SSH's pipe handles even with redirected stdio.
  // WMI creates the bootstrap outside that process tree, so its services cannot keep SSH open.
  const fs = require("node:fs");
  const path = require("node:path");
  const state = path.join(require("node:os").homedir(), ".t3", "device", "hosts", owner);
  fs.mkdirSync(state, { recursive: true, mode: 0o700 });
  // A cancelled SSH session skips the cleanup below while its worker finishes; no live start waits this long.
  for (const name of fs.readdirSync(state)) {
    if (!name.startsWith(".bootstrap-")) continue;
    const stale = path.join(state, name);
    try {
      if (fs.statSync(stale).mtimeMs < Date.now() - 7200000)
        fs.rmSync(stale, { recursive: true, force: true });
    } catch {}
  }
  const directory = fs.mkdtempSync(path.join(state, ".bootstrap-"));
  const script = path.join(directory, "bootstrap.cjs");
  const result = path.join(directory, "result.json");
  const finish = (value) => {
    const fs = require("node:fs");
    const path = require("node:path");
    const file = path.join(__dirname, "result.json");
    fs.writeFileSync(file + ".tmp", JSON.stringify(value), { mode: 0o600 });
    fs.renameSync(file + ".tmp", file);
  };
  try {
    fs.writeFileSync(
      script,
      `${bootstrap}
const finish = ${finish};
bootstrap(${JSON.stringify(owner)}, ${JSON.stringify(mode)}).then(value => finish({ value }), error => finish({ error: error.message }));`,
      { mode: 0o600 },
    );
    const quote = (value) => "'" + value.replace(/['\u2018-\u201b]/g, "$&$&") + "'";
    const command = '"' + process.execPath + '" "' + script + '"';
    const launchScript =
      "$ErrorActionPreference = 'Stop'\n" +
      "$startup = New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly -Property @{ ShowWindow = [uint16]0; CreateFlags = [uint32]1024; EnvironmentVariables = [string[]]@([Environment]::GetEnvironmentVariables().GetEnumerator() | ForEach-Object { $_.Key + '=' + $_.Value }) }\n" +
      "Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = " +
      quote(command) +
      "; CurrentDirectory = " +
      quote(process.cwd()) +
      "; ProcessStartupInformation = $startup } | Select-Object ReturnValue,ProcessId | ConvertTo-Json -Compress\n";
    const launched = require("node:child_process").spawnSync(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-EncodedCommand",
        Buffer.from(launchScript, "utf16le").toString("base64"),
      ],
      {
        encoding: "utf8",
        timeout: 30000,
      },
    );
    if (launched.status !== 0)
      throw Error(
        "Could not isolate Windows device startup: " + (launched.error?.message || launched.stderr),
      );
    const launch = JSON.parse(launched.stdout);
    if (
      launch.ReturnValue !== 0 ||
      !Number.isSafeInteger(launch.ProcessId) ||
      launch.ProcessId <= 0
    )
      throw Error(
        "Could not isolate Windows device startup (WMI result " + launch.ReturnValue + ").",
      );
    while (!fs.existsSync(result)) {
      try {
        process.kill(launch.ProcessId, 0);
      } catch (error) {
        if (error.code !== "ESRCH") throw error;
        if (!fs.existsSync(result))
          throw Error("Windows device bootstrap exited without a response.", { cause: error });
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    const response = JSON.parse(fs.readFileSync(result, "utf8"));
    if (response.error) throw Error(response.error);
    return response.value;
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}
start()
  .then((value) => {
    if (value) console.log(JSON.stringify(value));
  })
  .catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
