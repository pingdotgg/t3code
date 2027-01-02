import * as Effect from "effect/Effect";

const MAX_LABEL_PAGES = 5;

/** Every label a picker can offer, one page after another; `truncated` says the project has more. */
export const readLabelPages = Effect.fn("GitLab.readLabelPages")(function* <Label, E, R>(
  read: (
    page: number,
  ) => Effect.Effect<{ readonly labels: ReadonlyArray<Label>; readonly more: boolean }, E, R>,
) {
  const labels: Label[] = [];
  for (let page = 1; page <= MAX_LABEL_PAGES; page++) {
    const result = yield* read(page);
    labels.push(...result.labels);
    if (!result.more) return { labels, truncated: false };
  }
  return { labels, truncated: true };
});
