export async function requestDictationPermission(
  permission: "accessibility" | "inputMonitoring",
  runHelper: (args: string[]) => Promise<string>,
  openGuide: (isGranted: () => Promise<boolean>) => Promise<void>,
) {
  const isGranted = async () => {
    const status = JSON.parse(await runHelper(["--check-permissions"]));
    if (
      status?.type !== "permissions" ||
      typeof status.accessibility !== "boolean" ||
      typeof status.inputMonitoring !== "boolean"
    ) {
      throw new Error("The global dictation helper returned an invalid permission status.");
    }
    return status[permission] as boolean;
  };
  await Promise.all([
    runHelper(["--request-permission", permission]),
    (async () => {
      if (!(await isGranted())) await openGuide(isGranted);
    })(),
  ]);
}
