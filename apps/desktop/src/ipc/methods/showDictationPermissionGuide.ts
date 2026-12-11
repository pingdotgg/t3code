export async function showDictationPermissionGuide(
  permission: "accessibility" | "inputMonitoring",
  readPermissions: () => Promise<string>,
  openGuide: (isGranted: () => Promise<boolean>) => Promise<void>,
) {
  const isGranted = async () => {
    const status = JSON.parse(await readPermissions());
    if (
      status?.type !== "permissions" ||
      typeof status.accessibility !== "boolean" ||
      typeof status.inputMonitoring !== "boolean"
    ) {
      throw new Error("The global dictation helper returned an invalid permission status.");
    }
    return status[permission] as boolean;
  };
  if (!(await isGranted())) await openGuide(isGranted);
}
