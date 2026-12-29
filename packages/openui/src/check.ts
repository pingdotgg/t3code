import { createParser } from "@openuidev/lang-core";

import { hubOpenUiPromptLibrary } from "./library.ts";

const parser = createParser(hubOpenUiPromptLibrary.toJSONSchema());

/** What is wrong with an OpenUI program against the Hub library; empty when it parses cleanly. */
export const hubOpenUiProgramProblems = (program: string): ReadonlyArray<string> => {
  const { root, meta } = parser.parse(program);
  return [
    ...(root === null ? ["no root"] : []),
    ...(meta.incomplete ? ["incomplete"] : []),
    ...meta.errors.map((error) => `${error.code} in ${error.component || "program"}`),
    ...meta.unresolved.map((name) => `${name} is used but never defined`),
    ...meta.orphaned.map((name) => `${name} is defined but never used`),
  ];
};
