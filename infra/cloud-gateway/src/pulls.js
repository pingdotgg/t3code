// Pull requests with no machine: the list, its counts and its filters come straight from GitHub, across every project.
// Anything about one pull request (its page, checks, comments, merging) is answered by T3 on a machine that has that project.
const FIELDS = `fragment P on PullRequest { number title url isDraft state createdAt updatedAt headRefName baseRefName additions deletions mergeable reviewDecision author { __typename login avatarUrl ... on User { name } } labels(first: 20) { nodes { name color description } } repository { nameWithOwner isPrivate } reviewRequests(first: 20) { nodes { requestedReviewer { ... on User { login } } } } commits(last: 1) { nodes { commit { statusCheckRollup { state } } } } }`;
const low = (s) => s?.toLowerCase(),
  quoted = (s) => `"${String(s).replace(/["\\]/g, "")}"`,
  repoOf = (url) => /github\.com[/:](.+?)(?:\.git)?$/.exec(url ?? "")?.[1];
const wrong = (operation, detail) =>
  Object.assign(new Error(detail), {
    typed: { _tag: "PullRequestOperationError", operation, detail },
  });
export const Pulls = {
  async graph(operation, query, variables = {}) {
    const r = await this.gh("/graphql", {
        method: "POST",
        body: JSON.stringify({ query, variables }),
      }),
      d = await r.json().catch(() => ({}));
    if (r.status === 401)
      throw wrong(operation, "GitHub no longer accepts this sign-in. Connect it again.");
    if (!r.ok || !d.data) throw wrong(operation, "GitHub did not answer. Try again.");
    return d.data;
  },
  /** One project per repository, so a repository opened twice is not listed twice. */
  pullProjects(p) {
    const want = p.projectIds ?? (p.projectId ? [p.projectId] : null),
      seen = new Set(),
      out = [];
    for (const r of this.q("select id, title, repo from projects")) {
      const repo = repoOf(r.repo);
      if (
        !repo ||
        (want && !want.includes(r.id)) ||
        (p.host && p.host !== "github.com") ||
        seen.has(low(repo))
      )
        continue;
      seen.add(low(repo));
      out.push({ id: r.id, title: r.title, repo });
    }
    return out;
  },
  pullRow(x, projects, me) {
    const pr = projects.find((y) => low(y.repo) === low(x.repository.nameWithOwner));
    if (!pr) return null;
    const roll = x.commits.nodes[0]?.commit.statusCheckRollup?.state,
      review = {
        APPROVED: "approved",
        CHANGES_REQUESTED: "changes-requested",
        REVIEW_REQUIRED: "review-required",
      }[x.reviewDecision];
    return {
      viewer: me,
      provider: "github",
      host: "github.com",
      projectId: pr.id,
      projectTitle: pr.title,
      repository: x.repository.nameWithOwner,
      number: x.number,
      title: x.title.trim() || `#${x.number}`,
      url: x.url,
      author: x.author
        ? {
            login: x.author.login,
            name: x.author.name ?? null,
            avatarUrl: x.author.avatarUrl ?? null,
            isBot: x.author.__typename === "Bot",
          }
        : null,
      headBranch: x.headRefName,
      baseBranch: x.baseRefName,
      state: low(x.state),
      isDraft: x.isDraft,
      mergeability:
        { MERGEABLE: "mergeable", CONFLICTING: "conflicting" }[x.mergeable] ?? "unknown",
      additions: x.additions,
      deletions: x.deletions,
      createdAt: x.createdAt,
      updatedAt: x.updatedAt,
      observedAt: Date.now(),
      viewerReviewRequested: x.reviewRequests.nodes.some(
        (n) => low(n.requestedReviewer?.login) === low(me),
      ),
      labels: x.labels.nodes.map((l) => ({
        name: l.name,
        color: l.color ?? null,
        description: l.description ?? null,
      })),
      ...(review ? { reviewDecision: review } : {}),
      ...(roll
        ? {
            checksState:
              { SUCCESS: "passing", FAILURE: "failing", ERROR: "failing" }[roll] ?? "pending",
          }
        : {}),
      visibility: x.repository.isPrivate ? "private" : "public",
    };
  },
  async pullList(p) {
    const projects = this.pullProjects(p),
      me = this.get("github")?.login,
      all = this.pullProjects({}),
      base = {
        viewers: me ? { "github.com": me } : {},
        providers: all.length
          ? [
              {
                host: "github.com",
                kind: "github",
                searchesOnHost: true,
                projectCount: all.length,
                projectIds: all.map((x) => x.id),
                configured: !!me,
                detail: me ? null : "Connect GitHub in T3 Cloud's settings.",
              },
            ]
          : [],
        entries: [],
        errors: [],
        truncated: false,
        nextCursors: {},
      };
    if (!me || !projects.length) return base;
    const f = p.filters ?? {},
      first = Math.min(p.limit ?? 50, 100),
      plain =
        !p.query &&
        (p.involvement ?? "all") === "all" &&
        !Object.keys(f).length &&
        projects.length <= 20;
    let entries = [];
    const next = {};
    if (plain) {
      // asked repository by repository: a pull request opened a second ago is already there, which GitHub's search cannot promise
      const states = p.state === "all" ? "[OPEN, CLOSED, MERGED]" : `[${p.state.toUpperCase()}]`,
        ask = projects.filter((x) => !p.cursors || p.cursors[`github.com/${low(x.repo)}`]);
      if (!ask.length) return base;
      const d = await this.graph(
        "list",
        `query { ${ask
          .map((x, i) => {
            const [o, n] = x.repo.split("/"),
              c = p.cursors?.[`github.com/${low(x.repo)}`];
            return `r${i}: repository(owner: ${JSON.stringify(o)}, name: ${JSON.stringify(n)}) { pullRequests(first: ${first}, states: ${states}, orderBy: { field: UPDATED_AT, direction: DESC }${c ? `, after: ${JSON.stringify(c)}` : ""}) { nodes { ...P } pageInfo { hasNextPage endCursor } } }`;
          })
          .join(" ")} } ${FIELDS}`,
      );
      ask.forEach((x, i) => {
        const r = d[`r${i}`];
        if (!r)
          return void base.errors.push({
            projectId: x.id,
            projectTitle: x.title,
            message: `You can't open ${x.repo} on GitHub.`,
          });
        entries.push(...r.pullRequests.nodes);
        if (r.pullRequests.pageInfo.hasNextPage)
          next[`github.com/${low(x.repo)}`] = r.pullRequests.pageInfo.endCursor;
      });
    } else {
      const q = [
        "is:pr",
        ...projects.map((x) => `repo:${x.repo}`),
        { open: "is:open", closed: "is:closed is:unmerged", merged: "is:merged" }[p.state],
        { reviewing: "review-requested:@me", authored: "author:@me" }[p.involvement],
        { only: "draft:true", hide: "draft:false" }[f.draft],
        {
          approved: "review:approved",
          "changes-requested": "review:changes_requested",
          "review-required": "review:required",
          none: "review:none",
        }[f.review],
        { passing: "status:success", failing: "status:failure" }[f.checks],
        ...(f.labels ?? []).map((g) => `label:${g.map(quoted).join(",")}`),
        ...(f.excludedLabels ?? []).map((l) => `-label:${quoted(l)}`),
        f.author && `author:${f.author}`,
        p.query,
        "sort:updated-desc",
      ]
        .filter(Boolean)
        .join(" ");
      const d = await this.graph(
        "list",
        `query($q: String!, $n: Int!, $c: String) { search(type: ISSUE, query: $q, first: $n, after: $c) { nodes { ...P } pageInfo { hasNextPage endCursor } } } ${FIELDS}`,
        { q, n: first, c: p.cursors?.["github.com"] ?? null },
      );
      entries = d.search.nodes.filter((x) => x?.number);
      if (d.search.pageInfo.hasNextPage) next["github.com"] = d.search.pageInfo.endCursor;
    }
    return {
      ...base,
      entries: entries
        .map((x) => this.pullRow(x, projects, me))
        .filter(Boolean)
        .sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1)),
      truncated: Object.keys(next).length > 0,
      nextCursors: next,
    };
  },
  async pullStats(p) {
    if (!p.refs.length) return { stats: [] };
    const d = await this.graph(
      "listStats",
      `query { ${p.refs
        .slice(0, 100)
        .map((r, i) => {
          const [o, n] = r.repository.split("/");
          return `r${i}: repository(owner: ${JSON.stringify(o)}, name: ${JSON.stringify(n)}) { pullRequest(number: ${Number(r.number)}) { additions deletions } }`;
        })
        .join(" ")} }`,
    );
    return {
      stats: p.refs.slice(0, 100).flatMap((r, i) => {
        const x = d[`r${i}`]?.pullRequest;
        return x
          ? [
              {
                projectId: r.projectId,
                host: "github.com",
                repository: r.repository,
                number: r.number,
                additions: x.additions,
                deletions: x.deletions,
              },
            ]
          : [];
      }),
    };
  },
  async pullOptions(p) {
    const projects = this.pullProjects(p).slice(0, 10),
      q = low(p.query ?? ""),
      out = { labels: [], authors: [], references: [], truncated: false },
      uniq = (l, k) => [...new Map(l.map((x) => [low(x[k]), x])).values()],
      hit = (s) => low(s ?? "").includes(q);
    if (!projects.length) return out;
    const each = (path) =>
      Promise.all(
        projects.map((x) =>
          this.gh(`/repos/${x.repo}/${path}`).then(
            (r) => (r.ok ? r.json() : []),
            () => [],
          ),
        ),
      ).then((l) => l.flat());
    if (p.kind === "labels")
      out.labels = uniq(
        (await each("labels?per_page=100")).map((l) => ({
          name: l.name,
          color: l.color ?? null,
          description: l.description ?? null,
        })),
        "name",
      )
        .filter((l) => hit(l.name))
        .slice(0, 100);
    if (p.kind === "authors")
      out.authors = uniq(
        (await each("contributors?per_page=100"))
          .filter((u) => u.login)
          .map((u) => ({ login: u.login, name: null, avatarUrl: u.avatar_url ?? null })),
        "login",
      )
        .filter((u) => hit(u.login))
        .slice(0, 100);
    if (p.kind === "references")
      out.references = (await each("issues?state=all&sort=updated&per_page=50"))
        .filter((i) => hit(`${i.number} ${i.title}`))
        .slice(0, 50)
        .map((i) => ({
          reference: `#${i.number}`,
          kind: i.pull_request ? "change-request" : "issue",
          number: i.number,
          title: i.title,
          state: i.pull_request?.merged_at ? "merged" : i.state,
        }));
    return out;
  },
  /** Which of the user's threads made this pull request. Every thread's row says, so no machine is needed. */
  pullThreads(p) {
    const url = `github.com/${low(p.repository)}/pull/${p.number}`,
      threads = this.q("select row from threads where row is not null and project is not null")
        .map((r) => JSON.parse(r.row))
        .filter((t) =>
          low(
            JSON.stringify([
              t.linkedPullRequest,
              t.pullRequests,
              t.linkedPullRequests,
              t.pullRequest,
            ]),
          ).match(new RegExp(`${url.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`)),
        );
    return {
      threads: threads.map((t) => ({
        id: t.id,
        projectId: t.projectId,
        title: t.title,
        archivedAt: t.archivedAt ?? null,
      })),
    };
  },
  /** True once handled. A running machine that has this project answers at once; otherwise a fresh one is prepared, which beats waking a cold thread. */
  async pulls(ws, id, f, tag, p) {
    const free = {
      "pullRequests.list": "pullList",
      "pullRequests.listStats": "pullStats",
      "pullRequests.filterOptions": "pullOptions",
      "pullRequests.linkedThreads": "pullThreads",
    }[tag];
    if (free) {
      try {
        this.exit(ws, id, await this[free](p));
      } catch (e) {
        if (!e.typed) throw e;
        const { provider, ...error } = e.typed;
        this.sendTo(ws, {
          _tag: "Exit",
          requestId: f.id,
          exit: {
            _tag: "Failure",
            cause: [{ _tag: "Fail", error: { ...error, _tag: "PullRequestOperationError" } }],
          },
        });
      }
      return true;
    }
    if (/\.subscribe/.test(tag)) return true;
    if (tag === "pullRequests.invalidate" && !p.reference) return (this.exit(ws, id), true);
    const project = p?.projectId ?? p?.reference?.projectId,
      [pr] = this.q("select id, title, repo from projects where id=?", project ?? "");
    if (!pr) return false;
    const mine = () =>
        this.q(
          "select name, state from slots where project=? and state in('up','starting') order by (state='up') desc, spare, at desc",
          pr.id,
        ),
      up = mine().find((s) => {
        const w = this.slotSocket(s.name);
        return s.state === "up" && w?.deserializeAttachment().ready;
      });
    if (up) {
      this.slotSocket(up.name).send(
        JSON.stringify({ k: "rpc", c: ws, f, root: this.rootOf(up.name), project: pr }),
      );
      this.inUse(up.name);
      return true;
    }
    if (tag === "pullRequests.invalidate" || tag === "pullRequests.reportState")
      return (this.exit(ws, id), true); // nobody is remembering anything
    if (!this.connected("boat"))
      return (this.fail(ws, id, "Connect your Boat account in T3 Cloud's settings first."), true);
    if (!mine().length) await this.headStart(pr.id);
    const slot =
      mine()[0]?.name ??
      this.q(
        "select name from slots where project=? and spare=1 order by at desc limit 1",
        pr.id,
      )[0]?.name;
    if (!slot) return false;
    this.q(
      "insert or replace into held values(?,?,?,?,?,?)",
      ws,
      id,
      JSON.stringify(f),
      slot,
      this.rootOf(slot),
      Date.now(),
    );
    this.log("woken for", { slot, tag });
    this.soon(3000);
    return true;
  },
};
