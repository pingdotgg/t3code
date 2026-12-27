import type { ReadMap, ReadingVersion, TreeSpec } from "@t3tools/contracts/pipelineReadingPath";

export function statusOf(version: ReadingVersion, read: ReadMap, id: string) {
  const node = version.nodes[id];
  if (!node || node.change === "context") return "context";
  const rev = read[id];
  if (rev === undefined) return "unread";
  return rev === node.rev ? "read" : "updated";
}

export function fileProgress(version: ReadingVersion, read: ReadMap) {
  return {
    total: version.files.length,
    done: version.files.filter(({ nodeIds }) =>
      nodeIds.every((id) => statusOf(version, read, id) === "read"),
    ).length,
  };
}

export function unreadFileQueue(version: ReadingVersion, read: ReadMap) {
  return version.files.flatMap(({ path, nodeIds }) => {
    const nodeId = nodeIds.find((id) => statusOf(version, read, id) !== "read");
    return nodeId === undefined ? [] : [{ path, nodeId }];
  });
}

export function relations(version: ReadingVersion) {
  const parents = new Map<string, Set<string>>();
  const children = new Map<string, Set<string>>();
  const slicesOf = new Map<string, Set<string>>();
  function add(map: Map<string, Set<string>>, key: string, value: string) {
    const values = map.get(key);
    if (values) values.add(value);
    else map.set(key, new Set([value]));
  }
  for (const slice of version.slices) {
    const queue = slice.roots.map((root): [TreeSpec, string | null] => [root, null]);
    for (const [tree, parent] of queue) {
      add(slicesOf, tree.n, slice.id);
      if (parent !== null) {
        add(parents, tree.n, parent);
        add(children, parent, tree.n);
      }
      for (const child of tree.c) queue.push([child, tree.n]);
    }
  }
  return { parents, children, slicesOf };
}
