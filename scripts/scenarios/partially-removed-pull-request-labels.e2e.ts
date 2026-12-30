import { writeFakeCli } from "@dume/provider-testing/fakeCli";
import { expect } from "e2e";

import { DUME_HOME } from "../e2e.config.ts";
import { run } from "./shell.ts";
import { makeState, runPromise, test, WEB } from "./dume.ts";

const HOST = "forgejo.scenario.invalid";

const forgejoCli = String.raw`
import { existsSync, writeFileSync } from "node:fs";

const host = "${HOST}";
const args = process.argv.slice(2);
const user = { login: "scenario-user" };
if (args[0] === "auth") {
  console.log(JSON.stringify([{ host: "https://" + host, user: user.login, active: true }]));
  process.exit(0);
}
if (args[0] !== "api") process.exit(0);
const url = new URL(args.at(-1));
const method = args[args.indexOf("--method") + 1];
const send = (body, status = 200) => {
  console.error("HTTP/1.1 " + status);
  console.error("Link: <" + url.href + ">; rel=last");
  console.log(JSON.stringify(body));
  process.exit(status < 300 ? 0 : 1);
};
const base = "/api/v1/repos/demo/labels";
const removed = process.env.FIRST_LABEL_REMOVED;
const labels = [{ id: 1, name: "documentation", color: "aabbcc" },
  { id: 2, name: "needs review", color: "bbaacc" }];
const repo = { full_name: "demo/labels", permissions: { push: true, admin: true } };
const date = "2026-10-01T00:00:00Z";
const branch = { ref: "main", sha: "a".repeat(40), repo };
const pull = {
  number: 1, title: "Document the release", body: "Release notes",
  html_url: "https://" + host + "/demo/labels/pulls/1", user, state: "open", merged: false,
  head: { ...branch, ref: "feature" }, base: branch, created_at: date, updated_at: date,
  closed_at: null, merged_at: null, labels: existsSync(removed) ? labels.slice(1) : labels,
};
if (method === "DELETE" && url.pathname === base + "/issues/1/labels/1") {
  writeFileSync(removed, "");
  send(null, 204);
}
if (method === "DELETE" && url.pathname === base + "/issues/1/labels/2") {
  if (!existsSync(removed)) throw new Error("The first deletion did not reach the host");
  send({ message: "Temporarily unavailable" }, 503);
}
switch (url.pathname) {
  case "/api/v1/user": send(user); break;
  case base: send(repo); break;
  case base + "/pulls": send([pull]); break;
  case base + "/pulls/1": send(pull); break;
  case base + "/labels": send(labels); break;
  case base + "/branches/main": send({}); break;
  default: send([]);
}
`;

test(
  "A partially successful label removal shows the labels still on the pull request",
  WEB,
  async ({ dume, app, screen }) => {
    const seed = await dume.project("Label fixture");
    // The server and its home outlive one attempt, so this attempt's files sit by its seed.
    const repository = `${seed}/../labels`;
    writeFakeCli({
      directory: `${DUME_HOME}/bin`,
      name: "gt",
      source: forgejoCli,
      env: { FIRST_LABEL_REMOVED: `${seed}/../first-label-removed` },
    });
    await runPromise(run("git", ["clone", "--quiet", seed, repository]));
    await runPromise(
      run("git", ["remote", "set-url", "origin", `https://${HOST}/demo/labels.git`], {
        cwd: repository,
      }),
    );
    const added = await runPromise(makeState(DUME_HOME).cli(["project", "add", repository]));
    const id = /Added project (\S+) /.exec(added.stdout)?.[1];
    if (!id) throw new Error("The fixture project was not added.");
    dume.trackProject(id);
    await dume.open("/pull-requests");
    await screen.getByText("Document the release", { exact: true }).tap();
    const picker = screen.getByRole("combobox", "Change labels");
    await picker.tap();
    await screen.getByRole("option", "documentation Applied").tap();
    await screen.getByRole("option", "needs review Applied").tap();
    await screen.getByPlaceholder("Search labels").press("Escape");
    await screen.getByText(/Could not take .* off/).waitFor();
    const detail = screen.getByRole("region", "Workspace panel: #1");
    try {
      await expect(detail.getByText("documentation", { exact: true })).not.toBeVisible();
      await expect(detail.getByText("needs review", { exact: true })).toBeVisible();
    } finally {
      await app.screenshot("labels-after-partial-removal");
    }
  },
);
