// A project's folder before any machine is involved, for new drafts and pickers: branch, files and settings come straight from GitHub.
// Every thread has an address of its own (/cloud/project@thread), so no thread ever shows another one's branch or changes.
const iso = () => new Date().toISOString(),
  key = (id) => id.replace(/[^\w-]/g, "").slice(-12);
export const Repo = {
  threadPath(id, project) {
    const r = project && this.projectRow(project);
    return r ? `${r.workspaceRoot}@${key(id)}` : null;
  },
  /** {project, thread} for an address, whichever kind it is. */
  whose(cwd) {
    if (!cwd?.startsWith?.("/cloud/")) return null;
    const [, root, k] = /^(\/cloud\/[^/@]+)(?:@([\w-]+))?/.exec(cwd) ?? [];
    if (!root) return null;
    const project = this.q("select id, repo, row from projects").find((x) => {
      const r = JSON.parse(x.row).workspaceRoot;
      return r === root || (!k && (cwd === r || cwd.startsWith(`${r}/`)));
    });
    if (!project) return null;
    return {
      project,
      thread: k
        ? (this.q(
            "select id, slot, project from threads where project=? and row is not null",
            project.id,
          ).find((t) => key(t.id) === k) ?? null)
        : undefined,
    };
  },
  async repoFacts(name) {
    this.facts ??= new Map();
    const f = this.facts.get(name);
    if (f && Date.now() - f.at < 60_000) return f;
    const r = await this.gh(`/repos/${name}`)
        .then((x) => (x.ok ? x.json() : null))
        .catch(() => null),
      n = { at: Date.now(), branch: r?.default_branch ?? f?.branch ?? "main" };
    this.facts.set(name, n);
    return n;
  },
  async tree(name) {
    const f = await this.repoFacts(name);
    if (f.files) return f.files;
    const r = await this.gh(`/repos/${name}/git/trees/${encodeURIComponent(f.branch)}?recursive=1`)
      .then((x) => (x.ok ? x.json() : null))
      .catch(() => null);
    return (f.files = (r?.tree ?? [])
      .filter((e) => e.type !== "commit")
      .map((e) => ({ path: e.path, kind: e.type === "tree" ? "directory" : "file" })));
  },
  /** Answers for the bare project folder. Undefined: this needs a real checkout. */
  async bare(tag, p, project) {
    const name = /github\.com[/:](.+?)(?:\.git)?$/.exec(project.repo ?? "")?.[1],
      branch =
        name && /^(subscribeVcs|vcs\.refresh)/.test(tag)
          ? (await this.repoFacts(name)).branch
          : null;
    const local = {
        isRepo: !!name,
        ...(name
          ? {
              sourceControlProvider: {
                kind: "github",
                name: "GitHub",
                baseUrl: "https://github.com",
              },
            }
          : {}),
        hasPrimaryRemote: !!name,
        isDefaultRef: !!name,
        refName: branch,
        hasWorkingTreeChanges: false,
        workingTree: { files: [], insertions: 0, deletions: 0 },
      },
      remote = { hasUpstream: !!name, aheadCount: 0, behindCount: 0, pr: null };
    if (tag === "subscribeVcsStatus")
      return { chunk: { _tag: "snapshot", local, remote: name ? remote : null } };
    if (tag === "subscribeVcsBranch") return { chunk: { refName: branch, isRepo: !!name } };
    if (tag === "vcs.refreshStatus") return { value: { ...local, ...remote } };
    if (tag === "vcs.refreshBranch") return { value: { refName: branch, isRepo: !!name } };
    if (tag === "vcs.listRefs") return { value: await this.branches(p.cwd, p.query) };
    if (tag === "review.getDiffPreview")
      return { value: { cwd: p.cwd, generatedAt: iso(), sources: [] } };
    if (tag === "projects.listEntries" || tag === "projects.searchEntries") {
      const q = (p.query ?? "").toLowerCase(),
        all = name ? await this.tree(name) : [],
        hit = all
          .filter(
            (e) =>
              (!p.kind || e.kind === p.kind) &&
              (!p.imageOnly || /\.(png|jpe?g|gif|webp|svg)$/i.test(e.path)) &&
              e.path.toLowerCase().includes(q),
          )
          .sort((a, b) =>
            q
              ? b.path.split("/").at(-1).toLowerCase().startsWith(q) -
                  a.path.split("/").at(-1).toLowerCase().startsWith(q) ||
                a.path.length - b.path.length
              : 0,
          ),
        n = p.limit ?? 20_000;
      return { value: { entries: hit.slice(0, n), truncated: hit.length > n } };
    }
    if (tag === "projects.readFile") {
      const none = {
        relativePath: p.relativePath,
        contents: "",
        byteLength: 0,
        truncated: false,
        exists: false,
      };
      if (!name) return p.allowMissing ? { value: none } : undefined;
      const r = await this.gh(
        `/repos/${name}/contents/${p.relativePath.split("/").map(encodeURIComponent).join("/")}`,
        { headers: { accept: "application/vnd.github.raw+json" } },
      );
      if (!r.ok) return p.allowMissing ? { value: none } : undefined;
      const text = await r.text();
      return {
        value: {
          relativePath: p.relativePath,
          contents: text.slice(0, 1_000_000),
          byteLength: new TextEncoder().encode(text).length,
          truncated: text.length > 1_000_000,
        },
      };
    }
    return undefined;
  },
  /** Everything said, across all threads, with every machine off. Apps match titles themselves. */
  searchThreads(p) {
    const words = p.query.toLowerCase().split(/\s+/).filter(Boolean),
      out = [],
      has = (s) => {
        const l = s.toLowerCase();
        return words.every((w) => l.includes(w));
      };
    for (const t of p.titlesOnly
      ? []
      : this.q("select id, project from threads where row is not null")) {
      if (out.length >= (p.limit ?? 30)) break;
      if (p.projectIds && !p.projectIds.includes(t.project)) continue;
      const said = this.said(t.id).filter((m) => has(m.text ?? "")),
        m = said.at(-1);
      if (!m) continue;
      const at = Math.max(0, m.text.toLowerCase().indexOf(words[0]) - 60);
      out.push({
        threadId: t.id,
        projectId: t.project,
        source: m.role === "user" ? "user" : "assistant",
        snippet: m.text.slice(at, at + 200).replace(/\s+/g, " "),
        messageCreatedAt: m.createdAt,
        quality: 0.8,
        hits: said.length,
        messageId: m.id,
      });
    }
    return { matches: out };
  },
  said(thread) {
    const h = this.history(thread) ?? [],
      all = new Map((h[0]?.projection?.messages ?? []).map((m) => [m.id, m]));
    for (const e of h)
      if (e.kind === "event" && e.event?.type === "message.updated")
        all.set(e.event.payload.id, e.event.payload);
    return [...all.values()];
  },
};
