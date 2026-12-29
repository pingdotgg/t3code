import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createDeck, shuffle, sortHand, analyzeCombo, canBeat,
  findBeat, chooseLead, findHint, handStrength, removeCards,
} from '../src/game/cards.js';
import { aiDecide, aiWantsLandlord } from '../src/game/ai.js';

// 用 id 从一副牌里按 (rank,suit) 取牌，便于构造手牌
const deck = createDeck();
const pick = (...specs) => specs.map(([rank, suit = 0]) => {
  const c = deck.find((x) => x.rank === rank && x.suit === suit);
  assert.ok(c, `找不到牌 rank=${rank} suit=${suit}`);
  return c;
});
const byRank = (ranks) => ranks.flatMap((r) => pick(...(Array.isArray(r) ? [r] : [[r, 0]])));
const ofType = (cards, type) => assert.equal(analyzeCombo(cards)?.type, type, JSON.stringify(cards.map((c) => c.rank)));

test('牌组 54 张不重复，排序大到小', () => {
  assert.equal(deck.length, 54);
  assert.equal(new Set(deck.map((c) => c.id)).size, 54);
  const sorted = sortHand(pick([3], [17, 4], [16, 4], [15, 1], [14]));
  assert.deepEqual(sorted.map((c) => c.rank), [17, 16, 15, 14, 3]);
});

test('基础牌型判定', () => {
  ofType(pick([5]), 'single');
  ofType(pick([5], [5, 1]), 'pair');
  ofType(pick([5], [5, 1], [5, 2]), 'trio');
  ofType(pick([5], [5, 1], [5, 2], [9]), 'trio_single');
  ofType(pick([5], [5, 1], [5, 2], [9], [9, 1]), 'trio_pair');
  ofType(pick([3], [4], [5], [6], [7]), 'straight');
  ofType(pick([3], [3, 1], [4], [4, 1], [5], [5, 1]), 'pair_straight');
  ofType(pick([8], [8, 1], [8, 2], [8, 3]), 'bomb');
  ofType(pick([16, 4], [17, 4]), 'rocket');
  ofType(pick([8], [8, 1], [8, 2], [8, 3], [3], [4]), 'four_two_single');
  ofType(pick([8], [8, 1], [8, 2], [8, 3], [3], [3, 1], [4], [4, 1]), 'four_two_pair');
});

test('飞机系列', () => {
  ofType(pick([3], [3, 1], [3, 2], [4], [4, 1], [4, 2]), 'plane');
  ofType(pick([3], [3, 1], [3, 2], [4], [4, 1], [4, 2], [7], [9]), 'plane_single');
  ofType(pick([3], [3, 1], [3, 2], [4], [4, 1], [4, 2], [7], [7, 1], [9], [9, 1]), 'plane_pair');
});

test('非法牌型返回 null', () => {
  assert.equal(analyzeCombo(pick([3], [5])), null); // 两张不同点数
  assert.equal(analyzeCombo(pick([3], [4], [5], [6])), null); // 顺子不足 5 张
  assert.equal(analyzeCombo(pick([12], [13], [14], [15], [3])), null); // 含 2 的“顺子”
  assert.equal(analyzeCombo(pick([3], [4], [5], [6], [6, 1])), null); // 顺子带对子尾巴
  assert.equal(analyzeCombo([]), null);
});

test('管牌规则：同型比大小、炸弹与王炸特殊', () => {
  const single8 = analyzeCombo(pick([8]));
  assert.equal(canBeat(analyzeCombo(pick([9])), single8), true);
  assert.equal(canBeat(analyzeCombo(pick([7])), single8), false);
  assert.equal(canBeat(analyzeCombo(pick([9], [9, 1])), single8), false); // 对子管不了单张
  const pair8 = analyzeCombo(pick([8], [8, 1]));
  assert.equal(canBeat(analyzeCombo(pick([9], [9, 1])), pair8), true);
  const bomb3 = analyzeCombo(pick([3], [3, 1], [3, 2], [3, 3]));
  assert.equal(canBeat(bomb3, analyzeCombo(pick([15]))), true); // 炸管大单
  assert.equal(canBeat(analyzeCombo(pick([4], [4, 1], [4, 2], [4, 3])), bomb3), true); // 大炸管小炸
  const rocket = analyzeCombo(pick([16, 4], [17, 4]));
  assert.equal(canBeat(rocket, bomb3), true);
  assert.equal(canBeat(bomb3, rocket), false);
  // 顺子必须等长
  const s5 = analyzeCombo(pick([3], [4], [5], [6], [7]));
  assert.equal(canBeat(analyzeCombo(pick([4], [5], [6], [7], [8])), s5), true);
  assert.equal(canBeat(analyzeCombo(pick([3], [4], [5], [6], [7], [8])), s5), false);
});

test('findBeat 能找到管牌且结果合法', () => {
  const hand = [...pick([9], [10], [11], [12], [13]), ...pick([4], [4, 1], [4, 2], [4, 3])];
  const target = analyzeCombo(pick([8]));
  const beat = findBeat(hand, target);
  assert.ok(beat && canBeat(analyzeCombo(beat), target));

  const straightHand = pick([4], [5], [6], [7], [8], [9]);
  const sTarget = analyzeCombo(pick([3], [4], [5], [6], [7]));
  const sBeat = findBeat(straightHand, sTarget);
  assert.ok(sBeat && canBeat(analyzeCombo(sBeat), sTarget), JSON.stringify(sBeat?.map((c) => c.rank)));

  const trioHand = [...pick([10], [10, 1], [10, 2]), ...pick([3], [3, 1])];
  const tTarget = analyzeCombo(pick([9], [9, 1], [9, 2], [4], [4, 1]));
  const tBeat = findBeat(trioHand, tTarget);
  assert.ok(tBeat && canBeat(analyzeCombo(tBeat), tTarget));
});

test('首出与提示、整手能出完', () => {
  const hand = pick([3], [4], [5], [6], [7]);
  assert.deepEqual(chooseLead(hand).map((c) => c.id).sort((a, b) => a - b), hand.map((c) => c.id).sort((a, b) => a - b));
  const allHint = findHint(hand, null, 0);
  assert.ok(allHint && analyzeCombo(allHint));
  assert.equal(removeCards(hand, hand).length, 0);
});

test('手牌强度：王炸 > 普通手', () => {
  const rocketHand = [...pick([16, 4], [17, 4], [15], [15, 1], [14], [14, 1], [13], [13, 1])];
  const weak = pick([3], [4], [5], [6], [7], [8], [9], [10], [11]);
  assert.ok(handStrength(rocketHand) > handStrength(weak) + 5);
  assert.equal(aiWantsLandlord(rocketHand, false, () => 0.99), true);
});

test('AI：不抢队友农民的牌', () => {
  // 自己是农民(1)，队友(2) 已出单张 5；自己应不出（除非一手出完，这里不会）
  const hand = pick([6], [8], [10], [12], [13], [14]);
  const decision = aiDecide(hand, {
    target: { combo: analyzeCombo(pick([5])), player: 2 },
    selfIndex: 1, landlordIndex: 0, counts: [10, 6, 4],
  }, () => 0.1);
  assert.equal(decision, null);
});

test('AI：地主只剩 2 张时能管上就管', () => {
  const hand = pick([9], [10], [11], [12], [13], [3], [4]);
  const decision = aiDecide(hand, {
    target: { combo: analyzeCombo(pick([8])), player: 0 },
    selfIndex: 1, landlordIndex: 0, counts: [2, 7, 9],
  }, () => 0.1);
  assert.ok(decision && canBeat(analyzeCombo(decision), analyzeCombo(pick([8]))));
});

test('AI：自由出牌整手能出完直接全出；管不上时不能乱出', () => {
  const hand = pick([3], [4], [5], [6], [7]);
  const decision = aiDecide(hand, {
    target: null,
    selfIndex: 1, landlordIndex: 0, counts: [9, 5, 9],
  }, () => 0.1);
  assert.equal(decision.length, 5);
  // 顺子管不了单张 2：跟牌时整手出完必须先满足管牌规则
  const cannot = aiDecide(hand, {
    target: { combo: analyzeCombo(pick([15])), player: 0 },
    selfIndex: 1, landlordIndex: 0, counts: [9, 5, 9],
  }, () => 0.1);
  assert.equal(cannot, null);

  const noBeat = pick([3], [5], [7], [9]);
  const pass = aiDecide(noBeat, {
    target: { combo: analyzeCombo(pick([15])), player: 0 },
    selfIndex: 1, landlordIndex: 0, counts: [9, 4, 9],
  }, () => 0.1);
  assert.equal(pass, null);
});

test('随机对局模拟：AI 三家轮流出牌必能在一局内分出胜负', () => {
  let seed = 42;
  const rng = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
  for (let game = 0; game < 12; game++) {
    const d = shuffle(createDeck(), rng);
    const bottom = d.slice(0, 3);
    const hands = [0, 1, 2].map((i) => sortHand(d.slice(3 + i * 17, 3 + (i + 1) * 17)));
    const scores = hands.map((h) => handStrength(h));
    const landlord = scores.indexOf(Math.max(...scores));
    hands[landlord] = sortHand([...hands[landlord], ...bottom]);
    let current = landlord;
    let lastPlay = null;
    let passCount = 0;
    let guard = 0;
    while (hands.every((h) => h.length > 0) && guard++ < 2000) {
      let decision = aiDecide(hands[current], {
        target: lastPlay, selfIndex: current, landlordIndex: landlord,
        counts: hands.map((h) => h.length),
      }, rng);
      if (!decision && !lastPlay) {
        // 自由首出却选择不出（不应发生）：强制出最小单张防止死循环
        decision = [hands[current][hands[current].length - 1]];
      }
      if (decision) {
        const combo = analyzeCombo(decision);
        assert.ok(combo, `AI 出了非法牌型: ${decision.map((c) => c.rank)}`);
        if (lastPlay) assert.ok(canBeat(combo, lastPlay.combo), 'AI 出的牌管不上');
        hands[current] = removeCards(hands[current], decision);
        lastPlay = { combo, player: current };
        passCount = 0;
      } else {
        passCount += 1;
        if (passCount >= 2 && lastPlay) { current = lastPlay.player; lastPlay = null; passCount = 0; continue; }
      }
      current = (current + 1) % 3;
    }
    assert.ok(hands.some((h) => h.length === 0), `对局 ${game} 未能在 2000 步内结束`);
  }
});
