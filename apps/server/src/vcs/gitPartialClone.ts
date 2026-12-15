import { gitBool } from "./checkpointCaptureIndex.ts";

export const partialCloneConfig = (gitCommonDir: string) => ({
  args: [
    `--git-dir=${gitCommonDir}`,
    "config",
    "-z",
    "--get-regexp",
    "^(extensions\\.partialclone|remote\\..+\\.promisor)$",
  ],
  allowNonZeroExit: true,
  env: { GIT_CONFIG: undefined },
});

export const isPartialCloneConfig = (stdout: string) =>
  stdout.split("\0").some((record) => {
    const newline = record.indexOf("\n");
    const key = newline === -1 ? record : record.slice(0, newline);
    const value = newline === -1 ? null : record.slice(newline + 1);
    return key === "extensions.partialclone" ? Boolean(value) : key !== "" && gitBool(value);
  });
