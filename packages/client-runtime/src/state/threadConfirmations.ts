import { type M, msg, part, plural } from "gt-i18n";

export interface ThreadConfirmation {
  readonly title: string;
  readonly message: string;
  readonly confirmText: string;
}

/** What the mobile apps ask before unpinning, when Unpin confirmation is on. */
export function unpinConfirmation(
  threads: ReadonlyArray<{ readonly title: string }>,
  resolve: M,
): ThreadConfirmation {
  const count = threads.length;
  const only = count === 1 ? threads[0] : undefined;
  return {
    title: only
      ? resolve(msg("Unpin thread?"))
      : resolve(
          msg`${plural(
            { count },
            { one: part`Unpin ${{ count }} thread?`, other: part`Unpin ${{ count }} threads?` },
          )}`,
        ),
    message: only
      ? resolve(msg`“${{ title: only.title }}” will move out of your pinned section.`)
      : resolve(msg("This will move these threads out of your pinned section.")),
    confirmText: resolve(msg({ context: "verb, thread action" })`Unpin`),
  };
}

/** What the mobile apps ask before archiving, when Archive confirmation is on. */
export function archiveConfirmation(
  threads: ReadonlyArray<{ readonly title: string }>,
  resolve: M,
): ThreadConfirmation {
  const count = threads.length;
  const only = count === 1 ? threads[0] : undefined;
  return {
    title: only
      ? resolve(msg("Archive thread?"))
      : resolve(
          msg`${plural(
            { count },
            {
              one: part`Archive ${{ count }} thread?`,
              other: part`Archive ${{ count }} threads?`,
            },
          )}`,
        ),
    message: only
      ? resolve(msg`“${{ title: only.title }}” will move to Settings → Archive.`)
      : resolve(msg("These threads will move to Settings → Archive.")),
    confirmText: resolve(msg({ context: "verb, confirms archiving threads" })`Archive`),
  };
}
