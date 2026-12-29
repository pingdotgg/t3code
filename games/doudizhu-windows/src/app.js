// 斗地主界面与游戏流程：发牌 → 叫地主 → 轮流出牌 → 结算
// 字体：全界面使用微软雅黑；顶部控件 / Ctrl± / Electron 菜单均可调节字号。
import {
  createDeck, shuffle, sortHand, analyzeCombo, canBeat, comboName,
  findHint, removeCards, rankShort, SUITS,
} from './game/cards.js';
import { aiDecide, aiWantsLandlord } from './game/ai.js';

const $ = (id) => document.getElementById(id);
const els = {
  hand: $('hand'), bottomCards: $('bottomCards'), multiplier: $('multiplier'),
  centerStatus: $('centerStatus'), centerSub: $('centerSub'), bubble: $('bubble'),
  statusText: $('statusText'), toast: $('toast'),
  actionBar: $('actionBar'), passBtn: $('passBtn'), playBtn: $('playBtn'), hintBtn: $('hintBtn'),
  selectionInfo: $('selectionInfo'),
  bidActions: $('bidActions'), bidTip: $('bidTip'), bidYes: $('bidYes'), bidNo: $('bidNo'),
  scoreChips: $('scoreChips'),
  rulesModal: $('rulesModal'), endModal: $('endModal'),
  panels: [$('panel0'), $('panel1'), $('panel2')],
  played: [$('played0'), $('played1'), $('played2')],
};

const PLAYER_NAMES = ['你', '小智', '小琳'];
const SCORES_KEY = 'ddz-scores-v1';
const FONT_KEY = 'ddz-font-scale';
const SOUND_KEY = 'ddz-sound-enabled';
const FONT_MIN = 0.75;
const FONT_MAX = 1.75;

// ---------------- 状态 ----------------
const state = {
  hands: [[], [], []],
  bottomCards: [],
  landlordIndex: null,
  currentPlayer: 0,
  phase: 'idle', // bidding | playing | finished
  lastPlay: null, // {combo, cards, player}
  passes: 0,
  playedTable: [null, null, null],
  selected: new Set(),
  hintIndex: 0,
  bidMultiplier: 1,
  bombMultiplier: 1,
  playsCount: [0, 0, 0],
  scores: [0, 0, 0],
  gameToken: 0,
  playerResolver: null,
  bidResolver: null,
  soundEnabled: true,
};

try {
  const saved = JSON.parse(localStorage.getItem(SCORES_KEY) || 'null');
  if (Array.isArray(saved) && saved.length === 3) state.scores = saved.map(Number);
} catch { /* 忽略损坏的存档 */ }
state.soundEnabled = localStorage.getItem(SOUND_KEY) !== '0';

// ---------------- 字体大小调节（微软雅黑，随字号整体缩放） ----------------
function clampFontScale(v) {
  return Math.min(FONT_MAX, Math.max(FONT_MIN, Math.round(v * 100) / 100));
}
function applyFontScale(value) {
  const scale = clampFontScale(value);
  document.documentElement.style.fontSize = `${(16 * scale).toFixed(2)}px`;
  $('fontRange').value = String(Math.round(scale * 100));
  $('fontValue').textContent = `${Math.round(scale * 100)}%`;
  document.querySelectorAll('[data-font-scale]').forEach((btn) => {
    btn.classList.toggle('active', Math.abs(parseFloat(btn.dataset.fontScale) - scale) < 0.03);
  });
  try { localStorage.setItem(FONT_KEY, String(scale)); } catch { /* 无痕模式等场景 */ }
  return scale;
}
function currentFontScale() {
  return parseFloat(document.documentElement.style.fontSize) / 16 || 1;
}
function bumpFont(delta) { applyFontScale(currentFontScale() + delta); }

$('fontRange').addEventListener('input', (e) => applyFontScale(parseInt(e.target.value, 10) / 100));
$('fontInc').addEventListener('click', (e) => { bumpFont(0.05); e.currentTarget.blur(); });
$('fontDec').addEventListener('click', (e) => { bumpFont(-0.05); e.currentTarget.blur(); });
document.querySelectorAll('[data-font-scale]').forEach((btn) => {
  btn.addEventListener('click', (e) => { applyFontScale(parseFloat(btn.dataset.fontScale)); e.currentTarget.blur(); });
});

// Electron 原生菜单（窗口菜单中的“字体增大/减小/重置”）通过桥接 API 回调到这里
if (window.ddzDesktop && typeof window.ddzDesktop.onFontScaleDelta === 'function') {
  window.ddzDesktop.onFontScaleDelta((delta) => bumpFont(delta));
  window.ddzDesktop.onFontScaleReset(() => applyFontScale(1));
  if (typeof window.ddzDesktop.onNewGame === 'function') {
    window.ddzDesktop.onNewGame(() => newGame());
  }
  if (typeof window.ddzDesktop.onShowRules === 'function') {
    window.ddzDesktop.onShowRules(() => { els.rulesModal.hidden = false; });
  }
}

// ---------------- 音效（WebAudio 合成，无外部文件） ----------------
let audioCtx = null;
function ensureAudio() {
  if (!audioCtx) {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (AC) audioCtx = new AC();
  }
  if (audioCtx && audioCtx.state === 'suspended') audioCtx.resume();
}
function tone(freq, delay = 0, duration = 0.09, type = 'sine', gain = 0.05) {
  if (!state.soundEnabled || !audioCtx) return;
  const t = audioCtx.currentTime + delay;
  const osc = audioCtx.createOscillator();
  const g = audioCtx.createGain();
  osc.type = type; osc.frequency.value = freq;
  g.gain.setValueAtTime(gain, t);
  g.gain.exponentialRampToValueAtTime(0.001, t + duration);
  osc.connect(g).connect(audioCtx.destination);
  osc.start(t); osc.stop(t + duration + 0.02);
}
function playSound(kind) {
  if (!state.soundEnabled) return;
  ensureAudio();
  if (kind === 'pick') tone(700, 0, 0.05, 'sine', 0.03);
  else if (kind === 'play') { tone(520, 0, 0.08); tone(780, 0.07, 0.1); }
  else if (kind === 'pass') tone(240, 0, 0.12, 'sine', 0.04);
  else if (kind === 'bomb') { tone(140, 0, 0.25, 'square', 0.07); tone(90, 0.12, 0.35, 'square', 0.06); }
  else if (kind === 'win') [523, 659, 784, 1047].forEach((f, i) => tone(f, i * 0.13, 0.18));
  else if (kind === 'lose') [392, 330, 262].forEach((f, i) => tone(f, i * 0.15, 0.2));
  else if (kind === 'deal') tone(440, 0, 0.06, 'triangle', 0.03);
}
$('soundBtn').addEventListener('click', (e) => {
  state.soundEnabled = !state.soundEnabled;
  try { localStorage.setItem(SOUND_KEY, state.soundEnabled ? '1' : '0'); } catch { /* ignore */ }
  e.currentTarget.textContent = state.soundEnabled ? '🔊 音效' : '🔇 静音';
  e.currentTarget.blur();
  if (state.soundEnabled) playSound('pick');
});
if (!state.soundEnabled) $('soundBtn').textContent = '🔇 静音';

// ---------------- 通用 UI ----------------
let toastTimer = null;
function showToast(msg, ms = 2200) {
  els.toast.textContent = msg;
  els.toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { els.toast.hidden = true; }, ms);
}
function setStatus(msg) { els.statusText.textContent = msg; }
let bubbleTimer = null;
function showBubble(text, ms = 1800) {
  els.bubble.textContent = text;
  els.bubble.hidden = false;
  clearTimeout(bubbleTimer);
  bubbleTimer = setTimeout(() => { els.bubble.hidden = true; }, ms);
}
function wait(ms) { return new Promise((r) => setTimeout(r, ms)); }

function renderScores() {
  els.scoreChips.innerHTML = state.scores.map((s, i) => {
    const cls = s > 0 ? 'positive' : s < 0 ? 'negative' : '';
    const role = state.landlordIndex === null ? '' : (i === state.landlordIndex ? ' · 地主' : ' · 农民');
    return `<span class="score-chip ${cls}">${PLAYER_NAMES[i]}${role}：<b>${s > 0 ? '+' : ''}${s}</b></span>`;
  }).join('');
}

// ---------------- 渲染 ----------------
function createCardEl(card, { small = false, faceDown = false, selectable = false, selected = false } = {}) {
  const el = document.createElement('div');
  el.className = 'card';
  if (small) el.classList.add('small');
  if (faceDown) { el.classList.add('back'); return el; }
  const isJoker = card.suit >= 4;
  const suit = isJoker ? null : SUITS[card.suit];
  if (isJoker) el.classList.add('joker', card.rank === 17 ? 'big' : 'small-joker');
  else if (suit.red) el.classList.add('red');

  const corner = document.createElement('div');
  corner.className = 'corner';
  const r = document.createElement('span');
  r.className = 'r'; r.textContent = rankShort(card.rank);
  corner.append(r);
  if (suit) {
    const s = document.createElement('span');
    s.className = 's'; s.textContent = suit.symbol;
    corner.append(s);
  }
  const pip = document.createElement('div');
  pip.className = 'pip';
  pip.textContent = isJoker ? (card.rank === 17 ? '大王' : '小王') : suit.symbol;
  el.append(corner, pip);
  if (selectable) {
    el.classList.add('selectable');
    el.dataset.cardId = String(card.id);
    el.setAttribute('role', 'button');
    el.setAttribute('aria-pressed', selected ? 'true' : 'false');
    el.title = `${isJoker ? rankShort(card.rank) : rankShort(card.rank) + suit.symbol}（点击选中/取消）`;
  }
  if (selected) el.classList.add('selected');
  return el;
}

function renderPanels() {
  els.panels.forEach((panel, i) => {
    panel.classList.toggle('is-turn', state.landlordIndex !== null && state.phase !== 'finished' && state.currentPlayer === i);
    const roleEl = panel.querySelector('[data-role]');
    const countEl = panel.querySelector('[data-count]');
    roleEl.textContent = state.landlordIndex === null ? '待定' : (i === state.landlordIndex ? '地主' : '农民');
    roleEl.classList.toggle('landlord', state.landlordIndex === i);
    countEl.textContent = `${state.hands[i].length} 张`;
  });
  renderScores();
}

function renderBottom() {
  els.bottomCards.innerHTML = '';
  const revealed = state.landlordIndex !== null;
  const cards = revealed ? sortHand(state.bottomCards) : state.bottomCards;
  cards.forEach((c) => els.bottomCards.append(createCardEl(c, { small: true, faceDown: !revealed })));
  const mult = state.bidMultiplier * state.bombMultiplier;
  els.multiplier.textContent = `倍数 ×${mult}`;
}

function renderPlayed() {
  els.played.forEach((wrap, i) => {
    wrap.innerHTML = '';
    const entry = state.playedTable[i];
    if (!entry) return;
    if (entry.pass) {
      const tag = document.createElement('span');
      tag.className = 'pass-tag';
      tag.textContent = '不出';
      wrap.append(tag);
      return;
    }
    sortHand(entry.cards).forEach((c) => wrap.append(createCardEl(c, { small: true })));
  });
}

function renderHand() {
  els.hand.innerHTML = '';
  const n = state.hands[0].length;
  const overlap = n <= 8 ? '-0.85rem' : n <= 11 ? '-1.2rem' : n <= 14 ? '-1.5rem' : n <= 17 ? '-1.72rem' : '-1.9rem';
  els.hand.style.setProperty('--card-overlap', overlap);
  for (const card of state.hands[0]) {
    els.hand.append(createCardEl(card, { selectable: true, selected: state.selected.has(card.id) }));
  }
  updateSelectionInfo();
}

function selectedCards() {
  return state.hands[0].filter((c) => state.selected.has(c.id));
}

function updateSelectionInfo() {
  const sel = selectedCards();
  if (sel.length === 0) {
    els.selectionInfo.textContent = state.lastPlay && state.lastPlay.player !== 0
      ? `请管上：${comboName(state.lastPlay.combo)}`
      : '自由出牌：请选择牌';
    return;
  }
  const combo = analyzeCombo(sel);
  if (!combo) { els.selectionInfo.textContent = `已选 ${sel.length} 张 · 不成牌型`; return; }
  let suffix = '自由出牌 ✓';
  if (state.lastPlay && state.lastPlay.player !== 0) {
    suffix = canBeat(combo, state.lastPlay.combo) ? '可以管上 ✓' : `管不上（需${comboName(state.lastPlay.combo)}更大）`;
  }
  els.selectionInfo.textContent = `${comboName(combo)} · ${suffix}`;
}

function renderCenter() {
  if (state.phase === 'bidding') {
    els.centerStatus.textContent = '叫地主阶段';
    els.centerSub.textContent = state.landlordIndex !== null ? `已有地主，当前倍数 ×${state.bidMultiplier}` : '由玩家依次决定是否叫地主';
  } else if (state.phase === 'playing') {
    const cur = state.currentPlayer;
    els.centerStatus.textContent = cur === 0 ? '轮到你出牌' : `${PLAYER_NAMES[cur]} 思考中…`;
    els.centerSub.textContent = state.lastPlay
      ? `要管上：${comboName(state.lastPlay.combo)}（${PLAYER_NAMES[state.lastPlay.player]} 打出）`
      : (cur === 0 ? '自由出牌，你说了算' : `${PLAYER_NAMES[cur]} 自由首出`);
  } else if (state.phase === 'finished') {
    els.centerStatus.textContent = '牌局结束';
    els.centerSub.textContent = '';
  }
}

function renderAll() {
  renderPanels();
  renderBottom();
  renderPlayed();
  renderHand();
  renderCenter();
}

// ---------------- 玩家交互 ----------------
els.hand.addEventListener('click', (e) => {
  const cardEl = e.target.closest('[data-card-id]');
  if (!cardEl) return;
  ensureAudio();
  const id = Number(cardEl.dataset.cardId);
  if (state.selected.has(id)) state.selected.delete(id);
  else state.selected.add(id);
  playSound('pick');
  renderHand();
});

els.playBtn.addEventListener('click', (e) => { e.currentTarget.blur(); ensureAudio(); submitPlay(); });
els.passBtn.addEventListener('click', (e) => { e.currentTarget.blur(); submitPass(); });
els.hintBtn.addEventListener('click', (e) => { e.currentTarget.blur(); ensureAudio(); applyHint(); });

function submitPlay() {
  if (!state.playerResolver) return;
  const sel = selectedCards();
  if (sel.length === 0) { showToast('请先点击选择要出的牌'); return; }
  const combo = analyzeCombo(sel);
  if (!combo) { showToast('所选牌不成牌型，请重新选择'); return; }
  if (state.lastPlay && state.lastPlay.player !== 0 && !canBeat(combo, state.lastPlay.combo)) {
    showToast(`管不上！需要同牌型、比 ${comboName(state.lastPlay.combo)} 更大的牌`);
    return;
  }
  const resolve = state.playerResolver;
  state.playerResolver = null;
  els.actionBar.hidden = true;
  resolve({ type: 'play', cards: sel });
}

function submitPass() {
  if (!state.playerResolver || !state.lastPlay) return;
  const resolve = state.playerResolver;
  state.playerResolver = null;
  els.actionBar.hidden = true;
  resolve({ type: 'pass' });
}

function applyHint() {
  const hint = findHint(state.hands[0], state.lastPlay ? state.lastPlay.combo : null, state.hintIndex);
  if (!hint) {
    showToast(state.lastPlay ? '没有能管上的牌，可以点“不出”' : '没有可用提示');
    playSound('pass');
    return;
  }
  state.hintIndex += 1;
  state.selected = new Set(hint.map((c) => c.id));
  playSound('pick');
  renderHand();
}

els.bidYes.addEventListener('click', (e) => { e.currentTarget.blur(); submitBid(true); });
els.bidNo.addEventListener('click', (e) => { e.currentTarget.blur(); submitBid(false); });
function submitBid(yes) {
  if (!state.bidResolver) return;
  const resolve = state.bidResolver;
  state.bidResolver = null;
  els.bidActions.hidden = true;
  resolve(yes);
}

function waitForHumanBid(isGrab) {
  return new Promise((resolve) => {
    state.bidResolver = resolve;
    els.bidTip.textContent = isGrab ? `是否抢地主？（当前倍数 ×${state.bidMultiplier}）` : '是否叫地主？';
    els.bidYes.textContent = isGrab ? '抢地主' : '叫地主';
    els.bidNo.textContent = isGrab ? '不抢' : '不叫';
    els.bidActions.hidden = false;
    els.bidYes.focus();
  });
}

function waitForHumanPlay() {
  return new Promise((resolve) => {
    state.playerResolver = resolve;
    state.hintIndex = 0;
    els.actionBar.hidden = false;
    els.passBtn.disabled = !state.lastPlay;
    updateSelectionInfo();
    setStatus(state.lastPlay ? `轮到你出牌：请管上${comboName(state.lastPlay.combo)}，或点“不出”` : '轮到你出牌：自由出牌，选好牌后点“出牌”');
  });
}

function cancelPending() {
  if (state.playerResolver) { const r = state.playerResolver; state.playerResolver = null; r({ type: 'cancelled' }); }
  if (state.bidResolver) { const r = state.bidResolver; state.bidResolver = null; r(false); }
  els.actionBar.hidden = true;
  els.bidActions.hidden = true;
}

// ---------------- 游戏流程 ----------------
async function newGame() {
  cancelPending();
  const token = ++state.gameToken;
  const alive = () => state.gameToken === token;

  state.hands = [[], [], []];
  state.bottomCards = [];
  state.landlordIndex = null;
  state.currentPlayer = 0;
  state.phase = 'bidding';
  state.lastPlay = null;
  state.passes = 0;
  state.playedTable = [null, null, null];
  state.selected = new Set();
  state.hintIndex = 0;
  state.bidMultiplier = 1;
  state.bombMultiplier = 1;
  state.playsCount = [0, 0, 0];
  $('endModal').hidden = true;
  els.bubble.hidden = true;
  renderAll();
  setStatus('正在发牌…');

  // 发牌（无人叫地主时重发）
  let starter = Math.floor(Math.random() * 3);
  while (alive()) {
    const deck = shuffle(createDeck());
    state.bottomCards = deck.slice(0, 3);
    state.hands = [0, 1, 2].map((i) => sortHand(deck.slice(3 + i * 17, 3 + (i + 1) * 17)));
    state.landlordIndex = null;
    state.bidMultiplier = 1;
    renderAll();
    playSound('deal');
    setStatus('牌已发好，开始叫地主…');
    await wait(600);
    if (!alive()) return;

    // 叫 / 抢地主
    let landlord = null;
    for (let k = 0; k < 3; k++) {
      const idx = (starter + k) % 3;
      state.currentPlayer = idx;
      renderAll();
      let wants;
      if (idx === 0) {
        setStatus(landlord !== null ? '是否抢地主？' : '是否叫地主？');
        wants = await waitForHumanBid(landlord !== null);
        if (!alive()) return;
      } else {
        await wait(650 + Math.random() * 500);
        if (!alive()) return;
        wants = aiWantsLandlord(state.hands[idx], landlord !== null);
        showBubble(`${PLAYER_NAMES[idx]}：${wants ? (landlord !== null ? '抢地主！' : '叫地主！') : '不叫'}`);
      }
      if (wants) {
        if (landlord !== null) state.bidMultiplier *= 2;
        landlord = idx;
        setStatus(`${PLAYER_NAMES[idx]} 成为地主${landlord !== idx ? '' : ''}（倍数 ×${state.bidMultiplier}）`);
        playSound('play');
      } else {
        setStatus(`${PLAYER_NAMES[idx]} 不叫`);
      }
      renderAll();
      await wait(450);
      if (!alive()) return;
    }

    if (landlord === null) {
      setStatus('无人叫地主，重新发牌…');
      showBubble('无人叫地主，重新发牌');
      starter = Math.floor(Math.random() * 3);
      await wait(1100);
      continue;
    }

    // 地主拿底牌
    state.landlordIndex = landlord;
    state.hands[landlord] = sortHand([...state.hands[landlord], ...state.bottomCards]);
    state.phase = 'playing';
    state.currentPlayer = landlord;
    state.lastPlay = null;
    state.passes = 0;
    state.playedTable = [null, null, null];
    renderAll();
    setStatus(`${PLAYER_NAMES[landlord]} 成为地主，获得底牌，开始出牌`);
    showBubble(landlord === 0 ? '你是地主，先出牌！' : `${PLAYER_NAMES[landlord]} 是地主，先出牌`, 2200);
    await wait(1000);
    if (!alive()) return;
    break;
  }

  // 出牌主循环
  let winner = null;
  while (alive()) {
    renderAll();
    let result;
    if (state.currentPlayer === 0) {
      result = await waitForHumanPlay();
      if (!alive() || result.type === 'cancelled') return;
    } else {
      setStatus(`${PLAYER_NAMES[state.currentPlayer]} 思考中…`);
      await wait(750 + Math.random() * 650);
      if (!alive()) return;
      const decision = aiDecide(state.hands[state.currentPlayer], {
        target: state.lastPlay ? { combo: state.lastPlay.combo, player: state.lastPlay.player } : null,
        selfIndex: state.currentPlayer,
        landlordIndex: state.landlordIndex,
        counts: state.hands.map((h) => h.length),
      });
      result = decision ? { type: 'play', cards: decision } : { type: 'pass' };
    }

    const cur = state.currentPlayer;
    if (result.type === 'pass') {
      state.playedTable[cur] = { pass: true };
      state.passes += 1;
      playSound('pass');
      if (cur !== 0) showBubble(`${PLAYER_NAMES[cur]}：不出`);
      setStatus(`${PLAYER_NAMES[cur]} 不出`);
      renderAll();

      if (state.passes >= 2 && state.lastPlay) {
        await wait(650);
        if (!alive()) return;
        // 回到最后出牌者，自由首出，清桌面出牌
        state.currentPlayer = state.lastPlay.player;
        state.lastPlay = null;
        state.passes = 0;
        state.playedTable = [null, null, null];
        if (state.currentPlayer === 0) setStatus('两家都不出，轮到你自由出牌');
      } else {
        state.currentPlayer = (cur + 1) % 3;
      }
      renderAll();
      continue;
    }

    // 出牌
    const cards = result.cards;
    const combo = analyzeCombo(cards);
    if (!combo || (state.lastPlay && state.lastPlay.player !== cur && !canBeat(combo, state.lastPlay.combo))) {
      // 理论上不会发生；防御性兜底：AI 决策非法/管不上时按“不出”处理，避免卡局
      console.warn('AI 决策无效，已改为不出', PLAYER_NAMES[cur], cards?.map((c) => c.rank));
      state.playedTable[cur] = { pass: true };
      state.passes += 1;
      if (state.passes >= 2 && state.lastPlay) {
        state.currentPlayer = state.lastPlay.player;
        state.lastPlay = null;
        state.passes = 0;
        state.playedTable = [null, null, null];
      } else {
        state.currentPlayer = (cur + 1) % 3;
      }
      renderAll();
      continue;
    }
    state.hands[cur] = sortHand(removeCards(state.hands[cur], cards));
    state.playedTable[cur] = { cards };
    state.lastPlay = { combo, cards, player: cur };
    state.passes = 0;
    state.playsCount[cur] += 1;
    if (cur === 0) state.selected.clear();

    if (combo.type === 'bomb' || combo.type === 'rocket') {
      state.bombMultiplier *= 2;
      playSound('bomb');
      showBubble(combo.type === 'rocket' ? '王炸！💥' : '炸弹！💥', 1600);
    } else {
      playSound('play');
    }
    setStatus(`${PLAYER_NAMES[cur]} 打出 ${comboName(combo)}${combo.type === 'bomb' || combo.type === 'rocket' ? '，倍数翻倍！' : ''}`);

    if (state.hands[cur].length === 0) { winner = cur; renderAll(); break; }

    state.currentPlayer = (cur + 1) % 3;
    renderAll();
    await wait(420);
  }

  if (!alive() || winner === null) return;
  finishGame(winner);
}

function finishGame(winner) {
  state.phase = 'finished';
  const landlord = state.landlordIndex;
  const landlordWin = winner === landlord;

  // 春天：地主获胜且农民从未成功出过牌；农民获胜且地主只成功出过 ≤1 次
  let spring = false;
  if (landlordWin) {
    spring = [0, 1, 2].filter((i) => i !== landlord).every((i) => state.playsCount[i] === 0);
  } else {
    spring = state.playsCount[landlord] <= 1;
  }
  const totalMult = state.bidMultiplier * state.bombMultiplier * (spring ? 2 : 1);
  const base = 100 * totalMult;
  const deltas = [0, 1, 2].map((i) => {
    const isLandlord = i === landlord;
    if (landlordWin) return isLandlord ? 2 * base : -base;
    return isLandlord ? -2 * base : base;
  });
  state.scores = state.scores.map((s, i) => s + deltas[i]);
  try { localStorage.setItem(SCORES_KEY, JSON.stringify(state.scores)); } catch { /* ignore */ }

  const winnerSideText = landlordWin ? '地主获胜！' : '农民获胜！';
  const youWin = (landlord === 0) === landlordWin;
  $('endBadge').textContent = youWin ? '🏆' : '😮';
  $('endTitle').textContent = youWin ? '🎉 你赢啦！' : '这局输了';
  $('endDesc').textContent = `${PLAYER_NAMES[winner]} 先出完牌，${winnerSideText}${spring ? ' 出现春天，倍数翻倍！' : ''}`;
  $('endRows').innerHTML = [0, 1, 2].map((i) => {
    const role = i === landlord ? '地主' : '农民';
    const cls = deltas[i] > 0 ? 'win' : deltas[i] < 0 ? 'lose' : '';
    const sign = deltas[i] > 0 ? '+' : '';
    return `<div class="end-row"><span>${PLAYER_NAMES[i]}（${role}）· 剩 ${state.hands[i].length} 张</span><span class="delta ${cls}">${sign}${deltas[i]}</span></div>`;
  }).join('');
  $('endTotal').innerHTML =
    `抢地主倍数 ×${state.bidMultiplier}　炸弹倍数 ×${state.bombMultiplier}` +
    `${spring ? '　春天 ×2' : ''}<br>合计倍数 ×${totalMult}，基础分 100 → 每份 ${base} 分` +
    `<br>当前累计积分：你 ${state.scores[0] > 0 ? '+' : ''}${state.scores[0]} · 小智 ${state.scores[1] > 0 ? '+' : ''}${state.scores[1]} · 小琳 ${state.scores[2] > 0 ? '+' : ''}${state.scores[2]}`;
  renderAll();
  setStatus(`牌局结束：${winnerSideText}（合计倍数 ×${totalMult}）`);
  showBubble(landlordWin ? '地主获胜！' : '农民获胜！', 2500);
  playSound(youWin ? 'win' : 'lose');
  $('endModal').hidden = false;
  $('againBtn').focus();
}

// ---------------- 顶部按钮 / 弹窗 / 快捷键 ----------------
$('restartBtn').addEventListener('click', (e) => { e.currentTarget.blur(); ensureAudio(); newGame(); });
$('againBtn').addEventListener('click', (e) => { e.currentTarget.blur(); ensureAudio(); newGame(); });
$('rulesBtn').addEventListener('click', (e) => { e.currentTarget.blur(); els.rulesModal.hidden = false; });
document.querySelector('[data-close-rules]').addEventListener('click', () => { els.rulesModal.hidden = true; });
els.rulesModal.addEventListener('click', (e) => { if (e.target === els.rulesModal) els.rulesModal.hidden = true; });

document.addEventListener('keydown', (e) => {
  // 字号快捷键（浏览器与 Electron 通用）：Ctrl/Cmd + + − 0
  if ((e.ctrlKey || e.metaKey) && !e.altKey) {
    if (e.key === '+' || e.key === '=') { e.preventDefault(); bumpFont(0.05); return; }
    if (e.key === '-' || e.key === '_') { e.preventDefault(); bumpFont(-0.05); return; }
    if (e.key === '0') { e.preventDefault(); applyFontScale(1); return; }
  }
  if (e.key === 'Escape') { els.rulesModal.hidden = true; return; }
  if (state.playerResolver) {
    if (e.key === 'Enter') { e.preventDefault(); submitPlay(); }
    else if (e.key === 'Backspace') { e.preventDefault(); submitPass(); }
    else if (e.key === 'h' || e.key === 'H') { e.preventDefault(); applyHint(); }
  }
});
document.addEventListener('pointerdown', () => ensureAudio(), { once: true });

// 初始化字体（恢复上次设置，默认 100%）
applyFontScale(parseFloat(localStorage.getItem(FONT_KEY) || '1') || 1);
renderScores();
newGame();
