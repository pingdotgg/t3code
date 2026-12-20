export const THREAD_TOOLS = ["lineage", "git", "files", "terminal"] as const;
export type ThreadTool = (typeof THREAD_TOOLS)[number];

export function visibleThreadTools(saved: unknown): readonly ThreadTool[] {
  if (!Array.isArray(saved)) return THREAD_TOOLS;
  return [
    ...new Set(saved.filter((id): id is ThreadTool => THREAD_TOOLS.some((tool) => tool === id))),
  ];
}

export function threadToolOrder(visible: readonly ThreadTool[]) {
  return [...visible, ...THREAD_TOOLS.filter((tool) => !visible.includes(tool))];
}

export function orderedThreadTools<T>(
  visible: readonly ThreadTool[],
  available: Readonly<Record<ThreadTool, T | null | undefined>>,
) {
  return threadToolOrder(visible).flatMap((id) => {
    const tool = available[id];
    return tool == null ? [] : [{ tool, visible: visible.includes(id) }];
  });
}

export function updateThreadTools(
  saved: readonly string[] | undefined,
  tool: ThreadTool,
  action: "toggle" | "up" | "down",
) {
  const visible = visibleThreadTools(saved);
  const index = visible.indexOf(tool);
  if (index < 0) return action === "toggle" ? [...visible, tool] : visible;
  const next = visible.filter((id) => id !== tool);
  if (action !== "toggle") {
    next.splice(action === "up" ? Math.max(0, index - 1) : index + 1, 0, tool);
  }
  return next;
}
