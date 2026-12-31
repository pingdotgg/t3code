/**
 * The unit of a statfs result's block counts. `bsize` is the preferred transfer size, which shared
 * folders and network mounts can report larger. Node's types omit `frsize`, and it can be missing or 0.
 */
export const fileSystemBlockSize = <T extends number | bigint>(stats: {
  readonly bsize: T;
  readonly frsize?: T;
}): T => stats.frsize || stats.bsize;
