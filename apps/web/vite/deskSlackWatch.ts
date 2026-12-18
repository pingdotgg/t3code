import type { DeskItem } from "../src/components/desk/paint.logic.ts";
import { readableSlackText } from "../src/components/desk/slackAsk.logic.ts";

export type WatchConfig = {
  workspace: string;
  people: string[];
  support: string[];
  kernel: string;
  minUsd: number;
  openHours: number;
};
type Match = {
  user: string;
  channel: { id: string; is_im?: boolean; is_mpim?: boolean };
  ts: string;
  thread_ts?: string;
  permalink?: string;
  text?: string;
};
export type SearchPage = { matches: Match[]; pagination: { page_count: number } };
type Ticket = { status: string; createdAt: string };
export type WatchState = { covered: Record<string, number>; cases: Record<string, DeskItem> };
const day = 86400000;

function contextReason(text: string) {
  if (/@evan\b/i.test(text)) return "Mentioned you";
  if (
    /\b(incident|outage|compromise[d]?|vulnerabilit\w*|security risk|breach|stuck (swaps?|deposits?|funds)|funds at risk|no liquidity|degraded|service disruption|blockers?)\b/i.test(
      text,
    )
  )
    return "Operational risk";
  if (
    /\b(roadmap|milestone|kick[ -]?off|priorit(?:y|ies|iz\w+)|planning|on-call schedule|new initiative|deadline|go[ -]?live|rollout|launch(?:ing|ed)?|release date|deprecat\w*|support for .{0,45} will end)\b/i.test(
      text,
    )
  )
    return "Planning or launch";
  if (/\b(collaborate|adoption|go-to-market)\b/i.test(text)) return "Partner update";
  if (
    /\b(partner(?:ship)?s?|rev(?:enue)? share|contract|integration)\b/i.test(text) &&
    /\b(renew\w*|terms|expir\w*|deal|ready|delay\w*|risk|revenue|sign\w*|volume|feedback|blocked|agreement|propos\w*|start\w*)\b/i.test(
      text,
    )
  )
    return "Partner update";
  if (
    /\b(decided|decision|agreed to|proposal|propose|approval needed|sign[ -]?off|need to decide|should we|we plan to|we will migrate)\b/i.test(
      text,
    )
  )
    return "Decision or proposal";
  return null;
}

function supportReason(text: string, config: WatchConfig) {
  const clean = text
    .replace(/^>.*$/gm, "")
    .replace(/https?:\/\/\S+/gi, "")
    .replaceAll(",", "");
  if (/\b(all clear|issue (?:was )?(?:fixed|resolved)|already resolved)\b/i.test(clean)) return "";
  const money =
    /(?:\$|\bUSD[TC]?\s*)\s*(\d+(?:\.\d+)?)\s*([km]?)\b|\b(\d+(?:\.\d+)?)\s*([km]?)\s*(?:\$|USD[TC]?\b)/gi;
  const high = Array.from(clean.matchAll(money)).some((match) => {
    const unit = (match[2] || match[4] || "").toLowerCase();
    return (
      Number(match[1] || match[3]) * (unit === "m" ? 1e6 : unit === "k" ? 1000 : 1) >= config.minUsd
    );
  });
  const reasons = [];
  if (/\b(AML|KYT|sanctions?|compliance|flagged)\b/i.test(clean))
    reasons.push("AML / compliance mention");
  if (high) reasons.push("High value");

  if (
    /\b(stuck|frozen|on hold|delayed|blocked|missing funds|lost funds|wrong transfer|not (?:credited|received)|never arrived|unsupported chain|no liquidity|unable to (?:track|withdraw)|haven.t (?:received|arrived))\b/i.test(
      clean,
    )
  )
    reasons.push("Funds or service issue");
  if (
    /\b(escalat\w*|urgent|time[- ]sensitive|expedite|publicly|long[- ]open|critical|outage|down|following up|pushing|chasing)\b/i.test(
      clean,
    )
  )
    reasons.push("Escalation");
  return reasons.join(" · ");
}

export async function readWatch(
  config: WatchConfig,
  now: number,
  viewer: string,
  previous: WatchState | undefined,
  search: (params: Record<string, string>) => Promise<SearchPage>,
  lookup: (id: string) => Promise<Ticket | null>,
) {
  const covered = { ...previous?.covered },
    cases = { ...previous?.cases };
  const items: DeskItem[] = [];
  let incomplete = false;
  for (const user of new Set([...config.support, ...config.people])) {
    const support = config.support.includes(user);
    const since = (covered[user] ?? now - (support ? 7 : 1) * day) - 300000;
    const after = new Date(since - day).toISOString().slice(0, 10);
    try {
      for (let page = 1; page <= 10; page++) {
        const result = await search({
          query: "from:<@" + user + "> " + (support ? "in:kernel " : "-is:dm ") + "after:" + after,
          count: "100",
          sort: "timestamp",
          sort_dir: "desc",
          page: String(page),
        });
        for (const match of result.matches) {
          const {
            channel: { id: channel, is_im, is_mpim },
            ts,
            text,
            permalink,
          } = match;
          if (
            match.user !== user ||
            !text ||
            is_im ||
            is_mpim ||
            !/^[CG][A-Z0-9]+$/.test(channel) ||
            !/^\d+\.\d+$/.test(ts) ||
            Number(ts) * 1000 < since ||
            Number(ts) * 1000 > now ||
            (support && channel !== config.kernel)
          )
            continue;
          const threadTs =
            match.thread_ts ??
            (permalink ? new URL(permalink).searchParams.get("thread_ts") : null) ??
            ts;
          if (!/^\d+\.\d+$/.test(threadTs)) continue;
          const title = readableSlackText(text, viewer);
          const reason = support ? supportReason(title, config) : contextReason(title);
          const card: DeskItem = {
            id: "slack-" + channel + "-" + threadTs,
            channel,
            threadTs,
            messageTs: ts,
            senderId: user,
            title,
            reason: reason ?? "",
            watch: support ? "support" : "context",
          };
          const links = support
            ? Array.from(
                text.matchAll(/https:\/\/secure\.helpscout\.net\/conversation\/(\d+)\b/gi),
                (m) => m[1]!,
              )
            : [];
          if (!links.length && reason) {
            const reply = threadTs !== ts;
            const fresh = covered[user] !== undefined || now - Number(ts) * 1000 < day;
            const material =
              support ||
              !reply ||
              (reason === "Planning or launch" &&
                /\b(launch|rollout|planning|kick.off)\b/i.test(title)) ||
              title.includes("@evan") ||
              title.length >= 90 ||
              /\b(stuck|urgent|flagged|high value|deposit|withdrawal|outage|deploy|launch|rollout|partner)\b/i.test(
                title,
              );
            if ((fresh || (support && /AML|High value/.test(reason))) && material) items.push(card);
          }
          for (const id of links) {
            const prior = cases[id];
            if (!prior || (Number(prior.messageTs) < Number(ts) && !!reason)) cases[id] = card;
          }
        }
        if (page >= result.pagination.page_count) break;
        if (page === 10) throw new Error("Incomplete Slack search");
      }
      covered[user] = now;
    } catch {
      incomplete = true;
    }
  }
  const closed = new Set<string>();
  for (const [id, card] of Object.entries(cases)) {
    if (!config.support.includes(card.senderId ?? "") || card.channel !== config.kernel) {
      delete cases[id];
      continue;
    }
    const current = await lookup(id).catch(() => null);
    if (!current || !current.status || !Number.isFinite(Date.parse(current.createdAt))) {
      incomplete = true;
      if (card.reason) items.push(card);
      continue;
    }
    if (current.status === "closed" || current.status === "spam" || current.status === "deleted") {
      closed.add(card.id + "/" + card.messageTs);
      delete cases[id];
      continue;
    }
    const age = Math.max(0, Math.floor((now - Date.parse(current.createdAt)) / 3600000));
    const signal = supportReason(card.title, config);
    if (!signal && age < config.openHours) continue;
    const duration = age >= 72 ? Math.floor(age / 24) + "d" : age + "h";
    const reason = [signal, "Help Scout open " + duration].filter(Boolean).join(" · ");
    items.push({ ...card, reason });
  }
  for (const item of Object.values(cases)) closed.delete(item.id + "/" + item.messageTs);
  return { items, state: { covered, cases }, incomplete, closed };
}

export function ticketLookup(secrets: { helpScoutAppId?: string; helpScoutAppSecret?: string }) {
  const api = "https://api.helpscout.net/v2";
  async function authorize() {
    if (!secrets.helpScoutAppId || !secrets.helpScoutAppSecret)
      throw new Error("Missing Help Scout access");
    const response = await fetch(api + "/oauth2/token", {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(10000),
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        grant_type: "client_credentials",
        client_id: secrets.helpScoutAppId,
        client_secret: secrets.helpScoutAppSecret,
      }),
    });
    if (!response.ok) throw new Error("Help Scout unavailable");
    const auth = (await response.json()) as { access_token: string };
    return auth.access_token;
  }
  let token: Promise<string> | undefined;
  return async (id: string) => {
    if (!/^\d+$/.test(id)) return null;
    token ??= authorize();
    const response = await fetch(api + "/conversations/" + id, {
      redirect: "error",
      signal: AbortSignal.timeout(10000),
      headers: { Authorization: "Bearer " + (await token) },
    });
    if (!response.ok) return null;
    const { status, createdAt } = (await response.json()) as Ticket;
    return { status, createdAt };
  };
}
