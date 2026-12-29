// AI 对手决策：叫地主 + 出牌（跟牌 / 首出 / 炸弹与王炸使用时机）
import {
  analyzeCombo, canBeat, findBeat, findSmallestBomb, findRocket, chooseLead, handStrength,
} from './cards.js';

/**
 * 是否叫 / 抢地主。
 * @param {Array} hand 17 张手牌
 * @param {boolean} isGrab 当前是否已有地主，本次是“抢”
 * @param {() => number} rng 0..1 随机数（便于测试注入）
 */
export function aiWantsLandlord(hand, isGrab, rng = Math.random) {
  const s = handStrength(hand);
  const hasBomb = hand.length >= 4 && [...new Set(hand.map((c) => c.rank))].some((r) => r <= 15 && hand.filter((c) => c.rank === r).length === 4);
  if (isGrab) {
    if (s >= 13 || hasBomb) return true;
    return s >= 11 && rng() < 0.55;
  }
  if (s >= 10 || hasBomb) return true;
  return s >= 8.5 && rng() < 0.6;
}

/**
 * AI 出牌决策。
 * @returns {Array|null} 要出的牌；null 表示不出。
 * context: {
 *   target: {combo, player} | null,  // 当前要管的牌
 *   selfIndex, landlordIndex,
 *   counts: number[],                  // 三家剩余牌数
 * }
 */
export function aiDecide(hand, context, rng = Math.random) {
  const { target, selfIndex, landlordIndex, counts } = context;
  const isLandlord = selfIndex === landlordIndex;
  const isFarmer = !isLandlord;
  const teammateOf = (idx) => isFarmer && idx !== selfIndex && idx !== landlordIndex;

  // 整手一次出完（自由出牌，或整手牌型恰好能管上时）
  const wholeCombo = analyzeCombo(hand);
  if (wholeCombo && (!target || wholeCombo.type === 'rocket' || (wholeCombo.type === 'bomb' && target.combo.type !== 'rocket') || (wholeCombo.type === target.combo.type && wholeCombo.chainLength === target.combo.chainLength && wholeCombo.mainRank > target.combo.mainRank))) {
    return hand;
  }

  if (!target) {
    // 自由首出
    const landlordCount = counts[landlordIndex];
    const teammateIdx = [0, 1, 2].find((i) => teammateOf(i));
    // 队友只剩 1 张：喂一张小单张让他走
    if (isFarmer && teammateIdx !== undefined && counts[teammateIdx] === 1) {
      const low = [...hand].sort((a, b) => a.rank - b.rank).find((c) => c.rank <= 14);
      if (low) return [low];
    }
    // 地主只剩 ≤2 张：首出最高单张施压（对方若没有更大的只能过）
    if (!isLandlord && landlordCount <= 2) {
      const sorted = [...hand].sort((a, b) => b.rank - a.rank);
      const top = sorted[0];
      if (top && analyzeCombo([top])) return [top];
    }
    return chooseLead(hand);
  }

  const targetCombo = target.combo;
  const targetPlayer = target.player;
  const opponentCards = counts[targetPlayer];

  // 队友出的牌不抢（农民配合），除非自己也能一手出完
  if (teammateOf(targetPlayer)) return null;

  const beat = findBeat(hand, targetCombo);
  if (beat) {
    const beatCombo = analyzeCombo(beat);
    // 对手只剩很少牌时全力管上；否则大牌（2、王）留一留
    const danger = opponentCards <= 4;
    const usesBigCard = beatCombo && (beatCombo.type === 'single' && beatCombo.mainRank >= 15);
    if (usesBigCard && !danger && rng() < 0.45) return null;
    // 自己是地主且出牌者是农民、且农民牌不多时，积极管
    return beat;
  }

  // 管不上普通牌型 → 考虑炸弹 / 王炸
  const bomb = findSmallestBomb(hand);
  const rocket = findRocket(hand);
  const desperate = opponentCards <= 3;
  if (rocket && (desperate || opponentCards <= 2 || hand.length <= 5)) return rocket;
  if (bomb) {
    if (desperate) return bomb;
    // 对方出的是大牌且自己剩余不多时果断炸
    if (targetCombo.mainRank >= 14 && counts[selfIndex] <= 8 && rng() < 0.6) return bomb;
    if (rng() < 0.15) return bomb;
  }
  return null;
}
