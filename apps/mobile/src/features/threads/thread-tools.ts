export const THREAD_TOOLS = ["lineage", "git", "files", "terminal"] as const;
export type ThreadTool = (typeof THREAD_TOOLS)[number];

export function visibleThreadTools(saved?: readonly string[]): readonly ThreadTool[] {
  if (!saved) return THREAD_TOOLS;
  return [
    ...new Set(saved.filter((id): id is ThreadTool => THREAD_TOOLS.some((tool) => tool === id))),
  ];
}

export function threadToolOrder(visible: readonly ThreadTool[]) {
  return [...visible, ...THREAD_TOOLS.filter((tool) => !visible.includes(tool))];
}
