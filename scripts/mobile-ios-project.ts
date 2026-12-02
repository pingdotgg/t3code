export function expoIosProject(entries: ReadonlyArray<string>) {
  const workspaces = entries.filter((name) => name.endsWith(".xcworkspace"));
  const workspace = workspaces[0];
  if (workspaces.length !== 1 || !workspace) {
    throw new Error(`Expected one Expo iOS workspace, found ${workspaces.join(", ") || "none"}.`);
  }
  const scheme = workspace.slice(0, -".xcworkspace".length);
  return { workspace, scheme, product: `${scheme}.app` };
}
