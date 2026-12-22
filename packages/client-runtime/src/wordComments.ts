interface WordComment {
  readonly id: number;
  readonly parentId?: number | undefined;
  readonly done?: boolean | undefined;
  readonly status?: string | undefined;
}

/** Resolving a Word thread marks only its first comment, so its replies are resolved through it. */
export function resolvedWordCommentIds(comments: readonly WordComment[]) {
  const resolved = new Set<number>();
  const replies = new Map<number, number[]>();
  for (const { id, parentId, done, status } of comments) {
    if (parentId === undefined) {
      if (done || status === "resolved") resolved.add(id);
      continue;
    }
    const siblings = replies.get(parentId);
    if (siblings) siblings.push(id);
    else replies.set(parentId, [id]);
  }
  // A Set visits ids added while it is iterated, so replies to replies are reached too.
  for (const parentId of resolved) for (const id of replies.get(parentId) ?? []) resolved.add(id);
  return [...resolved];
}
