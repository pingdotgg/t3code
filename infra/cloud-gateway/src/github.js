// GitHub, on the user's behalf. Machines hold no GitHub login: git and gh inside them come through here with the slot's own lease,
// so a replaced machine loses access at once, and a thread can write only to its own project's repository.
import { ANON } from "./boat.js";
const bad = (operation, detail, tag = "SourceControlRepositoryError") =>
  Object.assign(new Error(detail), { typed: { _tag: tag, provider: "github", operation, detail } });
const some = (value) => ({ _tag: "Some", value }),
  none = { _tag: "None" };
const info = (r) => ({
  provider: "github",
  nameWithOwner: r.full_name,
  url: r.clone_url,
  sshUrl: r.ssh_url,
});
/** The changes gh may ask GraphQL for. Anything else that writes is refused. */
const MUTATIONS = new Set(
  "createPullRequest updatePullRequest closePullRequest reopenPullRequest mergePullRequest markPullRequestReadyForReview convertPullRequestToDraft enablePullRequestAutoMerge disablePullRequestAutoMerge addComment updateIssueComment addPullRequestReview submitPullRequestReview addPullRequestReviewThread addPullRequestReviewThreadReply resolveReviewThread unresolveReviewThread requestReviews addLabelsToLabelable removeLabelsFromLabelable addReaction removeReaction createIssue updateIssue closeIssue reopenIssue".split(
    " ",
  ),
);

export const GitHub = {
  async gh(path, init = {}) {
    const t = await this.secret("github");
    if (!t) throw bad("request", "Connect GitHub first.");
    return fetch(`https://api.github.com${path}`, {
      ...init,
      headers: {
        accept: "application/vnd.github+json",
        "x-github-api-version": "2022-11-28",
        ...init.headers,
        authorization: `Bearer ${t}`,
        "user-agent": ANON,
      },
    });
  },
  /** Every repository the user can reach, most recently pushed first. Remembered for a few minutes, so typing filters at once. */
  async repos() {
    if (this.repoCache && Date.now() - this.repoCache.at < 180_000) return this.repoCache;
    const page = (n) =>
      this.gh(
        `/user/repos?per_page=100&sort=pushed&affiliation=owner,collaborator,organization_member&page=${n}`,
      ).then(async (r) => {
        if (!r.ok)
          throw bad(
            "list",
            r.status === 401
              ? "GitHub no longer accepts this sign-in. Connect it again."
              : "GitHub did not answer. Try again.",
          );
        return r.json();
      });
    const [first, orgs] = await Promise.all([
        page(1),
        this.gh("/user/orgs?per_page=100").then((r) => (r.ok ? r.json() : [])),
      ]),
      rest = first.length === 100 ? (await Promise.all([2, 3, 4, 5].map(page))).flat() : [];
    return (this.repoCache = {
      at: Date.now(),
      list: [...first, ...rest].map((r) => ({
        ...info(r),
        description: r.description?.slice(0, 300) ?? null,
        isPrivate: r.private,
        updatedAt: r.pushed_at ?? null,
      })),
      owners: [
        { login: this.get("github").login, kind: "user" },
        ...orgs.map((o) => ({ login: o.login, kind: "organization" })),
      ],
    });
  },
  async sourceControl(tag, p) {
    if (tag === "server.discoverSourceControl") {
      const g = this.connected("github") ? this.get("github") : null,
        item = {
          status: "available",
          version: none,
          installHint: "Included in T3 Cloud.",
          detail: none,
        };
      return {
        versionControlSystems: [{ kind: "git", implemented: true, label: "Git", ...item }],
        sourceControlProviders: [
          {
            kind: "github",
            label: "GitHub",
            ...item,
            auth: g
              ? {
                  status: "authenticated",
                  account: some(g.login),
                  host: some("github.com"),
                  detail: none,
                  accounts: [
                    { host: "github.com", account: g.login, active: true, authenticated: true },
                  ],
                }
              : {
                  status: "unauthenticated",
                  account: none,
                  host: some("github.com"),
                  detail: some("Connect GitHub in T3 Cloud's settings."),
                },
          },
        ],
      };
    }
    if (tag === "sourceControl.listRepositories") {
      const { list, owners } = await this.repos(),
        q = (p.query ?? "")
          .trim()
          .toLowerCase()
          .replace(/^https?:\/\/github\.com\//, "")
          .replace(/\.git$/, ""),
        words = q.split(/\s+/).filter(Boolean);
      return {
        repositories: list
          .filter((r) =>
            words.every((w) =>
              `${r.nameWithOwner} ${r.description ?? ""}`.toLowerCase().includes(w),
            ),
          )
          .sort((a, b) =>
            q
              ? b.nameWithOwner.toLowerCase().includes(q) -
                a.nameWithOwner.toLowerCase().includes(q)
              : 0,
          )
          .slice(0, 100),
        owners,
      };
    }
    if (tag === "sourceControl.lookupRepository") {
      const name = p.repository
        .trim()
        .replace(/^(https?:\/\/github\.com\/|git@github\.com:)/, "")
        .replace(/\.git$|\/$/g, "");
      if (!/^[\w.-]+\/[\w.-]+$/.test(name)) throw bad("lookup", "Write it as owner/repository.");
      const r = await this.gh(`/repos/${name}`);
      if (!r.ok)
        throw bad(
          "lookup",
          r.status === 404
            ? `There is no repository ${name} that you can open.`
            : "GitHub did not answer. Try again.",
        );
      return info(await r.json());
    }
    if (tag === "sourceControl.publishHost") return { host: "github.com" };
    if (tag === "sourceControl.publishRepository") {
      const me = this.get("github")?.login,
        [owner, name] = p.repository.includes("/") ? p.repository.split("/") : [me, p.repository],
        pr = this.q("select id, title, repo from projects").find(
          (x) => this.projectRow(x.id).workspaceRoot === p.cwd,
        );
      if (!pr) throw bad("publish", "That project is not in the cloud.");
      if (pr.repo) throw bad("publish", "That project already has a repository.");
      const r = await this.gh(
          owner.toLowerCase() === me?.toLowerCase() ? "/user/repos" : `/orgs/${owner}/repos`,
          {
            method: "POST",
            body: JSON.stringify({ name, private: p.visibility !== "public", auto_init: true }),
          },
        ),
        d = await r.json().catch(() => ({}));
      if (!r.ok)
        throw bad(
          "publish",
          r.status === 422 && /already exists/.test(JSON.stringify(d))
            ? `${owner} already has a repository called ${name}.`
            : r.status === 403 || r.status === 404
              ? `You can't create repositories in ${owner}.`
              : `GitHub said: ${d.message ?? r.status}`,
        );
      const row = this.projectRow(pr.id),
        i = { ...info(d) };
      this.saveProject({ ...row, repositoryIdentity: this.identity(d.clone_url) }, d.clone_url);
      this.repoCache = null;
      this.log("repository created", d.full_name);
      this.ctx.waitUntil(this.headStart(pr.id));
      return {
        repository: i,
        remoteName: "origin",
        remoteUrl: d.clone_url,
        branch: d.default_branch ?? "main",
        status: "pushed",
      };
    }
    return undefined;
  },

  // ---------- for machines ----------
  slotRepo(slot) {
    const r = this.q(
      "select p.repo from slots s join projects p on p.id=s.project where s.name=?",
      slot,
    )[0]?.repo;
    return r ? (/github\.com[/:](.+?)(?:\.git)?$/.exec(r)?.[1]?.toLowerCase() ?? null) : null;
  },
  /** The front door asks: may this machine do this with git, and with which login? Git itself then streams past us. */
  async gitLogin(slot, epoch, repo, write) {
    const s = this.slot(slot);
    if (!s || s.epoch !== epoch) return { status: 403, why: "This machine was replaced." };
    if (write && this.slotRepo(slot) !== repo.toLowerCase())
      return {
        status: 403,
        why: `This thread may push only to ${this.slotRepo(slot) ?? "its own project's repository, and it has none"}.`,
      };
    const t = await this.secret("github");
    return t
      ? { login: `Basic ${btoa(`x-access-token:${t}`)}` }
      : { status: 401, why: "Connect GitHub in T3 Cloud's settings." };
  },
  async githubApi(slot, epoch, { method, path, body, headers }) {
    const no = (status, message) => ({
        status,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ message }),
      }),
      s = this.slot(slot);
    if (!s || s.epoch !== epoch) return no(403, "This machine was replaced.");
    const mine = this.slotRepo(slot),
      clean = path.split("?")[0].replace(/^\/api\/v3/, "");
    if (clean === "/graphql") {
      const q = JSON.parse(body || "{}").query ?? "";
      if (/\bmutation\b/.test(q)) {
        const names = [...q.matchAll(/(\w+)\s*\(\s*input\s*:/g)].map((m) => m[1]);
        if (!names.length || names.some((n) => !MUTATIONS.has(n)))
          return no(403, "T3 Cloud does not let a thread make this change on GitHub.");
      }
    } else if (!["GET", "HEAD"].includes(method)) {
      const own = mine && clean.toLowerCase().startsWith(`/repos/${mine}/`),
        rest = own ? clean.slice(`/repos/${mine}/`.length) : "";
      if (
        !own ||
        /^(transfer|collaborators|keys|hooks|environments|actions\/(secrets|variables|permissions)|dependabot|rulesets|branches\/[^/]+\/protection|invitations)/.test(
          rest,
        )
      )
        return no(
          403,
          `T3 Cloud lets this thread change only ${mine ?? "its own project's repository"}, and not its access settings.`,
        );
    }
    const r = await this.gh(path.replace(/^\/api\/v3/, ""), {
      method,
      headers: Object.fromEntries(
        Object.entries(headers ?? {}).filter(([k]) =>
          ["accept", "content-type", "if-none-match", "graphql-features"].includes(k),
        ),
      ),
      ...(body && !["GET", "HEAD"].includes(method) ? { body } : {}),
    }).catch((e) => ({ failed: e }));
    if (r.failed) return no(401, r.failed.message);
    return {
      status: r.status,
      headers: Object.fromEntries(
        [...r.headers].filter(([k]) =>
          [
            "content-type",
            "link",
            "etag",
            "location",
            "x-ratelimit-remaining",
            "x-oauth-scopes",
            "x-accepted-oauth-scopes",
          ].includes(k),
        ),
      ),
      body: await r.text(),
    };
  },
};
