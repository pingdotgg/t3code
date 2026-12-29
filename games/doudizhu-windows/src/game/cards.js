// 斗地主牌型核心：牌组、排序、牌型判定、管牌规则、提示搜索。
// rank: 3..15 (11=J, 12=Q, 13=K, 14=A, 15=2), 16=小王, 17=大王

export const SUITS = [
  { symbol: '♠', name: '黑桃', red: false },
  { symbol: '♥', name: '红桃', red: true },
  { symbol: '♣', name: '梅花', red: false },
  { symbol: '♦', name: '方块', red: true },
];

export function rankLabel(rank) {
  if (rank === 16) return '小王';
  if (rank === 17) return '大王';
  if (rank === 15) return '2';
  if (rank === 14) return 'A';
  if (rank === 13) return 'K';
  if (rank === 12) return 'Q';
  if (rank === 11) return 'J';
  return String(rank);
}

export function rankShort(rank) {
  const l = rankLabel(rank);
  return l === '小王' ? '小' : l === '大王' ? '大' : l;
}

export function createDeck() {
  const deck = [];
  let id = 0;
  for (let rank = 3; rank <= 15; rank++) {
    for (let suit = 0; suit < 4; suit++) deck.push({ id: id++, rank, suit });
  }
  deck.push({ id: id++, rank: 16, suit: 4 });
  deck.push({ id: id++, rank: 17, suit: 4 });
  return deck;
}

export function shuffle(cards, rng = Math.random) {
  const a = [...cards];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

/** 手牌排序：大到小（2、A、K … 3、小王、大王在最左），同点数按花色。 */
export function sortHand(cards) {
  const weight = (r) => (r === 17 ? 100 : r === 16 ? 99 : r);
  return [...cards].sort((a, b) => weight(b.rank) - weight(a.rank) || a.suit - b.suit);
}

export function groupByRank(hand) {
  const map = new Map();
  for (const c of hand) {
    if (!map.has(c.rank)) map.set(c.rank, []);
    map.get(c.rank).push(c);
  }
  for (const arr of map.values()) arr.sort((a, b) => a.suit - b.suit);
  return map;
}

const countsOf = (cards) => {
  const m = new Map();
  for (const c of cards) m.set(c.rank, (m.get(c.rank) || 0) + 1);
  return m;
};

function consecutive(ranks) {
  const s = [...ranks].sort((a, b) => a - b);
  for (let i = 1; i < s.length; i++) if (s[i] !== s[i - 1] + 1) return false;
  return true;
}

/**
 * 判定牌型。返回 null 表示不成牌型。
 * { type, mainRank, chainLength, cardCount }
 */
export function analyzeCombo(cards) {
  if (!cards || cards.length === 0) return null;
  const counts = countsOf(cards);
  const ranks = [...counts.keys()].sort((a, b) => a - b);
  const n = cards.length;
  const countVals = [...counts.values()].sort((a, b) => a - b);
  const maxCount = countVals[countVals.length - 1];
  const mainOf = (r) => r;

  // 王炸
  if (n === 2 && ranks.includes(16) && ranks.includes(17)) {
    return { type: 'rocket', mainRank: 17, chainLength: 1, cardCount: 2 };
  }
  // 炸弹
  if (n === 4 && ranks.length === 1 && ranks[0] <= 15) {
    return { type: 'bomb', mainRank: ranks[0], chainLength: 1, cardCount: 4 };
  }
  if (n === 1) return { type: 'single', mainRank: ranks[0], chainLength: 1, cardCount: 1 };
  if (n === 2 && ranks.length === 1) return { type: 'pair', mainRank: ranks[0], chainLength: 1, cardCount: 2 };
  if (n === 3 && ranks.length === 1) return { type: 'trio', mainRank: ranks[0], chainLength: 1, cardCount: 3 };
  if (n === 4 && countVals.join() === '1,3') {
    return { type: 'trio_single', mainRank: ranks.find((r) => counts.get(r) === 3), chainLength: 1, cardCount: 4 };
  }
  if (n === 5 && countVals.join() === '2,3') {
    return { type: 'trio_pair', mainRank: ranks.find((r) => counts.get(r) === 3), chainLength: 1, cardCount: 5 };
  }
  // 四带二 / 四带两对
  if (countVals.includes(4)) {
    const quad = ranks.find((r) => counts.get(r) === 4);
    if (n === 6 && quad !== undefined) return { type: 'four_two_single', mainRank: quad, chainLength: 1, cardCount: 6 };
    if (n === 8 && countVals.join() === '2,2,4') return { type: 'four_two_pair', mainRank: quad, chainLength: 1, cardCount: 8 };
  }
  const seqRanksOk = ranks.every((r) => r >= 3 && r <= 14);
  // 顺子
  if (n >= 5 && ranks.length === n && seqRanksOk && consecutive(ranks)) {
    return { type: 'straight', mainRank: ranks[ranks.length - 1], chainLength: n, cardCount: n };
  }
  // 连对
  if (n >= 6 && ranks.length >= 3 && countVals.every((c) => c === 2) && seqRanksOk && consecutive(ranks)) {
    return { type: 'pair_straight', mainRank: ranks[ranks.length - 1], chainLength: ranks.length, cardCount: n };
  }
  // 飞机（三顺）及带翅膀
  const trioRanks = ranks.filter((r) => counts.get(r) >= 3 && r <= 14).sort((a, b) => a - b);
  if (trioRanks.length >= 2 && consecutive(trioRanks) && trioRanks.every((r) => r <= 14)) {
    const t = trioRanks.length;
    const mainRank = trioRanks[t - 1];
    if (n === 3 * t && ranks.length === t) {
      return { type: 'plane', mainRank, chainLength: t, cardCount: n };
    }
    if (n === 4 * t) {
      // 带单张翅膀：三张以上的必须是且仅是这组连续三张
      const ok = trioRanks.every((r) => counts.get(r) === 3);
      if (ok) return { type: 'plane_single', mainRank, chainLength: t, cardCount: n };
    }
    if (n === 5 * t) {
      const ok = trioRanks.every((r) => counts.get(r) === 3)
        && ranks.filter((r) => !trioRanks.includes(r)).every((r) => counts.get(r) === 2);
      if (ok) return { type: 'plane_pair', mainRank, chainLength: t, cardCount: n };
    }
  }
  void maxCount; void mainOf;
  return null;
}

export const COMBO_NAMES = {
  single: '单张',
  pair: '对子',
  trio: '三张',
  trio_single: '三带一',
  trio_pair: '三带一对',
  straight: '顺子',
  pair_straight: '连对',
  plane: '飞机',
  plane_single: '飞机带翅膀（带单）',
  plane_pair: '飞机带翅膀（带对）',
  four_two_single: '四带二',
  four_two_pair: '四带两对',
  bomb: '炸弹',
  rocket: '王炸',
};

export function comboName(combo) {
  if (!combo) return '未选牌';
  const base = COMBO_NAMES[combo.type] || combo.type;
  if (combo.chainLength > 1) return `${base}（${combo.chainLength}连）`;
  return base;
}

/** candidate 是否能管上 target（target 为 null 表示自由出牌） */
export function canBeat(candidate, target) {
  if (!candidate) return false;
  if (!target) return true;
  if (candidate.type === 'rocket') return target.type !== 'rocket';
  if (target.type === 'rocket') return false;
  const candBomb = candidate.type === 'bomb';
  const targBomb = target.type === 'bomb';
  if (candBomb !== targBomb) return candBomb;
  if (candidate.type !== target.type) return false;
  if (candidate.chainLength !== target.chainLength) return false;
  return candidate.mainRank > target.mainRank;
}

// ---------- 组合生成辅助 ----------
const byRankAsc = (hand) => [...hand].sort((a, b) => a.rank - b.rank || a.suit - b.suit);

function takeLowestSingles(hand, excludeRanks, count) {
  const pool = byRankAsc(hand).filter((c) => !excludeRanks.has(c.rank));
  const groups = groupByRank(pool);
  const picked = [];
  // 先挑小单张（不拆对子），再退而求其次挑对子的一张
  const ranksAsc = [...groups.keys()].sort((a, b) => a - b);
  for (const r of ranksAsc) {
    if (picked.length >= count) break;
    if (groups.get(r).length === 1) picked.push(groups.get(r)[0]);
  }
  if (picked.length < count) {
    for (const r of ranksAsc) {
      if (picked.length >= count) break;
      if (!picked.some((c) => c.rank === r)) picked.push(groups.get(r)[0]);
    }
  }
  return picked.length === count ? picked : null;
}

function takeLowestPairs(hand, excludeRanks, count) {
  const groups = groupByRank(hand);
  const picked = [];
  for (const r of [...groups.keys()].sort((a, b) => a - b)) {
    if (excludeRanks.has(r)) continue;
    if (groups.get(r).length >= 2) picked.push(...groups.get(r).slice(0, 2));
    if (picked.length === count * 2) break;
  }
  return picked.length === count * 2 ? picked : null;
}

function findRun(hand, { startFrom, length, minPerRank, maxRank = 14 }) {
  const groups = groupByRank(hand);
  for (let s = startFrom; s + length - 1 <= maxRank; s++) {
    let ok = true;
    for (let r = s; r < s + length; r++) {
      if (!groups.get(r) || groups.get(r).length < minPerRank) { ok = false; break; }
    }
    if (ok) return s;
  }
  return -1;
}

function buildSequence(hand, start, length, perRank, take = perRank) {
  const groups = groupByRank(hand);
  const out = [];
  for (let r = start; r < start + length; r++) out.push(...groups.get(r).slice(0, take));
  return out;
}

// ---------- 寻找能管上的牌 ----------
export function findBeat(hand, target) {
  if (!target) return chooseLead(hand);
  const groups = groupByRank(hand);
  const ranksAsc = [...groups.keys()].sort((a, b) => a - b);

  switch (target.type) {
    case 'single': {
      const r = ranksAsc.find((x) => x > target.mainRank);
      return r !== undefined ? [groups.get(r)[0]] : null;
    }
    case 'pair': {
      const r = ranksAsc.find((x) => x > target.mainRank && x <= 15 && groups.get(x).length >= 2);
      return r !== undefined ? groups.get(r).slice(0, 2) : null;
    }
    case 'trio': {
      const r = ranksAsc.find((x) => x > target.mainRank && x <= 15 && groups.get(x).length >= 3);
      return r !== undefined ? groups.get(r).slice(0, 3) : null;
    }
    case 'trio_single': {
      for (const r of ranksAsc.filter((x) => x > target.mainRank && x <= 15 && groups.get(x).length >= 3)) {
        const attach = takeLowestSingles(hand, new Set([r]), 1);
        if (attach) return [...groups.get(r).slice(0, 3), ...attach];
      }
      return null;
    }
    case 'trio_pair': {
      for (const r of ranksAsc.filter((x) => x > target.mainRank && x <= 15 && groups.get(x).length >= 3)) {
        const attach = takeLowestPairs(hand, new Set([r]), 1);
        if (attach) return [...groups.get(r).slice(0, 3), ...attach];
      }
      return null;
    }
    case 'straight': {
      const s = findRun(hand, { startFrom: target.mainRank - target.chainLength + 2, length: target.chainLength, minPerRank: 1 });
      return s >= 0 ? buildSequence(hand, s, target.chainLength, 1) : null;
    }
    case 'pair_straight': {
      const s = findRun(hand, { startFrom: target.mainRank - target.chainLength + 2, length: target.chainLength, minPerRank: 2 });
      return s >= 0 ? buildSequence(hand, s, target.chainLength, 2) : null;
    }
    case 'plane':
    case 'plane_single':
    case 'plane_pair': {
      const t = target.chainLength;
      for (let s = Math.max(3, target.mainRank - t + 2); s + t - 1 <= 14; s++) {
        const trioRanks = Array.from({ length: t }, (_, i) => s + i);
        if (!trioRanks.every((r) => groups.get(r) && groups.get(r).length >= 3)) continue;
        const core = trioRanks.flatMap((r) => groups.get(r).slice(0, 3));
        if (target.type === 'plane') return core;
        const exclude = new Set(trioRanks);
        const attach = target.type === 'plane_single'
          ? takeLowestSingles(hand, exclude, t)
          : takeLowestPairs(hand, exclude, t);
        if (attach) return [...core, ...attach];
      }
      return null;
    }
    case 'four_two_single': {
      for (const r of ranksAsc.filter((x) => x > target.mainRank && groups.get(x).length === 4)) {
        const attach = takeLowestSingles(hand, new Set([r]), 2);
        if (attach) return [...groups.get(r), ...attach];
      }
      return null;
    }
    case 'four_two_pair': {
      for (const r of ranksAsc.filter((x) => x > target.mainRank && groups.get(x).length === 4)) {
        const attach = takeLowestPairs(hand, new Set([r]), 2);
        if (attach) return [...groups.get(r), ...attach];
      }
      return null;
    }
    default:
      return null;
  }
}

/** 手里最小的炸弹（不含王炸） */
export function findSmallestBomb(hand) {
  const groups = groupByRank(hand);
  const ranks = [...groups.keys()].sort((a, b) => a - b).filter((r) => r <= 15 && groups.get(r).length === 4);
  return ranks.length ? groups.get(ranks[0]) : null;
}

/** 王炸（双王） */
export function findRocket(hand) {
  const has = (r) => hand.some((c) => c.rank === r);
  if (has(16) && has(17)) return hand.filter((c) => c.rank >= 16);
  return null;
}

// ---------- 首出选牌 ----------
function leadPlane(hand) {
  // 从最长开始找带翅膀飞机，其次纯飞机
  for (let t = 7; t >= 2; t--) {
    for (let s = 3; s + t - 1 <= 14; s++) {
      const trioRanks = Array.from({ length: t }, (_, i) => s + i);
      const groups = groupByRank(hand);
      if (!trioRanks.every((r) => groups.get(r) && groups.get(r).length >= 3)) continue;
      const core = trioRanks.flatMap((r) => groups.get(r).slice(0, 3));
      const exclude = new Set(trioRanks);
      const withPair = takeLowestPairs(hand, exclude, t);
      if (withPair) return [...core, ...withPair];
      const withSingle = takeLowestSingles(hand, exclude, t);
      if (withSingle) return [...core, ...withSingle];
      return core;
    }
  }
  return null;
}

function leadStraight(hand, perRank, minLen) {
  // 找最长连续段，取其中最低的一段
  const groups = groupByRank(hand);
  let best = null;
  for (let s = 3; s <= 14; s++) {
    if (!groups.get(s) || groups.get(s).length < perRank) continue;
    let e = s;
    while (e + 1 <= 14 && groups.get(e + 1) && groups.get(e + 1).length >= perRank) e++;
    const len = e - s + 1;
    if (len >= minLen && (!best || len > best.len)) best = { s, len };
    s = e;
  }
  if (!best) return null;
  return buildSequence(hand, best.s, best.len, perRank);
}

/** 自由出牌时的候选出牌（按推荐顺序），供“提示”轮换使用。 */
export function leadCandidates(hand) {
  const out = [];
  const seen = new Set();
  const push = (cards) => {
    if (!cards || cards.length === 0) return;
    const key = cards.map((c) => c.id).sort((a, b) => a - b).join(',');
    if (seen.has(key)) return;
    if (!analyzeCombo(cards)) return;
    seen.add(key);
    out.push(cards);
  };
  push(hand); // 整手能出完优先

  const plane = leadPlane(hand);
  push(plane);
  push(leadStraight(hand, 1, 5));
  push(leadStraight(hand, 2, 3));

  const groups = groupByRank(hand);
  const ranksAsc = [...groups.keys()].sort((a, b) => a - b);
  // 三带一对 / 三带一（最低三张）
  for (const r of ranksAsc.filter((x) => x <= 15 && groups.get(x).length === 3)) {
    push([...groups.get(r), ...(takeLowestPairs(hand, new Set([r]), 1) || [])]);
    push([...groups.get(r), ...(takeLowestSingles(hand, new Set([r]), 1) || [])]);
    break;
  }
  // 四带二
  for (const r of ranksAsc.filter((x) => x <= 15 && groups.get(x).length === 4)) {
    push([...groups.get(r), ...(takeLowestSingles(hand, new Set([r]), 2) || [])]);
    break;
  }
  // 最低对子
  for (const r of ranksAsc.filter((x) => x <= 15 && groups.get(x).length >= 2)) {
    push(groups.get(r).slice(0, 2));
    break;
  }
  // 最低单张（避开 2 与大小王的拆分——实在没有才出大牌）
  const singlesAsc = byRankAsc(hand);
  const lowSingle = singlesAsc.find((c) => c.rank <= 13) || singlesAsc[0];
  push(lowSingle ? [lowSingle] : null);
  // 兜底：最高单张，供关键时刻提示
  if (singlesAsc.length) push([singlesAsc[singlesAsc.length - 1]]);
  return out;
}

export function chooseLead(hand) {
  const c = leadCandidates(hand);
  return c.length ? c[0] : null;
}

/**
 * 提示：跟牌时给出最小能管上的牌；自由出牌时轮换候选。
 * @param {number} hintIndex 第几次提示，用于轮换
 */
export function findHint(hand, target, hintIndex = 0) {
  if (target) {
    const beat = findBeat(hand, target);
    return beat;
  }
  const candidates = leadCandidates(hand);
  if (!candidates.length) return null;
  return candidates[hintIndex % candidates.length];
}

/** 手牌强度评分（叫地主 / AI 决策用） */
export function handStrength(hand) {
  const groups = groupByRank(hand);
  let score = 0;
  for (const [rank, cards] of groups) {
    if (rank === 17) score += 4;
    else if (rank === 16) score += 3;
    else if (rank === 15) score += 2 * cards.length;
    else if (rank === 14) score += 1.4 * Math.min(cards.length, 2);
    else if (rank === 13) score += 0.9 * Math.min(cards.length, 2);
    if (cards.length === 4 && rank <= 15) score += 6; // 炸弹
    else if (cards.length === 3) score += 1.2;
    else if (cards.length === 2) score += 0.35;
  }
  if (groups.has(16) && groups.has(17)) score += 5; // 王炸额外
  const straight = leadStraight(hand, 1, 5);
  if (straight) score += 1;
  return score;
}

export function removeCards(hand, played) {
  const ids = new Set(played.map((c) => c.id));
  return hand.filter((c) => !ids.has(c.id));
}
