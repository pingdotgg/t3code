import {
  classifyChangedFile,
  generatedFlutterLocalizationBases,
  isFlutterLocalizationBase,
} from "@t3tools/shared/changedFileKind";

/** Source files, then tests, then generated files. */
function reviewTier(path: string): number {
  // Build output and snapshots go last even when the breakdown counts them as code or test fixtures.
  if (/(?:^|\/)(?:__snapshots__|dist|build|vendor)\/|\.snap$/u.test(path)) return 2;
  const kind = classifyChangedFile(path);
  if (kind === "generated") return 2;
  return kind === "tests" || kind === "mocks" ? 1 : 0;
}

/** Keeps each directory's files together, in the order each entry first appears. */
function groupByDirectory<F>(files: ReadonlyArray<F>, pathOf: (file: F) => string, depth = 0): F[] {
  const groups = new Map<string, F[]>();
  for (const file of files) {
    const segments = pathOf(file).split("/");
    const key = `${segments[depth]}${segments.length > depth + 1 ? "/" : ""}`;
    const group = groups.get(key);
    if (group) group.push(file);
    else groups.set(key, [file]);
  }
  return [...groups].flatMap(([key, group]) =>
    key.endsWith("/") ? groupByDirectory(group, pathOf, depth + 1) : group,
  );
}

/**
 * Review order shared by every client: source, then tests, then generated files, each by path, with
 * every directory kept together so the list matches a file tree. It reads paths only, never imports.
 */
export function orderDiffFilesForReview<F>(
  files: ReadonlyArray<F>,
  pathOf: (file: F) => string,
): ReadonlyArray<F> {
  const ranked = files.map((file) => {
    const path = pathOf(file);
    return { file, path, tier: reviewTier(path) };
  });
  const bases = ranked.filter(({ path, tier }) => tier === 0 && isFlutterLocalizationBase(path));
  if (bases.length > 0) {
    const generated = generatedFlutterLocalizationBases(
      bases.map(({ path }) => path),
      ranked.map(({ path }) => path),
    );
    for (const base of bases) if (generated.has(base.path)) base.tier = 2;
  }
  ranked.sort((left, right) => left.tier - right.tier || left.path.localeCompare(right.path));
  return groupByDirectory(
    ranked.map(({ file }) => file),
    pathOf,
  );
}

/**
 * Review order for a diff that arrives in pages. Each page is ordered by itself, so the files of a
 * later page land below the ones already on screen instead of moving them. A folder can therefore
 * come up again on a later page.
 */
export function orderDiffPagesForReview<F>(
  pages: ReadonlyArray<ReadonlyArray<F>>,
  pathOf: (file: F) => string,
): ReadonlyArray<F> {
  return pages.flatMap((files) => orderDiffFilesForReview(files, pathOf));
}
