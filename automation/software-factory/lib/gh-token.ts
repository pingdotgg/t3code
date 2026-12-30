// Prints a fresh 1-hour GitHub App installation token for the factory's agents:
//   export GH_TOKEN="$(node <this file>)"
// Agents run it before each batch of `gh` or `git push` commands, so a long agent turn never
// holds an expired token, and no token is ever written into a brief or a journal.
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- a plain Node CLI, run by path.
import * as NodeFSP from "node:fs/promises";

import { appSettings, installationToken } from "./github-app.ts";

const settings = appSettings(process.env);
if (settings === null) {
  process.stderr.write(
    "SOFTWARE_FACTORY_GITHUB_APP_ID and SOFTWARE_FACTORY_GITHUB_APP_KEY_FILE are not set; use the ambient gh login.\n",
  );
  process.exit(2);
}
const token = await installationToken({
  settings,
  privateKeyPem: await NodeFSP.readFile(settings.keyFile, "utf8"),
  repository: process.argv[2] ?? "Truly-Free-Inc/t3code",
  nowSeconds: Math.floor(Date.now() / 1000),
  fetch,
});
process.stdout.write(token);
