#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console -- A one-shot CI check; synchronous Node APIs keep it small.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { findUpstreamBrandLeaks } from "@t3tools/shared/installIdentity";

/**
 * Fails when built output still names T3 Code or T3 Connect, links to upstream's site, or shows
 * this fork's former name, so neither a nightly upstream sync nor old copy brings them back
 * unnoticed. The fork's builds rename upstream's names through `brandText`; a hit here means a
 * string reached the bundle another way.
 */

const DEFAULT_OUTPUTS = ["apps/web/dist", "apps/server/dist", "apps/desktop/dist-electron"];
const SHIPPED_FILE = /\.(?:[cm]?js|html|json|webmanifest|css|svg|txt)$/;

export interface BrandLeak {
  readonly file: string;
  readonly line: number;
  readonly match: string;
}

function* shippedFiles(dir: string): Generator<string> {
  for (const entry of NodeFS.readdirSync(dir, { withFileTypes: true })) {
    const path = NodePath.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== "node_modules") yield* shippedFiles(path);
    } else if (SHIPPED_FILE.test(entry.name)) {
      yield path;
    }
  }
}

export function scanBrandLeaks(outputs: ReadonlyArray<string>): BrandLeak[] {
  const leaks: BrandLeak[] = [];
  for (const output of outputs) {
    if (!NodeFS.existsSync(output)) {
      throw new Error(`${output} does not exist. Build it first.`);
    }
    for (const file of shippedFiles(output)) {
      // Bundles that emit ASCII only write the attribution's dash as an escape.
      const text = NodeFS.readFileSync(file, "utf8").replaceAll("\\u2014", "—");
      for (const leak of findUpstreamBrandLeaks(text)) {
        const line = text.slice(0, leak.index).split("\n").length;
        leaks.push({ file, line, match: leak.match });
      }
    }
  }
  return leaks;
}

if (import.meta.main) {
  const outputs = process.argv.slice(2);
  const leaks = scanBrandLeaks(outputs.length > 0 ? outputs : DEFAULT_OUTPUTS);
  for (const leak of leaks) {
    console.error(`${leak.file}:${leak.line}: ${leak.match}`);
  }
  if (leaks.length > 0) {
    console.error(
      `\n${leaks.length} upstream or former brand references reached the build. Write The Hub in this fork's copy, route upstream's copy through brandText (packages/shared/src/installIdentity.ts), hide the link, or, for a functional endpoint, allow it there with a reason.`,
    );
    process.exit(1);
  }
  console.log("No upstream or former branding in the build output.");
}
