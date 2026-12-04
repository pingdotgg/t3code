export function planFileSync(
  base: string | null | undefined,
  local: string | null,
  remote: string | null,
) {
  if (local === "skipped" || remote === "skipped") return "skip";
  if (local === remote) return "equal";
  if (base === undefined) return local === null ? "pull" : remote === null ? "push" : "conflict";
  if (local === base) return "pull";
  if (remote === base) return "push";
  return "conflict";
}

export function portableSyncPath(path: string) {
  return (
    path.length > 0 &&
    path.length <= 4096 &&
    path
      .split("/")
      .every(
        (part) =>
          part.length > 0 &&
          part !== "." &&
          part !== ".." &&
          ![".git", ".t3"].includes(part.toLowerCase()) &&
          !/[\\:<>"|?*\x00-\x1f]/.test(part) &&
          !/[. ]$/.test(part) &&
          !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part),
      )
  );
}
