// engine.js
// Lotto TD - round-based auto play
// ✅ 웨이브 타입 시스템: 매 스테이지 다양한 적 조합/특수 웨이브

import { createEconomyState } from "../systems/economy.js";
import { ENEMY_TYPES, ENEMY_KINDS, AFFIXES, GATES, makeEnemy, buildWavePlan, summarizePlan } from "../entities/enemies.js";
import {
  UNIT_TYPES,
  UNIT_DEFS,
  ITEM_RARITY,
  rarityName,
  rarityColor,
  rarityRank,
  nextRarity,
  rollUnitType,
  rollItemRarityForDraw,
  rollOptions,
  createUnit,
  formatOption,
  OPTION_KIND,
  optionKindName,
  optionDescription,
  targetPriorityName,
} from "../entities/units.js";

import {
  PASSIVE_NODES,
  PASSIVE_NODE_MAP,
  TREE_KEYS, TREE_NAMES, TREE_ICONS, TREE_COLORS,
  NODE_RARITY, RARITY_COLOR,
  NODE_POSITIONS, TREE_BOUNDS, TREE_CENTERS, TREE_DEPTH, ringRadius,
  loadMetaState,
  saveMetaState,
  computeSkillMods,
  getLevel, isUnlocked,
  canLevelUp, levelUpNode,
  canLevelDown, levelDownNode,
  canAllocateAny,
  levelCost, getTreeNodes,
} from "../systems/skills.js";

import { clamp, lerp, dist2, distToRectPerimeter, rollItemRarityBestOf, rollOptionsBestOf } from "./combat.js";
import { hideContextMenus, cycleSpeed, togglePause, toggleVfx, buildKeyboardShortcutHelpHTML } from "../ui/hud.js";
import { buildShopItems, buildTowerBuffItems } from "../systems/shop.js";

// --------------------
// Helpers
// --------------------

function fmtPct01(x) { return `${(x*100).toFixed(1)}%`; }
function fmtCells(x) { return `${x.toFixed(1)}칸`; }

function pickWeighted(items, weights) {
  let total = 0;
  for (const w of weights) total += w;
  const r = Math.random() * total;
  let acc = 0;
  for (let i = 0; i < items.length; i++) {
    acc += weights[i];
    if (r <= acc) return items[i];
  }
  return items[items.length - 1];
}

function shuffledCopy(arr) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

function safeText(s) {
  return String(s).replace(/[<>&"]/g, (ch) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;" }[ch]));
}

// --------------------
// Layout
// --------------------

function cellKey(r, c) { return `${r},${c}`; }

function createBoardLayout(viewW, viewH) {
  const gridSize = 5;
  const gap = 12;
  const gridW = Math.round(viewH * 0.88);
  const cell = Math.floor((gridW - (gridSize - 1) * gap) / gridSize);
  const gridWReal = gridSize * cell + (gridSize - 1) * gap;
  const gridX = Math.round((viewW - gridWReal) / 2);
  const gridY = Math.round((viewH - gridWReal) / 2);

  const cells = [];
  for (let r = 0; r < gridSize; r++) {
    for (let c = 0; c < gridSize; c++) {
      const x = gridX + c * (cell + gap);
      const y = gridY + r * (cell + gap);
      cells.push({ r, c, x, y, w: cell, h: cell });
    }
  }

  const innerX = gridX + 1 * (cell + gap);
  const innerY = gridY + 1 * (cell + gap);
  const innerW = 3 * cell + 2 * gap;
  const path = { x: innerX - gap / 2, y: innerY - gap / 2, w: innerW + gap, h: innerW + gap };
  const pxPerCell = cell + gap;

  const coreCell = cells.find((cc) => cc.r === 2 && cc.c === 2);
  const core = {
    x: coreCell.x + coreCell.w / 2,
    y: coreCell.y + coreCell.h / 2,
    r: Math.min(coreCell.w, coreCell.h) * 0.22,
  };

  // ── 고정 맵: 칸 사이 골목길 ──
  const pitch = cell + gap;
  const LX = [0, 1, 2, 3, 4, 5].map((i) => gridX - gap / 2 + i * pitch);
  const LY = [0, 1, 2, 3, 4, 5].map((j) => gridY - gap / 2 + j * pitch);
  const P = (i, j) => ({ x: LX[i], y: LY[j] });
  const OUT = 18;
  const ring = { x: LX[2], y: LY[2], w: pitch, h: pitch };   // 성 둘레 포위로
  const routes = {
    // 북문: 위쪽 골목 → 오른쪽 아래로 → 포위로(우하단 진입)
    N: makeRoute([{ x: LX[1], y: LY[0] - OUT }, P(1, 1), P(4, 1), P(4, 3), P(3, 3)], 2 * pitch),
    // 남문: 아래쪽 골목 → 왼쪽 위로 → 포위로(좌상단 진입)
    S: makeRoute([{ x: LX[4], y: LY[5] + OUT }, P(4, 4), P(1, 4), P(1, 2), P(2, 2)], 0),
    // 동문: 지름길 → 북문 길과 합류
    E: makeRoute([{ x: LX[5] + OUT, y: LY[2] }, P(4, 2), P(4, 3), P(3, 3)], 2 * pitch),
    // 서문: 지름길 → 남문 길과 합류
    W: makeRoute([{ x: LX[0] - OUT, y: LY[3] }, P(1, 3), P(1, 2), P(2, 2)], 0),
  };
  const gatePos = { N: P(1, 0), S: P(4, 5), E: P(5, 2), W: P(0, 3) };

  return { gridSize, gap, cell, gridX, gridY, gridW: gridWReal, cells, path, pxPerCell, core, LX, LY, ring, routes, gatePos };
}

function makeRoute(pts, ringStart) {
  const cum = [0];
  for (let i = 1; i < pts.length; i++) cum.push(cum[i - 1] + Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y));
  return { pts, cum, len: cum[cum.length - 1], ringStart };
}

function routePoint(rt, d) {
  const { pts, cum } = rt;
  if (d <= 0) return { x: pts[0].x, y: pts[0].y };
  if (d >= rt.len) { const q = pts[pts.length - 1]; return { x: q.x, y: q.y }; }
  let i = 1; while (i < cum.length - 1 && cum[i] < d) i++;
  const t = (d - cum[i - 1]) / Math.max(1e-6, cum[i] - cum[i - 1]);
  return { x: pts[i - 1].x + (pts[i].x - pts[i - 1].x) * t, y: pts[i - 1].y + (pts[i].y - pts[i - 1].y) * t };
}

function getCellAt(board, x, y) {
  for (const cell of board.cells) {
    if (x >= cell.x && x <= cell.x + cell.w && y >= cell.y && y <= cell.y + cell.h) return cell;
  }
  return null;
}

function rectPerimeter(path) { return 2 * (path.w + path.h); }

function pointOnRect(path, d) {
  const P = rectPerimeter(path);
  let t = ((d % P) + P) % P;
  if (t <= path.w) return { x: path.x + t, y: path.y };
  t -= path.w;
  if (t <= path.h) return { x: path.x + path.w, y: path.y + t };
  t -= path.h;
  if (t <= path.w) return { x: path.x + path.w - t, y: path.y + path.h };
  t -= path.w;
  return { x: path.x, y: path.y + path.h - t };
}

const VFX_INTENSITY_BASE = 0.55;   // 0.30 → 0.55 (VFX 전반 강화)
const DMG_FLOATERS_INTENSITY = 0.80; // 0.60 → 0.80 (데미지 숫자 더 선명하게)
const HOTZONE_COUNT_BASE = 6;
const HOTZONE_ASPD_BONUS_BASE = 0.12;
const HOTZONE_CRIT_BONUS_BASE = 0.06;
const REROLL_STREAK_NEED = 2;

const DIRS = { UP: "UP", DOWN: "DOWN", LEFT: "LEFT", RIGHT: "RIGHT" };

function shortNum(n) {
  const x = Math.floor(n);
  if (x >= 1_000_000) return (x / 1_000_000).toFixed(1).replace(/\.0$/, '') + 'm';
  if (x >= 1_000) return (x / 1_000).toFixed(1).replace(/\.0$/, '') + 'k';
  return String(x);
}

function makeStageStats(stage) {
  return { stage, dmg: new Map(), kills: new Map(), crits: new Map(), best: { rank: -1, rarity: null, type: null }, specials: 0 };
}

function clampInt(v, a, b) { const n = Math.round(v); return Math.max(a, Math.min(b, n)); }
function snap(x) { return Math.round(x); }

function lerpAngle(a, b, t) {
  const TAU = Math.PI * 2;
  let d = ((b - a) % TAU + TAU) % TAU;
  if (d > Math.PI) d -= TAU;
  return a + d * t;
}

function pathRectFromAnchor(board, r0, c0) {
  const pxPerCell = board.pxPerCell;
  const innerX = board.gridX + c0 * pxPerCell;
  const innerY = board.gridY + r0 * pxPerCell;
  const innerW = 3 * board.cell + 2 * board.gap;
  return { x: innerX - board.gap / 2, y: innerY - board.gap / 2, w: innerW + board.gap, h: innerW + board.gap };
}

// --------------------
// Engine
// --------------------

export async function initEngine() {
  const canvas = document.getElementById("gameCanvas");
  const ctx = canvas.getContext("2d");
  ctx.imageSmoothingEnabled = false;

  const stageArea = document.getElementById("stage-area");
  const elStage = document.getElementById("stage");
  const elCore = document.getElementById("core-hp");
  const elTCommon = document.getElementById("t-common");
  const elTRare = document.getElementById("t-rare");
  const elTLegend = document.getElementById("t-legend");
  const elAccXp = document.getElementById("acc-xp");
  const xpBadge = document.getElementById("xp-badge");

  const helpBtn = document.getElementById("help-btn");
  const skillBtn = document.getElementById("skill-btn");
  const speedBtn = document.getElementById("speed-btn");
  const vfxBtn = document.getElementById("vfx-btn");
  const pauseBtn = document.getElementById("pause-btn");
  const shopPanel = document.getElementById("shop-panel");
  const shopCommonItems = document.getElementById("shop-common-items");
  const shopRareItems = document.getElementById("shop-rare-items");
  const shopLegendItems = document.getElementById("shop-legend-items");
  const elShopCommon = document.getElementById("shop-common");
  const elShopRare = document.getElementById("shop-rare");
  const elShopLegend = document.getElementById("shop-legend");

  const sideUi = document.getElementById("side-ui");
  const dpsPanel = document.getElementById("dps-panel");

  // 모바일 전용 DOM
  const mobileTabShop  = document.getElementById("mob-tab-shop");
  const mobileTabDps   = document.getElementById("mob-tab-dps");
  const mobileTabCtrl  = document.getElementById("mob-tab-ctrl");
  const mobileTabPause = document.getElementById("mob-tab-pause");
  const mobSpeedIcon   = document.getElementById("mob-speed-icon");
  const mobPauseIcon   = document.getElementById("mob-pause-icon");
  const sheetOverlay   = document.getElementById("mobile-sheet-overlay");
  const sheetTabShop   = document.getElementById("sheet-tab-shop");
  const sheetTabDps    = document.getElementById("sheet-tab-dps");
  const dpsRows = [1, 2, 3].map((i) => ({
    name: document.getElementById(`dps-name-${i}`),
    val: document.getElementById(`dps-val-${i}`),
    bar: document.getElementById(`dps-bar-${i}`),
  }));

  const buyMenu = document.getElementById("buy-menu");
  const buyDrawBtn = document.getElementById("buy-draw");
  const buyCancelBtn = document.getElementById("buy-cancel");

  const tooltip = document.getElementById("tooltip-panel");
  const ttTitle = document.getElementById("tt-title");
  const ttSub = document.getElementById("tt-sub");
  const ttStats = document.getElementById("tt-stats");
  const ttOptions = document.getElementById("tt-options");
  const ttBuffs = document.getElementById("tt-buffs");
  const ttHint = document.getElementById("tt-hint");

  const modBtn = document.getElementById("mod-btn");
  const awakenBtn = document.getElementById("awaken-btn");
  const rerollBtn = document.getElementById("reroll-btn");
  const legendRerollBtn = document.getElementById("legend-reroll-btn");
  const typeRerollBtn = document.getElementById("type-reroll-btn");

  const helpOverlay = document.getElementById("help-overlay");
  const helpClose = document.getElementById("help-close");
  const helpBody = document.getElementById("help-body");

  const specialOverlay = document.getElementById("special-overlay");
  const specialCards = document.getElementById("special-cards");
  const specialRandomBtn = document.getElementById("special-random");

  const gameoverOverlay = document.getElementById("gameover-overlay");
  const gameoverSkillBtn = document.getElementById("gameover-skill-btn");
  const restartBtn = document.getElementById("restart-btn");
  const gameoverBody = document.getElementById("gameover-body");

  const skillOverlay = document.getElementById("skill-overlay");
  const skillCloseBtn = document.getElementById("skill-close");
  // skill-detail removed (replaced by floating skill-node-panel)
  const elSkillXp = document.getElementById("skill-xp");

  // ✅ 웨이브 타입 예고 UI 요소 (index.html에 추가됨)
  const waveTypeIndicator = document.getElementById("wave-type-indicator");
  const waveTypeName = document.getElementById("wave-type-name");
  const waveTypeDesc = document.getElementById("wave-type-desc");

  const logical = { w: 900, h: 600 };
  const LEGEND_REROLL_COMMON_COST_BASE = 5;
  const DPS_METER_WINDOW = 2.0;

  const meta = loadMetaState();
  let metaMods = computeSkillMods(meta);

  function syncMetaUI() {
    if (elAccXp) elAccXp.textContent = String(meta.xp ?? 0);
    const ready = canAllocateAny(meta);
    if (skillBtn) skillBtn.classList.toggle("ready", ready);
    if (xpBadge) xpBadge.classList.toggle("ready", ready);
    if (elSkillXp) elSkillXp.textContent = String(meta.xp ?? 0);
  }
  syncMetaUI();

  const LS_KEY_VFX = "lotto_vfx_enabled";
  function loadBoolLS(key, defVal) {
    try { const v = localStorage.getItem(key); if (v == null) return defVal; return v === "1" || v === "true"; } catch { return defVal; }
  }
  function saveBoolLS(key, val) {
    try { localStorage.setItem(key, val ? "1" : "0"); } catch {}
  }
  const initialVfxEnabled = loadBoolLS(LS_KEY_VFX, true);

  function resizeCanvasToDisplay() {
    const rect = canvas.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    const targetW = Math.max(2, Math.floor(rect.width * dpr));
    const targetH = Math.max(2, Math.floor(rect.height * dpr));
    if (canvas.width !== targetW || canvas.height !== targetH) { canvas.width = targetW; canvas.height = targetH; }
  }

  function fitCanvasCSS() {
    const rect = stageArea.getBoundingClientRect();
    const pad = 10;
    let availW = rect.width - pad * 2;
    try {
      const side = document.getElementById("side-ui");
      const st = window.getComputedStyle(stageArea);
      const dir = st.flexDirection || "row";
      const gap = parseFloat(st.gap || st.columnGap || "0") || 0;
      if (side && dir.startsWith("row")) {
        const sw = side.getBoundingClientRect().width;
        availW = Math.max(360, availW - sw - gap);
      }
    } catch {}
    const maxW = Math.min(1200, availW);
    const maxH = Math.min(820, rect.height - pad * 2);
    const aspect = logical.w / logical.h;
    let w = maxW, h = w / aspect;
    if (h > maxH) { h = maxH; w = h * aspect; }
    w = Math.max(360, w); h = w / aspect;
    canvas.style.width = `${Math.floor(w)}px`;
    canvas.style.height = `${Math.floor(h)}px`;
    resizeCanvasToDisplay();
    _bgGradLinear = null; _bgGradRadial = null; // 캔버스 크기 변경 시 그라디언트 캐시 무효화
    try { invalidateRenderCaches(); } catch {}
  }

  const ro = new ResizeObserver(() => fitCanvasCSS());
  ro.observe(stageArea);
  window.addEventListener("resize", () => fitCanvasCSS());
  requestAnimationFrame(() => fitCanvasCSS());

  // ---------------- state ----------------

  const state = {
    econ: createEconomyState(),
    stage: 1,
    coreHp: 20,
    coreHpMax: 20,
    gameOver: false,
    timeScale: 1,
    legendTypeBag: [],
    board: createBoardLayout(logical.w, logical.h),
    pathAnchor: { r0: 1, c0: 1 },
    shiftDir: DIRS.RIGHT,
    shiftRepeat: 0,
    pathShiftAnim: null,
    hotZones: new Map(),
    specialBoosts: new Map(),
    rerollStreak: { key: null, count: 0 },
    units: new Map(),
    enemies: [],
    bgParticles: [],
    beams: [],
    rings: [],
    puffs: [],
    slashes: [],   // 타격 순간 ×자 임팩트 마크
    floaters: [],
    screenShake: { t: 0, life: 0, strength: 0, seed: Math.random() * 1000, maxOffset: 12 },
    drag: { active: false, unit: null, fromKey: null, fromCell: null, x: 0, y: 0, hoverCell: null, hoverValid: false },
    dragCandidate: null,
    selectedKey: null,
    buyCell: null,
    roundPhase: "PREP",
    prepTimer: 3.0,
    wave: null,
    uiPause: false,
    userPause: false,
    vfxEnabled: initialVfxEnabled,
    pendingSpecial: null,
    pendingMod: null,      // { key, previewOpts, cost } — 개조 미리보기
    banner: { title: "", sub: "", t: 0 },
    stageStats: makeStageStats(1),
    stageFury: null,
    coreShield: false,        // R_CORE_SHIELD: 다음 코어 피격 1회 무효
    massPowerUsed: false,     // L_MASS_POWER: 런당 1회 제한
    msg: { text: "", t: 0 },

    // 웨이브 편성 계획
    nextPlan: null,
    currentPlan: null,
    gateOpenFx: null,
  };

  state.meta = meta;
  state.metaMods = metaMods;
  state.metaAwarded = false;
  state.lastXpGain = 0;

  state.hotZoneCount = HOTZONE_COUNT_BASE + (state.metaMods.hotCountAdd ?? 0);
  state.hotAspdBonus = HOTZONE_ASPD_BONUS_BASE + (state.metaMods.hotAspdAdd ?? 0);
  state.hotCritBonus = HOTZONE_CRIT_BONUS_BASE + (state.metaMods.hotCritAdd ?? 0);
  state.prepBase = Math.max(1.25, 3.0 - (state.metaMods.prepReduceSec ?? 0));
  state.prepTimer = state.prepBase;
  state.legendRerollCommonCost = Math.max(1, LEGEND_REROLL_COMMON_COST_BASE - (state.metaMods.legendRerollDiscount ?? 0));
  state.coreHp = Math.max(1, state.coreHp + Math.round(state.metaMods.coreHpAdd ?? 0));
  state.coreHpMax = state.coreHp;
  state.econ.tickets.common += Math.round(state.metaMods.startCommonAdd ?? 0);
  state.econ.tickets.rare += Math.round(state.metaMods.startRareAdd ?? 0);
  state.econ.tickets.legend += Math.round(state.metaMods.startLegendAdd ?? 0);

  // 배경 파티클 초기화
  (function initBgParticles() {
    const count = 55;
    for (let i = 0; i < count; i++) {
      state.bgParticles.push({
        x: Math.random() * logical.w,
        y: Math.random() * logical.h,
        vx: (Math.random() - 0.5) * 14,
        vy: (Math.random() - 0.5) * 14,
        r: 0.8 + Math.random() * 1.6,
        a: 0.10 + Math.random() * 0.22,
        pulse: Math.random() * Math.PI * 2,
        pulseSpeed: 0.5 + Math.random() * 1.2,
        color: Math.random() < 0.55 ? "#74c0fc" : Math.random() < 0.5 ? "#b197fc" : "#63e6be",
      });
    }
  })();

  const ALL_UNIT_TYPES = Object.values(UNIT_TYPES);

  function refillLegendTypeBag() { state.legendTypeBag = shuffledCopy(ALL_UNIT_TYPES); }

  function pickLegendUnitType(excludeType) {
    if (!Array.isArray(state.legendTypeBag) || state.legendTypeBag.length === 0) refillLegendTypeBag();
    let guard = state.legendTypeBag.length;
    while (guard-- > 0) {
      const t = state.legendTypeBag.pop();
      if (t !== excludeType) return t;
      state.legendTypeBag.unshift(t);
    }
    const pool = ALL_UNIT_TYPES.filter((t) => t !== excludeType);
    return pool[Math.floor(Math.random() * pool.length)] || excludeType || ALL_UNIT_TYPES[0];
  }

  // ---------------- UI helpers ----------------

  const elCoreHpBar = document.getElementById("core-hp-bar");

  function syncTopUI() {
    elStage.textContent = String(state.stage);
    elCore.textContent = String(state.coreHp);
    elTCommon.textContent = String(state.econ.tickets.common);
    elTRare.textContent = String(state.econ.tickets.rare);
    elTLegend.textContent = String(state.econ.tickets.legend);
    if (elShopCommon) elShopCommon.textContent = String(state.econ.tickets.common);
    if (elShopRare) elShopRare.textContent = String(state.econ.tickets.rare);
    if (elShopLegend) elShopLegend.textContent = String(state.econ.tickets.legend);
    // 섹션 내 서브 카운트 동기화
    const elSC=document.getElementById("shop-common-count"); if(elSC) elSC.textContent=String(state.econ.tickets.common);
    const elSR=document.getElementById("shop-rare-count");   if(elSR) elSR.textContent=String(state.econ.tickets.rare);
    const elSL=document.getElementById("shop-legend-count"); if(elSL) elSL.textContent=String(state.econ.tickets.legend);
    // ✅ 코어 HP 바 업데이트
    if (elCoreHpBar) {
      const pct = clamp(state.coreHp / (state.coreHpMax || 20), 0, 1);
      elCoreHpBar.style.width = `${Math.round(pct * 100)}%`;
      elCoreHpBar.classList.toggle("danger", pct < 0.30);
      elCoreHpBar.classList.toggle("warning", pct >= 0.30 && pct < 0.60);
    }
    syncMetaUI();
    speedBtn.textContent = `${state.timeScale}x`;
    // 모바일 탭바 아이콘 동기화
    if (mobSpeedIcon) mobSpeedIcon.textContent = `${state.timeScale}x`;
    if (mobPauseIcon) mobPauseIcon.textContent = state.userPause ? "▶" : "⏸";
    if (mobileTabPause) mobileTabPause.classList.toggle("active", !!state.userPause);
    if (vfxBtn) {
      const on = !!state.vfxEnabled;
      vfxBtn.textContent = on ? "FX ON" : "FX OFF";
      vfxBtn.classList.toggle("active", on);
      vfxBtn.classList.toggle("off", !on);
    }
    if (pauseBtn) {
      pauseBtn.textContent = state.userPause ? "▶" : "⏸";
      pauseBtn.classList.toggle("active", !!state.userPause);
    }
    renderShopPanel();
    updateWaveTypeUI();
  }

  // 웨이브 예고 UI (상단 바)
  function planIconCounts(plan) {
    const m = new Map();
    for (const sq of plan.squads) for (const u of sq.units) {
      const k = ENEMY_KINDS[u.kind]; if (!k) continue;
      const ic = u.champion ? "⭐" : k.icon;
      m.set(ic, (m.get(ic) || 0) + 1);
    }
    return [...m.entries()];
  }
  function gateName(id) { return GATES.find((g) => g.id === id)?.name ?? id; }

  function updateWaveTypeUI() {
    if (!waveTypeIndicator) return;
    const prep = state.roundPhase === "PREP";
    const plan = prep ? state.nextPlan : state.currentPlan;
    if (!plan) { waveTypeIndicator.style.display = "none"; return; }
    const col = plan.boss ? "#ff8a7a" : plan.champion ? "#ffd43b" : "#e6be5a";
    waveTypeIndicator.style.display = "flex";
    waveTypeIndicator.style.borderColor = `${col}88`;
    waveTypeIndicator.style.background = `${col}14`;
    const parts = planIconCounts(plan).map(([ic, n]) => `${ic}${n}`).join(" ");
    const gates = plan.gates.map(gateName).join("·");
    if (waveTypeName) {
      waveTypeName.textContent = plan.boss ? "👑 보스전" : prep ? "다음 웨이브" : `ROUND ${plan.stage}`;
      waveTypeName.style.color = col;
    }
    if (waveTypeDesc) waveTypeDesc.textContent = `${parts} · ${gates}${plan.treasure ? " · 💰보물!" : ""}`;
  }

  // ---------------- DPS meter ----------------
  const dpsUi = { last: 0 };

  function fmtCompact(n) {
    const v = Math.max(0, Math.floor(n || 0));
    if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(2)}m`;
    if (v >= 10_000) return `${(v / 1_000).toFixed(1)}k`;
    if (v >= 1_000) return `${(v / 1_000).toFixed(2)}k`;
    return String(v);
  }

  function updateDpsMeters(dt) {
    const decay = Math.exp(-dt / DPS_METER_WINDOW);
    for (const [, u] of state.units) u.dpsMeter = (u.dpsMeter || 0) * decay;
  }

  function updateDpsMeterUI(force = false) {
    if (!dpsPanel || !dpsRows || dpsRows.length === 0) return;
    const now = perfNow() / 1000;
    if (!force && now - dpsUi.last < 0.15) return;
    dpsUi.last = now;
    const list = [];
    for (const [, u] of state.units) {
      if (u.isSupport) continue;
      list.push({ u, dps: (u.dpsMeter || 0) / DPS_METER_WINDOW, total: u.totalDamage || 0 });
    }
    list.sort((a, b) => b.dps - a.dps);
    const top = list[0]?.dps || 0.0001;
    for (let i = 0; i < 3; i++) {
      const row = dpsRows[i];
      if (!row) continue;
      const it = list[i];
      if (!it || it.dps <= 0.01) {
        if (row.name) row.name.textContent = "—";
        if (row.val) row.val.textContent = "0/s";
        if (row.bar) { row.bar.style.width = "0%"; row.bar.style.opacity = "0.35"; }
        continue;
      }
      if (row.name) row.name.textContent = `${rarityName(it.u.itemRarity)} ${it.u.name}`;
      if (row.val) row.val.textContent = `${Math.round(it.dps)}/s · ${fmtCompact(it.total)}`;
      if (row.bar) {
        row.bar.style.width = `${clamp((it.dps / top) * 100, 0, 100).toFixed(1)}%`;
        row.bar.style.opacity = "0.85";
        row.bar.style.background = rarityColor(it.u.itemRarity);
      }
    }
  }

  // ── 모바일 UI 헬퍼 ──
  function isMobileUI() { return window.innerWidth <= 640; }

  function openMobileSheet(tab) {
    if (!sideUi) return;
    sideUi.dataset.tab = tab;
    sideUi.classList.add("sheet-open");
    if (sheetOverlay) sheetOverlay.classList.add("visible");
    if (sheetTabShop) sheetTabShop.classList.toggle("active", tab === "shop");
    if (sheetTabDps)  sheetTabDps.classList.toggle("active",  tab === "dps");
    if (mobileTabShop) mobileTabShop.classList.toggle("active", tab === "shop");
    if (mobileTabDps)  mobileTabDps.classList.toggle("active",  tab === "dps");
  }

  function closeMobileSheet() {
    if (!sideUi) return;
    sideUi.classList.remove("sheet-open");
    if (sheetOverlay) sheetOverlay.classList.remove("visible");
    if (mobileTabShop) mobileTabShop.classList.remove("active");
    if (mobileTabDps)  mobileTabDps.classList.remove("active");
  }

  function hideMenus() {
    buyMenu.classList.add("hidden");
    tooltip.classList.add("hidden");
    state.buyCell = null;
    state.selectedKey = null;
  }

  function clampMenuToViewport(el, x, y) {
    const pad = 10;
    el.style.left = "0px"; el.style.top = "0px";
    el.classList.remove("hidden");
    if (isMobileUI()) {
      // 모바일: 탭바 위 화면 중앙 하단 고정
      el.style.position = "fixed";
      el.style.bottom   = "66px";   // 탭바(56) + 여백(10)
      el.style.top      = "";
      el.style.left     = "50%";
      el.style.transform = "translateX(-50%)";
      el.style.width    = "calc(100vw - 24px)";
      el.style.maxWidth = "420px";
      return;
    }
    // PC: 기존 포인터 위치 기반
    el.style.position  = "fixed";
    el.style.bottom    = "";
    el.style.transform = "";
    el.style.width     = "";
    el.style.maxWidth  = "";
    const r = el.getBoundingClientRect();
    const vw = window.innerWidth, vh = window.innerHeight;
    el.style.left = `${Math.floor(clamp(x, pad, vw - r.width - pad))}px`;
    el.style.top  = `${Math.floor(clamp(y, pad, vh - r.height - pad))}px`;
  }

  function showBuyMenu(clientX, clientY, cell) {
    state.buyCell = cell;
    tooltip.classList.add("hidden");
    buyDrawBtn.disabled = state.econ.tickets.common <= 0;
    clampMenuToViewport(buyMenu, clientX, clientY);
  }

  // ---------------- Moving Rail & Hotzones ----------------

  function dirVec(dir) {
    switch (dir) {
      case DIRS.UP: return { x: 0, y: -1 };
      case DIRS.DOWN: return { x: 0, y: 1 };
      case DIRS.LEFT: return { x: -1, y: 0 };
      case DIRS.RIGHT: return { x: 1, y: 0 };
      default: return { x: 0, y: 0 };
    }
  }

  function dirArrow(dir) {
    switch (dir) {
      case DIRS.UP: return "↑"; case DIRS.DOWN: return "↓";
      case DIRS.LEFT: return "←"; case DIRS.RIGHT: return "→";
      default: return "·";
    }
  }

  function canMoveAnchor(r0, c0, dir) {
    const v = dirVec(dir);
    return r0 + v.y >= 0 && r0 + v.y <= 2 && c0 + v.x >= 0 && c0 + v.x <= 2;
  }

  function pickNextShiftDir() {
    const dirs = [DIRS.UP, DIRS.DOWN, DIRS.LEFT, DIRS.RIGHT];
    const a = state.pathAnchor;
    const valid = dirs.filter((d) => canMoveAnchor(a.r0, a.c0, d));
    if (valid.length === 0) return DIRS.RIGHT;
    const blocked = state.shiftRepeat >= 2 ? state.shiftDir : null;
    const pool = blocked ? valid.filter((d) => d !== blocked) : valid;
    const finalPool = pool.length > 0 ? pool : valid;
    return finalPool[Math.floor(Math.random() * finalPool.length)];
  }

  // 다음 스테이지 준비 (고정 맵: HOT ZONE 재배치 + 웨이브 편성 예고 + 성문 개방)
  function applyShiftForUpcomingStage() {
    rollHotZones();
    state.specialBoosts.clear();
    state.nextPlan = buildWavePlan(state.stage);
    const opened = GATES.find((g) => g.openStage > 1 && g.openStage === state.stage);
    if (opened) {
      state.gateOpenFx = { id: opened.id, t: 4.0 };
      state.msg = { text: `⚠ ${opened.name}이 뚫렸다!`, t: 2.2 };
      invalidateSceneLayer();
    }
  }

  function roadSamples() {
    const b = state.board, pts = [];
    const open = new Set(GATES.filter((g) => state.stage >= g.openStage).map((g) => g.id));
    const addSeg = (a, c) => { const L = Math.hypot(c.x - a.x, c.y - a.y), n = Math.max(1, Math.round(L / 18)); for (let i = 0; i <= n; i++) pts.push({ x: a.x + (c.x - a.x) * i / n, y: a.y + (c.y - a.y) * i / n }); };
    for (const [id, rt] of Object.entries(b.routes)) { if (!open.has(id)) continue; for (let i = 1; i < rt.pts.length; i++) addSeg(rt.pts[i - 1], rt.pts[i]); }
    const R = b.ring, rc = [{ x: R.x, y: R.y }, { x: R.x + R.w, y: R.y }, { x: R.x + R.w, y: R.y + R.h }, { x: R.x, y: R.y + R.h }];
    for (let i = 0; i < 4; i++) addSeg(rc[i], rc[(i + 1) % 4]);
    return pts;
  }

  function rollHotZones() {
    state.hotZones.clear();
    const b = state.board;
    const samples = roadSamples();
    const cand = [];
    for (const cell of b.cells) {
      if (cell.r === 2 && cell.c === 2) continue;
      const cx = cell.x + cell.w / 2, cy = cell.y + cell.h / 2;
      let n = 0; for (const p of samples) if (Math.hypot(p.x - cx, p.y - cy) < b.pxPerCell * 0.62) n++;
      cand.push({ key: cellKey(cell.r, cell.c), w: 0.15 + n });
    }
    const hzCount = Math.max(2, state.hotZoneCount ?? HOTZONE_COUNT_BASE);
    const pool = cand.slice();
    while (state.hotZones.size < hzCount && pool.length) {
      const k = pickWeighted(pool.map((p) => p.key), pool.map((p) => p.w));
      const idx = pool.findIndex((p) => p.key === k); if (idx >= 0) pool.splice(idx, 1);
      state.hotZones.set(k, Math.random() < 0.60 ? "ASPD" : "CRIT");
    }
  }

  function hotKindForKey(key) { return state.hotZones.get(key) || null; }
  function isHotKey(key) { return state.hotZones.has(key); }
  function hotMulForKey(key) { const b = state.specialBoosts.get(key); if (!b) return 1; if (b.stage !== state.stage) return 1; return b.hotMul ?? 1; }

  function applyRarityBoost(r, boost) {
    let out = r;
    const n = Math.max(0, Math.min(2, boost | 0));
    for (let i = 0; i < n; i++) out = nextRarity(out);
    return out;
  }

  function optionBoostForUnit(u) { return Math.max(0, Math.min(2, (u && u.optBoost) ? (u.optBoost | 0) : 0)); }
  function optionCapRarityForUnit(u) { return applyRarityBoost(u.itemRarity, optionBoostForUnit(u)); }

  function stageModsForUnit(key, u) {
    let cdMul = 1.0, critAdd = 0.0, dmgMul = 1.0;
    const hk = hotKindForKey(key);
    if (hk) {
      const mul = hotMulForKey(key);
      if (hk === "ASPD") cdMul = clamp(1 - (state.hotAspdBonus ?? HOTZONE_ASPD_BONUS_BASE) * mul, 0.55, 1.0);
      else critAdd = (state.hotCritBonus ?? HOTZONE_CRIT_BONUS_BASE) * mul;
    }
    if (state.stageFury && state.stageFury.stage === state.stage) {
      cdMul *= (state.stageFury.cdMul ?? 1.0);
      dmgMul *= (state.stageFury.dmgMul ?? 1.0);
    }
    cdMul = clamp(cdMul, 0.40, 1.0);
    return { cdMul, critAdd, dmgMul };
  }

  function applyMetaToUnit(u) {
    if (!u) return;
    const m = state.metaMods;
    if (!m) return;
    u.damage = Math.max(1, Math.round(u.damage * (1 + (m.dmgPct ?? 0))));
    const def = UNIT_DEFS[u.type] || {};
    const floorCd = def.cooldownFloor ?? 0.22;
    u.cooldown = Math.max(floorCd, u.cooldown * clamp(1 - (m.cdReducePct ?? 0), 0.55, 1.0));
    u.cd = Math.min(u.cd ?? 0, u.cooldown);
    u.critChance = clamp((u.critChance ?? 0) + (m.critChanceAdd ?? 0), 0, 0.95);
    u.critMult = Math.max(1.1, (u.critMult ?? 1.5) + (m.critMultAdd ?? 0));
    if (m.penAdd) u.penetration = Math.max(0, (u.penetration || 0) + m.penAdd);
  }

  function maybeUpgradeRarityOnce(r, chance) {
    if (!chance || chance <= 0) return r;
    if (Math.random() >= chance) return r;
    return nextRarity(r);
  }

  function applyRarityUpChances(r) {
    const ch = clamp(state.metaMods?.rarityUpChance ?? 0, 0, 0.25);
    let out = maybeUpgradeRarityOnce(r, ch);
    out = maybeUpgradeRarityOnce(out, ch * 0.35);
    return out;
  }

  function rollItemRarityForDrawWithMeta() { return applyRarityUpChances(rollItemRarityForDraw()); }

  function rarityClass(r) {
    switch (r) {
      case ITEM_RARITY.NORMAL: return "r-normal"; case ITEM_RARITY.MAGIC: return "r-magic";
      case ITEM_RARITY.RARE: return "r-rare"; case ITEM_RARITY.LEGENDARY: return "r-legend";
      case ITEM_RARITY.UNIQUE: return "r-unique"; case ITEM_RARITY.MYTHIC: return "r-mythic";
      default: return "r-normal";
    }
  }

  function buildTooltip(unit) {
    const rName = rarityName(unit.itemRarity);
    const title = `${rName} ${unit.name}`;
    const color = rarityColor(unit.itemRarity);
    ttTitle.innerHTML = `<span class="${rarityClass(unit.itemRarity)}">${safeText(title)}</span>`;
    ttSub.textContent = UNIT_DEFS[unit.type]?.desc ?? "";
    const lines = [];
    if (unit.isSupport) {
      lines.push(`역할: 지원`);
      lines.push(`오라: 사거리 x${(unit.auraProvideRangeMul||1.2).toFixed(2)} / 치명 x${(unit.auraProvideCritChanceMul||1.2).toFixed(2)}`);
    } else {
      const aps = 1 / unit.cooldown;
      lines.push(`공격력: ${unit.damage}`);
      lines.push(`공격 속도: 초당 ${aps.toFixed(2)}회 (${unit.cooldown.toFixed(2)}초마다)`);
      lines.push(`사거리: ${fmtCells(unit.rangeCells)}`);
      lines.push(`방어 관통: ${Number(unit.penetration||0).toFixed(1)}`);
      lines.push(`공격 대상: ${targetPriorityName(unit.targetPriority)}`);
      lines.push(`치명타: 확률 ${(unit.critChance*100).toFixed(1)}% / 피해 x${unit.critMult.toFixed(2)}`);
    }
    if (!unit.isSupport) {
      if (unit.multiShots > 0) lines.push(`동시 공격 대상: +${unit.multiShots}`);
      if (unit.ricochet > 0) lines.push(`튕김: ${unit.ricochet}번 (튕길 때마다 피해 ${(unit.ricochetFactor*100).toFixed(0)}%)`);
      if (unit.blastRadiusCells > 0) lines.push(`폭발: 범위 ${fmtCells(unit.blastRadiusCells)} / 주변 피해 ${(unit.splashMul*100).toFixed(0)}%`);
      if (unit.slowDuration > 0) lines.push(`둔화: ${unit.slowDuration.toFixed(1)}초 / 이동속도 -${Math.round((1-unit.slowFactor)*100)}%`);
      if (unit.executeBonus > 0) lines.push(`마무리 일격: 체력 35% 이하 적 피해 +${Math.round(unit.executeBonus*100)}%`);
      if (unit.pressureDmg > 0) lines.push(`성벽 수호: 성에 가까운 적 피해 최대 +${Math.round(unit.pressureDmg*100)}%`);
      if (unit.maxHpPctDmg > 0) lines.push(`적중 시 적 최대 체력의 ${fmtPct01(unit.maxHpPctDmg)} 추가 피해`);
      if (unit.igniteChance > 0) lines.push(`🔥 불태움: ${Math.round(unit.igniteChance*100)}% 확률 / 3초간 공격력의 ${Math.round(unit.igniteDmgRatio*600)}%`);
      if (unit.curseDmgMul > 0) lines.push(`💀 저주: ${Math.round(unit.curseChance*100)}% 확률 / 받는 피해 +${Math.round(unit.curseDmgMul*100)}%`);
      if (unit.doubleStrikeChance > 0) lines.push(`⚡ 연속 공격: ${Math.round(unit.doubleStrikeChance*100)}% 확률`);
      if (unit.pierce > 0) lines.push(`🎯 꿰뚫기: 뒤쪽 적 ${unit.pierce}명`);
      if (unit.magSize > 0) lines.push(`탄창: ${unit.magAmmo}/${unit.magSize} / 재장전 ${unit.reloadTime.toFixed(1)}s`);
      if (unit.overheatMax > 0) lines.push(`과열: ${unit.overheatShots}/${unit.overheatMax} / 냉각 ${unit.overheatCool.toFixed(1)}s`);
      if (unit.auraOn) lines.push(`오라 버프 ON: 사거리 x${unit.auraRangeMul.toFixed(2)} / 치명 x${unit.auraCritChanceMul.toFixed(2)}`);
    }
    ttStats.textContent = lines.join("\n");

    // ── 옵션 표시: 핀 버튼 + 이전/현재 비교 ──
    const isMythic = unit.itemRarity === ITEM_RARITY.MYTHIC;
    const key = cellKey(unit.r, unit.c);
    const pm = state.pendingMod && state.pendingMod.key === key ? state.pendingMod : null;
    const pins = Array.isArray(unit.pinnedOptionIdxs) ? unit.pinnedOptionIdxs : [];
    const prevOpts = unit.prevOptions && unit.prevOptionsTimer > 0 ? unit.prevOptions : null;

    if (pm) {
      // 개조 미리보기 모드: 현재 vs 예정 옵션 나란히
      let previewHtml = `<div class="mod-preview-banner">⚡ 개조 미리보기 (레어 ${pm.cost}개)</div>`;
      const maxLen = Math.max(unit.options.length, pm.previewOpts.length);
      for (let i = 0; i < maxLen; i++) {
        const cur = unit.options[i]; const nxt = pm.previewOpts[i];
        const isPinned = pins.includes(i);
        const oldPart = cur
          ? `<div class="mod-opt-old">${safeText(formatOption(cur))}</div>`
          : `<div class="mod-opt-old" style="opacity:0.2;">—</div>`;
        const newPart = nxt
          ? `<div class="mod-opt-new"><span class="mod-arrow">→</span><span style="color:${rarityColor(nxt.rarity)};font-weight:${rarityRank(nxt.rarity)>=3?800:600};">${isPinned?"📌 ":""}${safeText(formatOption(nxt))}</span></div>`
          : "";
        previewHtml += `<div class="mod-opt-row${isPinned?" mod-pinned":""}">${oldPart}${newPart}</div>`;
      }
      previewHtml += `<div class="mod-preview-actions"><button id="mod-accept-btn">✓ 수락</button><button id="mod-cancel-btn">✗ 취소</button></div>`;
      ttOptions.innerHTML = previewHtml;
      const acceptBtn = document.getElementById("mod-accept-btn");
      const cancelBtn = document.getElementById("mod-cancel-btn");
      if (acceptBtn) acceptBtn.addEventListener("click", () => acceptModPreview());
      if (cancelBtn) cancelBtn.addEventListener("click", () => cancelModPreview());
    } else {
      // 일반 모드: 핀 버튼 + before/after 비교 화살표
      let optHtml = "";
      for (let i = 0; i < unit.options.length; i++) {
        const opt = unit.options[i];
        const isPinned = pins.includes(i);
        const pinLabel = isPinned ? "📌" : "📍";
        const pinTip = isPinned ? "고정 해제" : "개조 시 유지";
        let changeArrow = "";
        if (prevOpts && prevOpts[i]) {
          const pv = prevOpts[i];
          if (rarityRank(opt.rarity) > rarityRank(pv.rarity) || opt.value > pv.value + 0.001) changeArrow = `<span class="opt-up">▲</span>`;
          else if (rarityRank(opt.rarity) < rarityRank(pv.rarity) || opt.value < pv.value - 0.001) changeArrow = `<span class="opt-dn">▼</span>`;
          else changeArrow = `<span class="opt-eq">─</span>`;
        }
        const fw = rarityRank(opt.rarity)>=3?800:600;
        optHtml += `<div class="opt-row"><button class="pin-btn" data-pin="${i}" title="${safeText(pinTip)}">${pinLabel}</button><span style="color:${rarityColor(opt.rarity)};font-weight:${fw};">${changeArrow}${safeText(formatOption(opt))}</span></div>`;
      }
      ttOptions.innerHTML = optHtml;
      // 핀 이벤트 위임
      ttOptions.querySelectorAll(".pin-btn").forEach(btn => {
        btn.addEventListener("click", () => {
          const idx = Number(btn.dataset.pin);
          const u2 = state.units.get(state.selectedKey); if (!u2) return;
          if (!Array.isArray(u2.pinnedOptionIdxs)) u2.pinnedOptionIdxs = [];
          const pos = u2.pinnedOptionIdxs.indexOf(idx);
          if (pos >= 0) u2.pinnedOptionIdxs.splice(pos, 1);
          else if (u2.pinnedOptionIdxs.length < 2) u2.pinnedOptionIdxs.push(idx); // 최대 2핀
          else { state.msg={text:"최대 2개까지 고정 가능",t:0.8}; }
          buildTooltip(u2);
        });
      });
    }

    const hk = hotKindForKey(key);
    const hotMul = hotMulForKey(key);
    const ha = state.hotAspdBonus ?? HOTZONE_ASPD_BONUS_BASE;
    const hc = state.hotCritBonus ?? HOTZONE_CRIT_BONUS_BASE;
    const hotLine = hk ? (hk==="ASPD" ? `HOT ZONE: 공속 +${Math.round(ha*100*hotMul)}%` : `HOT ZONE: 치명 +${Math.round(hc*100*hotMul)}%p`) : "";
    const streak = state.rerollStreak.key === key ? state.rerollStreak.count : 0;
    const nextCount = (state.rerollStreak.key===key ? (streak+1) : 1);
    const bestOfBase = (nextCount>=REROLL_STREAK_NEED) ? 3 : (nextCount>=1 ? 2 : 1);
    const bestOfBonus = state.metaMods?.streakBestOfBonus ?? 0;
    const bestOfNext = Math.min(4, bestOfBase+bestOfBonus);
    const bonusHint = streak < REROLL_STREAK_NEED ? `베스트오브${bestOfNext}` : "";
    const streakLine = (streak>=REROLL_STREAK_NEED)
      ? `연속 리롤: <b style="color:#ffd43b;">SPECIAL 준비 완료!</b>`
      : (streak>=1 ? `연속 리롤: ${streak}/${REROLL_STREAK_NEED} (${bonusHint})` : `연속 리롤: 0/${REROLL_STREAK_NEED}`);
    const ob = optionBoostForUnit(unit);
    const optBoostLine = ob > 0 ? `옵션 각인: <b style="color:${rarityColor(nextRarity(unit.itemRarity))};">+${ob}</b>` : "";

    // 핀 현황 표시
    const pinCount = pins.length;
    const modCost = 1 + pinCount;
    const modLabel = pinCount > 0 ? `개조 (레어${modCost})` : "개조";

    // ── 타워 버프 버튼 렌더링 ──
    if (ttBuffs) {
      const BUFF_CUR_COLOR = { common:"#adb5bd", rare:"#ffd43b", legend:"#ff8787" };
      const BUFF_CUR_LABEL = { common:"⚪", rare:"🟡", legend:"🔴" };
      const buffItems = buildTowerBuffItems(state);
      ttBuffs.innerHTML = buffItems.map(it => {
        const dis = it.enabled ? "" : "disabled";
        const col = BUFF_CUR_COLOR[it.currency] ?? "#aaa";
        const lbl = BUFF_CUR_LABEL[it.currency] ?? "";
        return `<button class="tt-buff-btn tt-buff-btn--${it.currency}" data-shopid="${it.id}" data-cur="${it.currency}" ${dis}>`
          + `<span class="tt-buff-icon">${it.icon}</span>`
          + `<span class="tt-buff-name">${safeText(it.title)}</span>`
          + `<span class="tt-buff-cost" style="color:${col}">${lbl}${it.cost}</span>`
          + `</button>`;
      }).join("");
    }

    const typeRerollBtn = document.getElementById("type-reroll-btn");
    modBtn.textContent = pm ? "개조 수락" : modLabel;
    modBtn.disabled = pm ? state.econ.tickets.rare < (pm.cost) : state.econ.tickets.rare < modCost;
    if (typeRerollBtn) typeRerollBtn.disabled = state.econ.tickets.common <= 0 || state.econ.tickets.rare <= 0;
    awakenBtn.disabled = isMythic || state.econ.tickets.legend <= 0;
    rerollBtn.disabled = state.econ.tickets.common <= 0;
    legendRerollBtn.disabled = isMythic || state.econ.tickets.legend <= 0 || state.econ.tickets.common < (state.legendRerollCommonCost ?? LEGEND_REROLL_COMMON_COST_BASE);
    ttHint.innerHTML = `<span style="color:${color}; font-weight:800;">${rName}</span> 리롤=일반 · 타입고정=일반+레어 · 개조=레어${modCost>1?modCost:""} · 각성=전설`
      + (hotLine ? `<br/>${hotLine}` : "")
      + (optBoostLine ? `<br/>${optBoostLine}` : "")
      + `<br/>${streakLine}`
      + (pinCount > 0 ? `<br/><span style="color:#74c0fc;">📌 ${pinCount}개 고정 (개조 시 유지, 비용 +${pinCount}레어)</span>` : "")
      + (isMythic ? `<br/><b style="color:${rarityColor(ITEM_RARITY.MYTHIC)};">신화는 각성/전설리롤 불가</b>` : "");
  }

  function showTooltip(clientX, clientY, key) {
    const unit = state.units.get(key);
    if (!unit) return;
    // 다른 타워 선택 시 개조 미리보기 초기화
    if (state.pendingMod && state.pendingMod.key !== key) state.pendingMod = null;
    state.selectedKey = key;
    buyMenu.classList.add("hidden");
    buildTooltip(unit);
    clampMenuToViewport(tooltip, clientX, clientY);
  }

  function openHelp() { helpBody.innerHTML = buildHelpHTML(); helpOverlay.classList.remove("hidden"); }
  function closeHelp() { helpOverlay.classList.add("hidden"); }

  // ---------------- Shop panel ----------------

  let _shopCacheKey = "";

  function renderShopPanel() {
    if (!shopPanel) return;
    const ck = `${state.econ.tickets.common},${state.econ.tickets.rare},${state.econ.tickets.legend},${state.stage},${state.roundPhase}`;
    if (ck === _shopCacheKey) return;
    _shopCacheKey = ck;
    const { commonItems, rareItems, legendItems } = buildShopItems(state);

    // 등급별 색상 정보
    const TIER_META = {
      common: { label:"일반", cls:"shop-item--common" },
      rare:   { label:"레어", cls:"shop-item--rare"   },
      legend: { label:"전설", cls:"shop-item--legend" },
    };

    function renderList(root, items) {
      if (!root) return;
      root.innerHTML = items.map((it) => {
        const dis  = it.enabled ? "" : "disabled";
        const meta = TIER_META[it.currency] ?? TIER_META.common;
        const icon = it.icon ? `<span class="shop-icon">${it.icon}</span>` : "";
        const costBadge = `<span class="shop-cost-badge shop-cost-badge--${it.currency}">${meta.label} ${it.cost}</span>`;
        return `<button class="shop-item ${meta.cls}" data-shopid="${it.id}" data-cur="${it.currency}" ${dis}>`
          + `<div class="shop-item-top">${icon}<div class="shop-title">${safeText(it.title)}</div>${costBadge}</div>`
          + `<div class="shop-desc">${safeText(it.desc)}</div>`
          + `</button>`;
      }).join("");
    }
    renderList(shopCommonItems, commonItems);
    renderList(shopRareItems,   rareItems);
    renderList(shopLegendItems, legendItems);
  }

  function handleShopPurchase(id, currency) {
    function fail(msg) { state.msg = { text: msg, t: 0.9 }; }
    const c = state.econ.tickets.common ?? 0;
    const r = state.econ.tickets.rare ?? 0;
    const l = state.econ.tickets.legend ?? 0;

    if (currency === "common") {
      if (id === "C_CORE_PATCH") {
        if (state.roundPhase !== "PREP") return fail("PREP에서만 가능");
        if (c < 3) return fail("일반 티켓 부족");
        if (state.coreHp >= (state.coreHpMax ?? 20)) return fail("코어가 이미 최대");
        state.econ.tickets.common -= 3; state.coreHp = Math.min(state.coreHpMax??20, state.coreHp+1);
        state.msg = { text: "코어 수리 +1", t: 0.8 }; syncTopUI(); return;
      }
      if (id === "C_STREAK_PLUS") {
        if (c < 2) return fail("일반 티켓 부족");
        const key = state.selectedKey;
        if (!key || !state.units.has(key)) return fail("타워를 선택하세요");
        state.econ.tickets.common -= 2;
        const cur = (state.rerollStreak.key===key) ? state.rerollStreak.count : 0;
        state.rerollStreak = { key, count: Math.min(REROLL_STREAK_NEED, cur+1) };
        state.msg = { text: "연속 리롤 +1", t: 0.8 }; syncTopUI(); buildTooltip(state.units.get(key)); return;
      }
      if (id === "C_TICKET_EXCHANGE") {
        if (c < 5) return fail("일반 티켓 부족");
        state.econ.tickets.common -= 5; state.econ.tickets.rare += 1;
        state.msg = { text: "일반 5 → 레어 1 🔼", t: 0.8 }; syncTopUI(); return;
      }
      if (id === "C_ASPD_SHARD") {
        if (c < 3) return fail("일반 티켓 부족");
        const key = state.selectedKey;
        if (!key || !state.units.has(key)) return fail("타워를 선택하세요");
        const u = state.units.get(key);
        if ((u._aspdBuyCount ?? 0) >= 3) return fail("최대 3회 구매 완료");
        state.econ.tickets.common -= 3;
        u._aspdBuyCount = (u._aspdBuyCount ?? 0) + 1;
        u.cooldown = Math.max(u.cooldownFloor ?? 0.22, u.cooldown * 0.88);
        u.cd = Math.min(u.cd ?? 0, u.cooldown);
        state.msg = { text: `공속 파편 +12% (${u._aspdBuyCount}/3) ⚔️`, t: 0.8 }; syncTopUI(); buildTooltip(u); return;
      }
      if (id === "C_POWER_SHARD") {
        if (c < 3) return fail("일반 티켓 부족");
        const key = state.selectedKey;
        if (!key || !state.units.has(key)) return fail("타워를 선택하세요");
        const u = state.units.get(key);
        if ((u._powerBuyCount ?? 0) >= 3) return fail("최대 3회 구매 완료");
        state.econ.tickets.common -= 3;
        u._powerBuyCount = (u._powerBuyCount ?? 0) + 1;
        u.damage = Math.max(1, Math.round(u.damage * 1.10));
        state.msg = { text: `공격 파편 +10% (${u._powerBuyCount}/3) 💥`, t: 0.8 }; syncTopUI(); buildTooltip(u); return;
      }
      if (id === "C_RARE_GAMBLE") {
        if (c < 3) return fail("일반 티켓 부족");
        state.econ.tickets.common -= 3;
        if (Math.random() < 0.30) {
          state.econ.tickets.rare += 1;
          state.msg = { text: "대박! 레어 획득 🎲", t: 1.0 };
        } else {
          state.msg = { text: "꽝... 일반 3 소모 🎲", t: 0.8 };
        }
        syncTopUI(); return;
      }
    }
    if (currency === "rare") {
      if (id === "R_COMMON_PACK") { if (r<1) return fail("레어 티켓 부족"); state.econ.tickets.rare-=1; state.econ.tickets.common+=6; state.msg={text:"일반 티켓 +6",t:0.8}; syncTopUI(); return; }
      if (id === "R_HOT_REROLL") { if (r<1) return fail("레어 티켓 부족"); if (state.roundPhase!=="PREP") return fail("PREP에서만"); state.econ.tickets.rare-=1; rollHotZones(state.shiftDir); state.specialBoosts.clear(); state.msg={text:"HOT ZONE 재배치!",t:0.8}; syncTopUI(); return; }
      if (id === "R_SPECIAL_CHARGE") {
        if (r<2) return fail("레어 티켓 부족");
        const key = state.selectedKey;
        if (!key || !state.units.has(key)) return fail("타워를 선택하세요");
        state.econ.tickets.rare-=2; state.rerollStreak={key, count:REROLL_STREAK_NEED};
        state.msg={text:"SPECIAL 충전 완료",t:0.8}; syncTopUI(); buildTooltip(state.units.get(key)); return;
      }
      if (id === "R_EXCHANGE_LEGEND") {
        if (r < 3) return fail("레어 티켓 부족");
        state.econ.tickets.rare -= 3; state.econ.tickets.legend += 1;
        state.msg = { text: "레어 3 → 전설 1 👑", t: 0.9 }; syncTopUI(); return;
      }
      if (id === "R_CORE_SHIELD") {
        if (r < 2) return fail("레어 티켓 부족");
        if (state.coreShield) return fail("방어막이 이미 활성");
        state.econ.tickets.rare -= 2; state.coreShield = true;
        state.msg = { text: "코어 방어막 활성! 🛡️", t: 0.9 }; syncTopUI(); return;
      }
      if (id === "R_POWER_FORGE") {
        if (r < 2) return fail("레어 티켓 부족");
        const key = state.selectedKey;
        if (!key || !state.units.has(key)) return fail("타워를 선택하세요");
        const u = state.units.get(key);
        if ((u._forgeBuyCount ?? 0) >= 2) return fail("최대 2회 구매 완료");
        state.econ.tickets.rare -= 2;
        u._forgeBuyCount = (u._forgeBuyCount ?? 0) + 1;
        u.damage = Math.max(1, Math.round(u.damage * 1.15));
        state.msg = { text: `단련 +15% (${u._forgeBuyCount}/2) 🔨`, t: 0.9 }; syncTopUI(); buildTooltip(u); return;
      }
    }
    if (currency === "legend") {
      if (id === "L_HOT_OVERDRIVE") {
        if (l<1) return fail("전설 티켓 부족");
        if (state.roundPhase!=="PREP") return fail("PREP에서만 추천");
        state.econ.tickets.legend-=1;
        for (const k of state.hotZones.keys()) state.specialBoosts.set(k, { hotMul:2, stage:state.stage });
        state.msg={text:"HOT ZONE 오버드라이브!",t:0.9}; syncTopUI(); return;
      }
      if (id === "L_LEGEND_CRACK") {
        if (l < 1) return fail("전설 티켓 부족");
        state.econ.tickets.legend -= 1; state.econ.tickets.rare += 4;
        state.msg = { text: "전설 분해 → 레어 4 🔮", t: 0.9 }; syncTopUI(); return;
      }
      if (id === "L_MASS_POWER") {
        if (l < 2) return fail("전설 티켓 부족");
        if (state.massPowerUsed) return fail("이번 런에 이미 사용");
        state.econ.tickets.legend -= 2;
        state.massPowerUsed = true;
        for (const u of state.units.values()) u.damage = Math.max(1, Math.round(u.damage * 1.10));
        state.msg = { text: "전군 각성 +10%! ⚡", t: 1.0 }; syncTopUI(); return;
      }
      if (id === "L_CRIT_AMP") {
        if (l < 1) return fail("전설 티켓 부족");
        const key = state.selectedKey;
        if (!key || !state.units.has(key)) return fail("타워를 선택하세요");
        const u = state.units.get(key);
        if ((u._critAmpCount ?? 0) >= 2) return fail("타워당 최대 2회");
        state.econ.tickets.legend -= 1;
        u.critMult = (u.critMult ?? 2.0) + 0.40;
        u._critAmpCount = (u._critAmpCount ?? 0) + 1;
        state.msg = { text: `치명타 증폭 +0.40 (${u._critAmpCount}/2) 🗡️`, t: 0.9 }; syncTopUI(); buildTooltip(u); return;
      }
      if (id === "L_POWER_AWAKEN") {
        if (l < 2) return fail("전설 티켓 부족");
        const key = state.selectedKey;
        if (!key || !state.units.has(key)) return fail("타워를 선택하세요");
        const u = state.units.get(key);
        if (u._legendAwaken) return fail("이미 각성한 타워");
        state.econ.tickets.legend -= 2;
        u.damage = Math.max(1, Math.round(u.damage * 1.25));
        u.critChance = Math.min(0.95, (u.critChance ?? 0.05) + 0.06);
        u._legendAwaken = true;
        state.msg = { text: "전설 각성 발동! 🌠", t: 1.0 }; syncTopUI(); buildTooltip(u); return;
      }
    }
  }

  // ---------------- Skill tree (4 trees, level 1-20, rarity) ----------------

  // 배경 그라디언트 캐시 (매 프레임 재생성 방지)
  let _bgGradLinear = null;
  let _bgGradRadial = null;

  let poeCanvas    = null;
  let poeCtx       = null;
  let poeHoverNode = null;
  let poeSelNode   = null;
  let poeActiveTree = "ATK";

  // Pan / zoom state
  let poeScale  = 1.0;
  let poeOffX   = 0;
  let poeOffY   = 0;
  let poeDrag   = false;
  let poeDragX  = 0;
  let poeDragY  = 0;
  let poeDragOX = 0;
  let poeDragOY = 0;
  let poeDragMoved = false;

  // Node visual radius by rarity (world units)
  function poeNodeRadius(rarity, isRoot = false) {
    if (isRoot) return 34;
    switch (rarity) {
      case "legendary": return 27;
      case "epic":      return 22;
      case "rare":      return 19;
      case "uncommon":  return 16;
      default:          return 14;
    }
  }

  function screenToWorld(ex, ey) {
    return { x: (ex - poeOffX) / poeScale, y: (ey - poeOffY) / poeScale };
  }

  function poeFindNode(ex, ey) {
    if (!poeCanvas) return null;
    const { x: wx, y: wy } = screenToWorld(ex, ey);
    let best = null, bestD2 = Infinity;
    for (const nd of getTreeNodes(poeActiveTree)) {
      const pos = NODE_POSITIONS.get(nd.id);
      if (!pos) continue;
      const r  = poeNodeRadius(nd.rarity, !nd.parent) + 6 / Math.max(0.3, poeScale);
      const d2 = (wx - pos.x) ** 2 + (wy - pos.y) ** 2;
      if (d2 < r * r && d2 < bestD2) { bestD2 = d2; best = nd; }
    }
    return best;
  }

  // ── 스킬 아이콘 (벡터) ─────────────────────────────────────────────────
  function nodePrimaryKind(nd) {
    const e = nd.eff;
    if (!e) return "";
    return e.kind === "MULTI" ? (e.effects[0]?.kind ?? "") : e.kind;
  }

  // s = 아이콘 반경. fill = 채움색, line = 외곽선색
  function drawSkillIcon(g, kind, s, fill, line) {
    g.save();
    g.lineJoin = "round"; g.lineCap = "round";
    g.fillStyle = fill; g.strokeStyle = line; g.lineWidth = Math.max(1, s * 0.11);
    const fs = () => { g.fill(); g.stroke(); };
    switch (kind) {
      case "DMG_PCT": { // 검
        g.rotate(Math.PI / 4);
        g.beginPath();
        g.moveTo(0, -s * 1.02); g.lineTo(s * 0.17, -s * 0.78); g.lineTo(s * 0.17, s * 0.30);
        g.lineTo(-s * 0.17, s * 0.30); g.lineTo(-s * 0.17, -s * 0.78); g.closePath(); fs();
        g.beginPath(); g.rect(-s * 0.48, s * 0.30, s * 0.96, s * 0.16); fs();
        g.beginPath(); g.rect(-s * 0.09, s * 0.46, s * 0.18, s * 0.38); fs();
        g.beginPath(); g.arc(0, s * 0.92, s * 0.13, 0, Math.PI * 2); fs();
        break;
      }
      case "BOSS_DMG_PCT": { // 왕관
        g.beginPath();
        g.moveTo(-s * 0.85, s * 0.45); g.lineTo(-s * 0.85, -s * 0.35); g.lineTo(-s * 0.42, s * 0.05);
        g.lineTo(0, -s * 0.70); g.lineTo(s * 0.42, s * 0.05); g.lineTo(s * 0.85, -s * 0.35);
        g.lineTo(s * 0.85, s * 0.45); g.closePath(); fs();
        g.beginPath(); g.rect(-s * 0.85, s * 0.45, s * 1.7, s * 0.24); fs();
        for (const [px, py] of [[-s * 0.85, -s * 0.42], [0, -s * 0.80], [s * 0.85, -s * 0.42]]) {
          g.beginPath(); g.arc(px, py, s * 0.12, 0, Math.PI * 2); fs();
        }
        break;
      }
      case "ELITE_DMG_PCT": { // 별
        g.beginPath();
        for (let i = 0; i < 10; i++) {
          const a = -Math.PI / 2 + i * Math.PI / 5, rr = i % 2 ? s * 0.40 : s * 0.95;
          g.lineTo(Math.cos(a) * rr, Math.sin(a) * rr);
        }
        g.closePath(); fs();
        break;
      }
      case "EXECUTE_DMG_PCT": { // 해골
        g.beginPath(); g.arc(0, -s * 0.15, s * 0.68, Math.PI * 0.82, Math.PI * 2.18);
        g.lineTo(s * 0.36, s * 0.70); g.lineTo(-s * 0.36, s * 0.70); g.closePath(); fs();
        g.fillStyle = line;
        g.beginPath(); g.ellipse(-s * 0.26, -s * 0.12, s * 0.17, s * 0.20, 0, 0, Math.PI * 2); g.fill();
        g.beginPath(); g.ellipse(s * 0.26, -s * 0.12, s * 0.17, s * 0.20, 0, 0, Math.PI * 2); g.fill();
        g.beginPath(); g.moveTo(0, s * 0.12); g.lineTo(-s * 0.09, s * 0.30); g.lineTo(s * 0.09, s * 0.30); g.closePath(); g.fill();
        g.lineWidth = Math.max(1, s * 0.08);
        for (const tx of [-s * 0.16, 0, s * 0.16]) { g.beginPath(); g.moveTo(tx, s * 0.48); g.lineTo(tx, s * 0.70); g.stroke(); }
        break;
      }
      case "PRESSURE_DMG_PCT": { // 전진 화살촉 2겹
        for (const off of [-s * 0.38, s * 0.22]) {
          g.beginPath();
          g.moveTo(-s * 0.70, off + s * 0.42); g.lineTo(0, off - s * 0.30); g.lineTo(s * 0.70, off + s * 0.42);
          g.lineTo(s * 0.70, off + s * 0.70); g.lineTo(0, off + s * 0.02); g.lineTo(-s * 0.70, off + s * 0.70);
          g.closePath(); fs();
        }
        break;
      }
      case "HOT_ASPD_ADD": { // 번개
        g.beginPath();
        g.moveTo(s * 0.22, -s * 0.98); g.lineTo(-s * 0.55, s * 0.12); g.lineTo(-s * 0.04, s * 0.12);
        g.lineTo(-s * 0.26, s * 0.98); g.lineTo(s * 0.58, -s * 0.18); g.lineTo(s * 0.06, -s * 0.18);
        g.closePath(); fs();
        break;
      }
      case "HOT_CRIT_ADD": { // 불꽃
        g.beginPath();
        g.moveTo(0, -s * 0.98);
        g.bezierCurveTo(s * 0.35, -s * 0.50, s * 0.78, -s * 0.15, s * 0.62, s * 0.38);
        g.bezierCurveTo(s * 0.50, s * 0.80, s * 0.15, s * 0.95, 0, s * 0.95);
        g.bezierCurveTo(-s * 0.15, s * 0.95, -s * 0.55, s * 0.80, -s * 0.62, s * 0.38);
        g.bezierCurveTo(-s * 0.72, -s * 0.05, -s * 0.30, -s * 0.20, -s * 0.18, -s * 0.55);
        g.bezierCurveTo(-s * 0.05, -s * 0.30, s * 0.05, -s * 0.55, 0, -s * 0.98);
        g.closePath(); fs();
        g.fillStyle = line; g.globalAlpha *= 0.55;
        g.beginPath(); g.ellipse(0, s * 0.48, s * 0.22, s * 0.32, 0, 0, Math.PI * 2); g.fill();
        break;
      }
      case "CD_REDUCE_PCT": { // 모래시계
        g.beginPath();
        g.moveTo(-s * 0.55, -s * 0.78); g.lineTo(s * 0.55, -s * 0.78); g.lineTo(s * 0.08, 0);
        g.lineTo(s * 0.55, s * 0.78); g.lineTo(-s * 0.55, s * 0.78); g.lineTo(-s * 0.08, 0); g.closePath(); fs();
        g.beginPath(); g.rect(-s * 0.72, -s * 0.96, s * 1.44, s * 0.18); fs();
        g.beginPath(); g.rect(-s * 0.72, s * 0.78, s * 1.44, s * 0.18); fs();
        g.fillStyle = line;
        g.beginPath(); g.moveTo(-s * 0.30, s * 0.70); g.lineTo(s * 0.30, s * 0.70); g.lineTo(0, s * 0.32); g.closePath(); g.fill();
        break;
      }
      case "CRIT_CHANCE_ADD": { // 과녁
        g.lineWidth = Math.max(1.2, s * 0.17);
        g.strokeStyle = fill;
        g.beginPath(); g.arc(0, 0, s * 0.66, 0, Math.PI * 2); g.stroke();
        for (let i = 0; i < 4; i++) {
          const a = i * Math.PI / 2;
          g.beginPath(); g.moveTo(Math.cos(a) * s * 0.42, Math.sin(a) * s * 0.42); g.lineTo(Math.cos(a) * s * 0.98, Math.sin(a) * s * 0.98); g.stroke();
        }
        g.beginPath(); g.arc(0, 0, s * 0.18, 0, Math.PI * 2); g.fillStyle = fill; g.fill();
        break;
      }
      case "CRIT_MULT_ADD": { // 폭발
        g.beginPath();
        for (let i = 0; i < 16; i++) {
          const a = i * Math.PI / 8, rr = i % 2 ? s * 0.42 : (i % 4 ? s * 0.78 : s * 1.0);
          g.lineTo(Math.cos(a) * rr, Math.sin(a) * rr);
        }
        g.closePath(); fs();
        g.fillStyle = line; g.globalAlpha *= 0.5;
        g.beginPath(); g.arc(0, 0, s * 0.22, 0, Math.PI * 2); g.fill();
        break;
      }
      case "MULTI_HIT_CHANCE": { // 화살 3발
        for (const a of [-0.42, 0, 0.42]) {
          g.save(); g.rotate(a);
          g.lineWidth = Math.max(1.2, s * 0.13); g.strokeStyle = fill;
          g.beginPath(); g.moveTo(0, s * 0.90); g.lineTo(0, -s * 0.55); g.stroke();
          g.beginPath(); g.moveTo(0, -s * 0.98); g.lineTo(s * 0.20, -s * 0.55); g.lineTo(-s * 0.20, -s * 0.55); g.closePath();
          g.fillStyle = fill; g.fill();
          g.restore();
        }
        break;
      }
      case "PEN_ADD": { // 방패를 꿰뚫는 화살
        g.beginPath();
        g.moveTo(-s * 0.55, -s * 0.55); g.lineTo(s * 0.55, -s * 0.55); g.lineTo(s * 0.55, s * 0.05);
        g.quadraticCurveTo(s * 0.50, s * 0.62, 0, s * 0.85); g.quadraticCurveTo(-s * 0.50, s * 0.62, -s * 0.55, s * 0.05);
        g.closePath(); g.globalAlpha *= 0.55; fs(); g.globalAlpha /= 0.55;
        g.save(); g.rotate(-Math.PI / 4);
        g.lineWidth = Math.max(1.2, s * 0.15); g.strokeStyle = fill;
        g.beginPath(); g.moveTo(0, s * 1.05); g.lineTo(0, -s * 0.70); g.stroke();
        g.beginPath(); g.moveTo(0, -s * 1.08); g.lineTo(s * 0.24, -s * 0.66); g.lineTo(-s * 0.24, -s * 0.66); g.closePath();
        g.fillStyle = fill; g.fill(); g.strokeStyle = line; g.lineWidth = Math.max(1, s * 0.08); g.stroke();
        g.restore();
        break;
      }
      case "RARITY_UP_ADD": { // 보석
        g.beginPath();
        g.moveTo(-s * 0.85, -s * 0.25); g.lineTo(-s * 0.45, -s * 0.70); g.lineTo(s * 0.45, -s * 0.70);
        g.lineTo(s * 0.85, -s * 0.25); g.lineTo(0, s * 0.92); g.closePath(); fs();
        g.lineWidth = Math.max(0.8, s * 0.07);
        g.beginPath(); g.moveTo(-s * 0.85, -s * 0.25); g.lineTo(s * 0.85, -s * 0.25);
        g.moveTo(-s * 0.30, -s * 0.25); g.lineTo(0, s * 0.92); g.lineTo(s * 0.30, -s * 0.25);
        g.moveTo(-s * 0.45, -s * 0.70); g.lineTo(-s * 0.30, -s * 0.25); g.moveTo(s * 0.45, -s * 0.70); g.lineTo(s * 0.30, -s * 0.25);
        g.stroke();
        break;
      }
      case "START_COMMON_ADD": case "START_RARE_ADD": case "REROLL_REFUND_CHANCE": { // 금화 더미
        for (const [cx, cy] of [[-s * 0.32, s * 0.28], [s * 0.34, s * 0.30], [0, -s * 0.22]]) {
          g.beginPath(); g.arc(cx, cy, s * 0.48, 0, Math.PI * 2); fs();
          g.beginPath(); g.arc(cx, cy, s * 0.28, 0, Math.PI * 2); g.stroke();
        }
        break;
      }
      case "BOSS_EXTRA_LEGEND_CHANCE": case "MYTHIC_JACKPOT_CHANCE": default: { // 주사위
        const k = s * 0.74;
        g.beginPath();
        if (g.roundRect) g.roundRect(-k, -k, k * 2, k * 2, k * 0.35); else g.rect(-k, -k, k * 2, k * 2);
        fs();
        g.fillStyle = line;
        for (const [px, py] of [[-0.42, -0.42], [0.42, -0.42], [0, 0], [-0.42, 0.42], [0.42, 0.42]]) {
          g.beginPath(); g.arc(px * k, py * k, k * 0.15, 0, Math.PI * 2); g.fill();
        }
        break;
      }
    }
    g.restore();
  }

  // 등급별 테두리 금속 색 [밝은, 어두운]
  const NODE_METAL = {
    common:    ["#8b8f96", "#3c3f45"],
    uncommon:  ["#d59a5c", "#5e3a1b"],
    rare:      ["#eef3fa", "#6c7787"],
    epic:      ["#e7b6ff", "#5b2a78"],
    legendary: ["#ffe9a0", "#8a5a12"],
  };

  // 별가루 (월드 좌표, 트리별 고정 시드)
  const _poeDust = new Map();
  function poeDust(tk, R) {
    if (_poeDust.has(tk)) return _poeDust.get(tk);
    let sd = 1234 + tk.charCodeAt(0) * 97 + tk.charCodeAt(1) * 13;
    const rnd = () => ((sd = (sd * 16807) % 2147483647) / 2147483647);
    const out = [];
    for (let i = 0; i < 260; i++) {
      const a = rnd() * Math.PI * 2, d = Math.sqrt(rnd()) * R * 1.15;
      out.push({ x: Math.cos(a) * d, y: Math.sin(a) * d, s: 0.6 + rnd() * 1.6, o: 0.15 + rnd() * 0.45, ph: rnd() * 6.28 });
    }
    _poeDust.set(tk, out);
    return out;
  }

  function linkCurve(c, p, q) {
    // 부모→자식: 바깥으로 뻗는 부드러운 곡선 (방사형 배치 기준)
    const ctr = TREE_CENTERS.get(poeActiveTree) ?? { x: 0, y: 0 };
    const mid = (p.rad + q.rad) / 2;
    c.moveTo(p.x, p.y);
    if (!p.rad) { c.lineTo(q.x, q.y); return; }
    c.bezierCurveTo(
      ctr.x + Math.cos(p.a) * mid, ctr.y + Math.sin(p.a) * mid,
      ctr.x + Math.cos(q.a) * mid, ctr.y + Math.sin(q.a) * mid,
      q.x, q.y);
  }

  function drawPoeTree() {
    if (!poeCanvas || !poeCtx) return;
    const c   = poeCtx;
    const dpr = window.devicePixelRatio || 1;
    const W   = poeCanvas.width / dpr;
    const H   = poeCanvas.height / dpr;
    const now = performance.now() / 1000;

    const tk      = poeActiveTree;
    const treeCol = TREE_COLORS[tk] ?? "#fff";
    const tRGB    = hexToRgbStr(treeCol);
    const tDark   = tRGB.split(",").map(v => Math.round(+v * 0.42)).join(",");
    const nodes   = getTreeNodes(tk);
    const ctr     = TREE_CENTERS.get(tk) ?? { x: 0, y: 0 };
    const maxD    = TREE_DEPTH.get(tk) ?? 6;
    const Rmax    = ringRadius(maxD);

    c.save();
    c.setTransform(dpr, 0, 0, dpr, 0, 0);

    // ── 배경: 어두운 석판 + 중심 빛 ───────────────────────────────────
    const sc = { x: poeOffX + ctr.x * poeScale, y: poeOffY + ctr.y * poeScale };
    const bg = c.createRadialGradient(sc.x, sc.y, 0, sc.x, sc.y, Math.max(W, H) * 0.85);
    bg.addColorStop(0, "#2b2219");
    bg.addColorStop(0.45, "#17120d");
    bg.addColorStop(1, "#080605");
    c.fillStyle = bg;
    c.fillRect(0, 0, W, H);
    const halo = c.createRadialGradient(sc.x, sc.y, 0, sc.x, sc.y, (Rmax + 40) * poeScale);
    halo.addColorStop(0, `rgba(${tRGB},0.16)`);
    halo.addColorStop(0.5, `rgba(${tRGB},0.05)`);
    halo.addColorStop(1, `rgba(${tRGB},0)`);
    c.fillStyle = halo;
    c.fillRect(0, 0, W, H);

    c.translate(poeOffX, poeOffY);
    c.scale(poeScale, poeScale);
    const px1 = 1 / poeScale; // 화면 1px

    // 별가루
    for (const d of poeDust(tk, Rmax + 60)) {
      const tw = 0.6 + 0.4 * Math.sin(now * 1.3 + d.ph);
      c.fillStyle = `rgba(255,236,190,${(d.o * tw).toFixed(3)})`;
      c.fillRect(ctr.x + d.x, ctr.y + d.y, d.s * px1 * 1.4, d.s * px1 * 1.4);
    }

    // 궤도 링 (깊이별)
    c.save();
    for (let dpt = 1; dpt <= maxD; dpt++) {
      c.beginPath();
      c.arc(ctr.x, ctr.y, ringRadius(dpt), 0, Math.PI * 2);
      c.strokeStyle = `rgba(${tRGB},${dpt === maxD ? 0.16 : 0.08})`;
      c.lineWidth = (dpt === maxD ? 2 : 1.2) * px1;
      c.setLineDash([2 * px1, 9 * px1]);
      c.stroke();
    }
    c.setLineDash([]);
    // 바깥 룬 고리
    const outer = Rmax + 34;
    c.beginPath(); c.arc(ctr.x, ctr.y, outer, 0, Math.PI * 2);
    c.strokeStyle = "rgba(230,190,90,0.22)"; c.lineWidth = 1.5 * px1; c.stroke();
    c.beginPath(); c.arc(ctr.x, ctr.y, outer + 10, 0, Math.PI * 2);
    c.strokeStyle = "rgba(230,190,90,0.12)"; c.lineWidth = 1 * px1; c.stroke();
    for (let i = 0; i < 72; i++) {
      const a = i * Math.PI / 36 + now * 0.01;
      const l = i % 6 === 0 ? 10 : 4;
      c.beginPath();
      c.moveTo(ctr.x + Math.cos(a) * outer, ctr.y + Math.sin(a) * outer);
      c.lineTo(ctr.x + Math.cos(a) * (outer + l), ctr.y + Math.sin(a) * (outer + l));
      c.strokeStyle = i % 6 === 0 ? "rgba(230,190,90,0.35)" : "rgba(230,190,90,0.16)";
      c.lineWidth = 1.2 * px1; c.stroke();
    }
    // 중심 마법진
    c.save();
    c.translate(ctr.x, ctr.y);
    c.rotate(now * 0.05);
    c.strokeStyle = `rgba(${tRGB},0.22)`; c.lineWidth = 1.2 * px1;
    c.beginPath(); c.arc(0, 0, 64, 0, Math.PI * 2); c.stroke();
    c.beginPath();
    for (let i = 0; i <= 6; i++) {
      const a = i * Math.PI * 2 / 6 * 2 - Math.PI / 2; // 육망성(두 번 돌기)
      c.lineTo(Math.cos(a) * 64, Math.sin(a) * 64);
    }
    c.stroke();
    c.restore();
    c.restore();

    // ── 연결선 ─────────────────────────────────────────────────────────
    const lit = [], avl = [], lck = [];
    for (const nd of nodes) {
      if (!nd.parent) continue;
      const p = NODE_POSITIONS.get(nd.parent), q = NODE_POSITIONS.get(nd.id);
      if (!p || !q) continue;
      const pl = getLevel(meta, nd.parent), cl = getLevel(meta, nd.id);
      (pl > 0 && cl > 0 ? lit : pl > 0 ? avl : lck).push([p, q]);
    }
    const strokeLinks = (arr, w, style) => {
      if (!arr.length) return;
      c.beginPath();
      for (const [p, q] of arr) linkCurve(c, p, q);
      c.lineWidth = w; c.strokeStyle = style; c.stroke();
    };
    c.lineCap = "round";
    const all = lit.concat(avl, lck);
    strokeLinks(all, 11, "rgba(0,0,0,0.55)");    // 홈 그림자
    strokeLinks(all, 7, "#3a2f24");               // 석재 홈
    strokeLinks(all, 3.2, "#1a140f");             // 홈 안쪽
    strokeLinks(avl, 3, `rgba(${tRGB},0.38)`);
    if (lit.length) {
      c.save();
      c.globalCompositeOperation = "lighter";
      strokeLinks(lit, 10, `rgba(${tRGB},0.16)`);
      strokeLinks(lit, 4.2, `rgba(${tRGB},0.85)`);
      c.setLineDash([3, 16]);
      c.lineDashOffset = -now * 30;
      strokeLinks(lit, 2.2, "rgba(255,246,214,0.9)");
      c.setLineDash([]);
      c.restore();
    }

    // ── 노드 ───────────────────────────────────────────────────────────
    const showNames = poeScale >= 0.45;
    for (const nd of nodes) {
      const pos = NODE_POSITIONS.get(nd.id);
      if (!pos) continue;
      const { x, y } = pos;
      const isRoot = !nd.parent;
      const lv    = getLevel(meta, nd.id);
      const owned = lv > 0;
      const isMax = lv >= nd.maxLevel;
      const avail = canLevelUp(meta, nd.id).ok;
      const reach = isRoot || getLevel(meta, nd.parent) > 0; // 부모 해금됨
      const hover = poeHoverNode?.id === nd.id;
      const sel   = poeSelNode?.id === nd.id;
      const r     = poeNodeRadius(nd.rarity, isRoot) * (hover ? 1.08 : 1);
      const metal = isRoot ? NODE_METAL.legendary : (NODE_METAL[nd.rarity] ?? NODE_METAL.common);
      const rarCol= RARITY_COLOR[nd.rarity] ?? "#fff";

      c.save();
      c.translate(x, y);

      // 외부 광채
      if (owned || hover || sel) {
        c.save();
        c.globalCompositeOperation = "lighter";
        const gr = c.createRadialGradient(0, 0, r * 0.6, 0, 0, r * 2.1);
        const ga = sel ? 0.45 : owned ? (isMax ? 0.42 : 0.28) : 0.18;
        gr.addColorStop(0, `rgba(${tRGB},${ga})`);
        gr.addColorStop(1, `rgba(${tRGB},0)`);
        c.fillStyle = gr;
        c.beginPath(); c.arc(0, 0, r * 2.1, 0, Math.PI * 2); c.fill();
        c.restore();
      }
      // 강화 가능: 맥동 링
      if (avail && !isMax) {
        const pulse = 0.5 + 0.5 * Math.sin(now * 3.2 + x * 0.01);
        c.beginPath(); c.arc(0, 0, r + 5 + pulse * 3, 0, Math.PI * 2);
        c.strokeStyle = `rgba(${tRGB},${(0.25 + pulse * 0.45).toFixed(3)})`;
        c.lineWidth = 2; c.stroke();
      }

      // 그림자
      c.fillStyle = "rgba(0,0,0,0.5)";
      c.beginPath(); c.ellipse(0, r * 0.22, r * 1.12, r * 1.08, 0, 0, Math.PI * 2); c.fill();

      // 받침판 (전설/루트: 4방향 별 / 영웅: 8각 가시)
      const mg = c.createLinearGradient(0, -r * 1.5, 0, r * 1.5);
      mg.addColorStop(0, metal[0]); mg.addColorStop(1, metal[1]);
      if (nd.rarity === "legendary" || isRoot) {
        c.save();
        c.rotate(isRoot ? now * 0.08 : -Math.PI / 2);
        c.beginPath();
        const pts = 8;
        for (let i = 0; i < pts * 2; i++) {
          const a = i * Math.PI / pts;
          const rr = i % 2 ? r * 1.05 : (i % 4 === 0 ? r * 1.62 : r * 1.32);
          c.lineTo(Math.cos(a) * rr, Math.sin(a) * rr);
        }
        c.closePath();
        c.fillStyle = mg; c.fill();
        c.strokeStyle = "rgba(40,24,6,0.9)"; c.lineWidth = 1.4; c.stroke();
        c.restore();
      } else if (nd.rarity === "epic") {
        c.beginPath();
        for (let i = 0; i < 16; i++) {
          const a = i * Math.PI / 8 + Math.PI / 16, rr = i % 2 ? r * 1.04 : r * 1.28;
          c.lineTo(Math.cos(a) * rr, Math.sin(a) * rr);
        }
        c.closePath(); c.fillStyle = mg; c.fill();
        c.strokeStyle = "rgba(30,10,40,0.9)"; c.lineWidth = 1.2; c.stroke();
      }

      // 금속 테두리
      c.beginPath(); c.arc(0, 0, r, 0, Math.PI * 2);
      c.fillStyle = mg; c.fill();
      c.lineWidth = 1.4; c.strokeStyle = "rgba(0,0,0,0.8)"; c.stroke();
      c.beginPath(); c.arc(0, 0, r - 1.6, Math.PI * 1.1, Math.PI * 1.9);
      c.strokeStyle = "rgba(255,255,255,0.45)"; c.lineWidth = 1.2; c.stroke();
      // 희귀 이상: 리벳
      if (nd.rarity !== "common" && nd.rarity !== "uncommon") {
        const n = isRoot ? 12 : nd.rarity === "rare" ? 4 : 8;
        for (let i = 0; i < n; i++) {
          const a = i * Math.PI * 2 / n + Math.PI / 4;
          c.beginPath(); c.arc(Math.cos(a) * r * 0.86, Math.sin(a) * r * 0.86, Math.max(1, r * 0.055), 0, Math.PI * 2);
          c.fillStyle = "rgba(20,12,4,0.85)"; c.fill();
        }
      }

      // 안쪽 소켓
      const ir = r * (isRoot ? 0.74 : 0.72);
      const sg = c.createRadialGradient(0, -ir * 0.3, ir * 0.1, 0, 0, ir);
      if (owned) {
        sg.addColorStop(0, `rgba(${tRGB},0.95)`);
        sg.addColorStop(0.7, `rgb(${tDark})`);
        sg.addColorStop(1, "#120c08");
      } else if (reach) {
        sg.addColorStop(0, `rgba(${tRGB},0.30)`);
        sg.addColorStop(1, "#0f0b08");
      } else {
        sg.addColorStop(0, "#2a231d");
        sg.addColorStop(1, "#0b0806");
      }
      c.beginPath(); c.arc(0, 0, ir, 0, Math.PI * 2);
      c.fillStyle = sg; c.fill();
      c.lineWidth = 1.2; c.strokeStyle = "rgba(0,0,0,0.85)"; c.stroke();

      // 아이콘
      const kind = nodePrimaryKind(nd);
      const iFill = owned ? "#fff4d6" : reach ? `rgba(${tRGB},0.85)` : "#5b5046";
      const iLine = owned ? "rgba(40,20,0,0.85)" : "rgba(0,0,0,0.75)";
      if (owned) { c.shadowColor = treeCol; c.shadowBlur = 8 * poeScale * dpr; }
      drawSkillIcon(c, kind, ir * 0.74, iFill, iLine);
      c.shadowBlur = 0;

      // 잠금 상태: 어둡게
      if (!owned && !reach) {
        c.beginPath(); c.arc(0, 0, r + 0.5, 0, Math.PI * 2);
        c.fillStyle = "rgba(8,6,4,0.45)"; c.fill();
      }

      // 레벨 진행 호
      if (owned) {
        const frac = lv / nd.maxLevel;
        c.beginPath(); c.arc(0, 0, r + 3.2, 0, Math.PI * 2);
        c.strokeStyle = "rgba(0,0,0,0.6)"; c.lineWidth = 3.6; c.stroke();
        c.beginPath(); c.arc(0, 0, r + 3.2, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * frac);
        c.strokeStyle = isMax ? "#ffd45c" : treeCol; c.lineWidth = 2.4; c.stroke();
      }

      // 선택 표시: 회전 점선 링
      if (sel) {
        c.save(); c.rotate(now * 0.8);
        c.beginPath(); c.arc(0, 0, r + 9, 0, Math.PI * 2);
        c.setLineDash([5, 4]);
        c.strokeStyle = "rgba(255,240,200,0.9)"; c.lineWidth = 1.6; c.stroke();
        c.restore();
      }

      // 레벨 배지
      if (owned || isRoot) {
        const txt = isMax ? "MAX" : `${lv}/${nd.maxLevel}`;
        c.font = `bold 10px ${SERIF}`;
        const tw = c.measureText(txt).width + 10;
        const by = r + 6;
        c.beginPath();
        if (c.roundRect) c.roundRect(-tw / 2, by, tw, 14, 4); else c.rect(-tw / 2, by, tw, 14);
        c.fillStyle = "rgba(20,14,9,0.92)"; c.fill();
        c.strokeStyle = isMax ? "#e6be5a" : "rgba(230,190,90,0.55)"; c.lineWidth = 1; c.stroke();
        c.fillStyle = isMax ? "#ffd45c" : "#f3e6c4";
        c.textAlign = "center"; c.textBaseline = "middle";
        c.fillText(txt, 0, by + 7.5);
      }

      // 이름 (루트/전설/영웅, 확대 시)
      if ((showNames && (isRoot || nd.rarity === "legendary" || (nd.rarity === "epic" && poeScale >= 0.95))) || hover || sel) {
        const ny = r + ((owned || isRoot) ? 30 : 16);
        c.font = `${isRoot ? "bold 14px" : nd.rarity === "legendary" ? "bold 12px" : "11px"} ${SERIF}`;
        c.textAlign = "center"; c.textBaseline = "middle";
        c.lineWidth = 3; c.strokeStyle = "rgba(0,0,0,0.85)";
        c.strokeText(nd.name, 0, ny);
        c.fillStyle = isRoot ? "#ffe9a0" : owned ? rarCol : "rgba(243,230,196,0.62)";
        c.fillText(nd.name, 0, ny);
      }

      c.restore();
    }

    // 화면 비네트
    c.setTransform(dpr, 0, 0, dpr, 0, 0);
    const vg = c.createRadialGradient(W / 2, H / 2, Math.min(W, H) * 0.35, W / 2, H / 2, Math.max(W, H) * 0.75);
    vg.addColorStop(0, "rgba(0,0,0,0)");
    vg.addColorStop(1, "rgba(0,0,0,0.55)");
    c.fillStyle = vg;
    c.fillRect(0, 0, W, H);

    c.restore();
    poeEnsureAnim();
  }

  // 트리 창이 열려 있는 동안만 ~30fps로 애니메이션
  let _poeAnimReq = 0, _poeAnimLast = 0;
  function poeEnsureAnim() {
    if (_poeAnimReq) return;
    _poeAnimReq = requestAnimationFrame(function tick(ts) {
      _poeAnimReq = 0;
      if (!skillOverlay || skillOverlay.classList.contains("hidden")) return;
      if (ts - _poeAnimLast >= 33) { _poeAnimLast = ts; drawPoeTree(); }
      else _poeAnimReq = requestAnimationFrame(tick);
    });
  }

  // ── Floating node info panel ─────────────────────────────────────────────
  let snpPanel = null;
  function getSnpPanel() {
    if (!snpPanel) snpPanel = document.getElementById("skill-node-panel");
    return snpPanel;
  }

  function formatEffect(eff, lv) {
    if (!eff) return "";
    if (eff.kind === "MULTI") return eff.effects.map(e => formatEffect(e, lv)).join(" · ");
    const val = eff.value * (lv || 1);
    const p = (x) => { const v = Math.round(x * 1000) / 10; return Number.isInteger(v) ? String(v) : v.toFixed(1); };
    const n = (x) => Number.isInteger(x) ? String(x) : x.toFixed(1);
    switch (eff.kind) {
      case "DMG_PCT":                  return `모든 타워 공격력 +${p(val)}%`;
      case "BOSS_DMG_PCT":             return `보스에게 주는 피해 +${p(val)}%`;
      case "ELITE_DMG_PCT":            return `정예에게 주는 피해 +${p(val)}%`;
      case "PRESSURE_DMG_PCT":         return `성에 가까운 적에게 피해 +${p(val)}%`;
      case "EXECUTE_DMG_PCT":          return `체력 35% 이하인 적에게 피해 +${p(val)}%`;
      case "CRIT_CHANCE_ADD":          return `치명타 확률 +${p(val)}%`;
      case "CRIT_MULT_ADD":            return `치명타 피해 +${p(val)}%`;
      case "HOT_ASPD_ADD":             return `HOT ZONE 공격 속도 +${p(val)}%`;
      case "HOT_CRIT_ADD":             return `HOT ZONE 치명타 확률 +${p(val)}%`;
      case "CD_REDUCE_PCT":            return `공격 속도 +${p(val)}%`;
      case "MULTI_HIT_CHANCE":         return `${p(val)}% 확률로 추가 타격`;
      case "PEN_ADD":                  return `방어 관통 +${n(val)}`;
      case "CORE_HP_ADD":              return `성채 체력 +${n(val)}`;
      case "START_COMMON_ADD":         return `시작 시 일반 티켓 +${n(val)}`;
      case "START_RARE_ADD":           return `시작 시 레어 티켓 +${n(val)}`;
      case "RARITY_UP_ADD":            return `뽑기 시 ${p(val)}% 확률로 한 등급 상승`;
      case "REROLL_REFUND_CHANCE":     return `옵션 변경 시 ${p(val)}% 확률로 티켓 환급`;
      case "BOSS_EXTRA_LEGEND_CHANCE": return `보스 처치 시 ${p(val)}% 확률로 전설 티켓 +1`;
      case "MYTHIC_JACKPOT_CHANCE":    return `신화 타워 획득 시 ${p(val)}% 확률로 전설 티켓 +1`;
      default:                         return `${eff.kind} +${n(val)}`;
    }
  }

  function nodeIconDataURL(nd) {
    const S = 64, cv = document.createElement("canvas");
    cv.width = cv.height = S;
    const g = cv.getContext("2d");
    const col = TREE_COLORS[nd.tree] ?? "#e6be5a";
    const metal = NODE_METAL[nd.rarity] ?? NODE_METAL.common;
    const mg = g.createLinearGradient(0, 0, 0, S);
    mg.addColorStop(0, metal[0]); mg.addColorStop(1, metal[1]);
    g.beginPath(); g.arc(S / 2, S / 2, S / 2 - 2, 0, Math.PI * 2); g.fillStyle = mg; g.fill();
    const sg = g.createRadialGradient(S / 2, S * 0.42, 2, S / 2, S / 2, S * 0.36);
    sg.addColorStop(0, `rgba(${hexToRgbStr(col)},0.9)`); sg.addColorStop(1, "#120c08");
    g.beginPath(); g.arc(S / 2, S / 2, S * 0.36, 0, Math.PI * 2); g.fillStyle = sg; g.fill();
    g.translate(S / 2, S / 2);
    drawSkillIcon(g, nodePrimaryKind(nd), S * 0.26, "#fff4d6", "rgba(40,20,0,0.85)");
    return cv.toDataURL();
  }

  function showNodePanel(nd) {
    const panel = getSnpPanel();
    if (!panel) return;
    poeSelNode = nd;
    if (!nd) { panel.classList.add("hidden"); drawPoeTree(); return; }

    const lv     = getLevel(meta, nd.id);
    const chkUp  = canLevelUp(meta, nd.id);
    const chkDn  = canLevelDown(meta, nd.id);
    const col    = RARITY_COLOR[nd.rarity] ?? "#fff";
    const rarLbl = { common:"일반",uncommon:"고급",rare:"희귀",epic:"영웅",legendary:"전설" }[nd.rarity] ?? nd.rarity;
    const treeCol= TREE_COLORS[nd.tree] ?? "#fff";

    const nextCost = chkUp.ok ? chkUp.cost : (lv < nd.maxLevel ? levelCost(nd.rarity, lv+1) : null);
    const perLvFmt = formatEffect(nd.eff, 1);
    const curFmt   = lv > 0 ? formatEffect(nd.eff, lv) : "—";

    let statusHtml = "";
    if (lv >= nd.maxLevel) {
      statusHtml = `<div class="snp-status" style="color:#ffd43b;">⭐ 최대 레벨!</div>`;
    } else if (!chkUp.ok) {
      const msg = chkUp.reason === "PARENT_LOCKED" ? "🔒 상위 노드를 먼저 해금하세요"
                : chkUp.reason === "NO_XP"         ? `XP 부족 (필요: ${nextCost})`
                : "강화 불가";
      statusHtml = `<div class="snp-status" style="color:#ff6b6b;">${msg}</div>`;
    } else {
      statusHtml = `<div class="snp-status" style="color:#a9e34b;">강화 가능 · ${nextCost} XP</div>`;
    }

    panel.innerHTML = `
      <div class="snp-header">
        <img class="snp-icon" alt="" src="${nodeIconDataURL(nd)}">
        <div class="snp-title" style="color:${col}">${safeText(nd.name)}</div>
        <button class="snp-close-btn">✕</button>
      </div>
      <div class="snp-type"><span style="color:${col}">${rarLbl}</span> &nbsp;·&nbsp; <span style="color:${treeCol}">${TREE_NAMES[nd.tree]}</span> &nbsp;·&nbsp; Lv ${lv}/${nd.maxLevel}</div>
      <div class="snp-desc">레벨당: ${safeText(perLvFmt)}</div>
      ${lv > 0 ? `<div class="snp-cur">현재 효과: <b>${safeText(curFmt)}</b></div>` : ""}
      ${statusHtml}
      <div class="snp-xp">보유 XP: <b>${meta.xp ?? 0}</b>${nextCost ? ` &nbsp;·&nbsp; 다음 강화: <b>${nextCost}</b>` : ""}</div>
      <div class="snp-levelbar">${Array.from({length:nd.maxLevel},(_,i)=>`<span class="snp-pip${i<lv?" lit":""}${lv>0&&i===lv-1?" last":""}"></span>`).join("")}</div>
      <div class="snp-btnrow">
        ${lv < nd.maxLevel ? `<button id="snp-buy" ${chkUp.ok?"":"disabled"}>강화 +1</button>` : ""}
        ${lv > 0 ? `<button id="snp-refund" class="snp-refund" ${chkDn.ok?"":"disabled"}>레벨 다운 (+${chkDn.ok?chkDn.refund:levelCost(nd.rarity,lv)} XP)</button>` : ""}
      </div>`;

    panel.classList.remove("hidden");
    drawPoeTree();

    panel.querySelector(".snp-close-btn")?.addEventListener("click", () => {
      poeSelNode = null; panel.classList.add("hidden"); drawPoeTree();
    });
    document.getElementById("snp-buy")?.addEventListener("click", () => {
      if (levelUpNode(meta, nd.id)) { saveMetaState(meta); syncMetaUI(); showNodePanel(nd); }
    });
    document.getElementById("snp-refund")?.addEventListener("click", () => {
      if (levelDownNode(meta, nd.id)) { saveMetaState(meta); syncMetaUI(); showNodePanel(nd); }
    });
  }

  function centerTreeView() {
    if (!poeCanvas) return;
    const rect   = poeCanvas.getBoundingClientRect();
    const bounds = TREE_BOUNDS.get(poeActiveTree) ?? { w:800, h:600 };
    poeScale = Math.min(rect.width / bounds.w, rect.height / bounds.h) * 0.98;
    poeOffX  = (rect.width  - bounds.w * poeScale) / 2;
    poeOffY  = (rect.height - bounds.h * poeScale) / 2;
  }

  function switchTree(treeKey) {
    poeActiveTree = treeKey;
    poeSelNode    = null;
    poeHoverNode  = null;
    const panel = getSnpPanel();
    if (panel) panel.classList.add("hidden");
    // update tab buttons
    document.querySelectorAll(".skill-tab-btn").forEach(btn => {
      btn.classList.toggle("active", btn.dataset.tree === treeKey);
    });
    const dpr  = window.devicePixelRatio || 1;
    const rect = poeCanvas.getBoundingClientRect();
    poeCanvas.width  = Math.round(rect.width  * dpr);
    poeCanvas.height = Math.round(rect.height * dpr);
    centerTreeView();
    drawPoeTree();
  }

  function initPassiveTreeUI() {
    poeCanvas = document.getElementById("poe-tree-canvas");
    if (!poeCanvas) return;
    poeCtx = poeCanvas.getContext("2d");

    // Tab buttons
    document.querySelectorAll(".skill-tab-btn").forEach(btn => {
      btn.addEventListener("click", () => switchTree(btn.dataset.tree));
    });

    function resizePoeCanvas() {
      const dpr  = window.devicePixelRatio || 1;
      const rect = poeCanvas.getBoundingClientRect();
      poeCanvas.width  = Math.round(rect.width  * dpr);
      poeCanvas.height = Math.round(rect.height * dpr);
      centerTreeView();
      drawPoeTree();
    }

    // ── Wheel: zoom centered on cursor ──────────────────────────────────
    poeCanvas.addEventListener("wheel", (ev) => {
      ev.preventDefault();
      const rect  = poeCanvas.getBoundingClientRect();
      const ex    = ev.clientX - rect.left;
      const ey    = ev.clientY - rect.top;
      const delta = ev.deltaY > 0 ? 0.88 : 1.14;
      const newScale = Math.max(0.20, Math.min(2.5, poeScale * delta));
      // Keep the world point under cursor fixed
      poeOffX = ex - (ex - poeOffX) * (newScale / poeScale);
      poeOffY = ey - (ey - poeOffY) * (newScale / poeScale);
      poeScale = newScale;
      drawPoeTree();
    }, { passive: false });

    // ── Drag: pan ────────────────────────────────────────────────────────
    // ── Pinch zoom (터치 두 손가락) ─────────────────────────────────────
    const poePtrs = new Map();
    let poePinch = null;
    const pinchInfo = () => {
      const [a, b] = [...poePtrs.values()];
      const rect = poeCanvas.getBoundingClientRect();
      return { d: Math.hypot(a.x - b.x, a.y - b.y) || 1,
               mx: (a.x + b.x) / 2 - rect.left, my: (a.y + b.y) / 2 - rect.top };
    };
    poeCanvas.addEventListener("pointerdown", (ev) => {
      poePtrs.set(ev.pointerId, { x: ev.clientX, y: ev.clientY });
      if (poePtrs.size === 2) {
        const pi = pinchInfo();
        poePinch = { ...pi, scale: poeScale, ox: poeOffX, oy: poeOffY };
        poeDrag = false; poeDragMoved = true;
      }
    });
    poeCanvas.addEventListener("pointermove", (ev) => {
      if (!poePtrs.has(ev.pointerId)) return;
      poePtrs.set(ev.pointerId, { x: ev.clientX, y: ev.clientY });
      if (poePinch && poePtrs.size === 2) {
        const pi = pinchInfo();
        const ns = Math.max(0.20, Math.min(2.5, poePinch.scale * pi.d / poePinch.d));
        const wx = (poePinch.mx - poePinch.ox) / poePinch.scale;
        const wy = (poePinch.my - poePinch.oy) / poePinch.scale;
        poeScale = ns;
        poeOffX = pi.mx - wx * ns;
        poeOffY = pi.my - wy * ns;
        drawPoeTree();
      }
    });
    const ptrEnd = (ev) => {
      poePtrs.delete(ev.pointerId);
      if (poePtrs.size < 2) poePinch = null;
    };
    poeCanvas.addEventListener("pointerup", ptrEnd);
    poeCanvas.addEventListener("pointercancel", ptrEnd);
    poeCanvas.style.touchAction = "none";

    poeCanvas.addEventListener("pointerdown", (ev) => {
      if (poePtrs.size >= 2) return;
      poeDrag      = true;
      poeDragMoved = false;
      poeDragX     = ev.clientX;
      poeDragY     = ev.clientY;
      poeDragOX    = poeOffX;
      poeDragOY    = poeOffY;
      poeCanvas.setPointerCapture(ev.pointerId);
    });

    poeCanvas.addEventListener("pointermove", (ev) => {
      const rect = poeCanvas.getBoundingClientRect();
      const ex   = ev.clientX - rect.left;
      const ey   = ev.clientY - rect.top;

      if (poePinch) return;
      if (poeDrag) {
        const dx = ev.clientX - poeDragX;
        const dy = ev.clientY - poeDragY;
        if (Math.abs(dx) + Math.abs(dy) > 4) poeDragMoved = true;
        poeOffX = poeDragOX + dx;
        poeOffY = poeDragOY + dy;
        drawPoeTree();
        poeCanvas.style.cursor = "grabbing";
        return;
      }

      const nd = poeFindNode(ex, ey);
      if (nd?.id !== poeHoverNode?.id) {
        poeHoverNode = nd;
        drawPoeTree();
      }
      poeCanvas.style.cursor = nd ? "pointer" : "grab";
    });

    poeCanvas.addEventListener("pointerup", (ev) => {
      poeDrag = false;
      poeCanvas.style.cursor = "grab";
      if (poeDragMoved) return; // was a pan, not a click

      const rect = poeCanvas.getBoundingClientRect();
      const ex   = ev.clientX - rect.left;
      const ey   = ev.clientY - rect.top;
      const nd   = poeFindNode(ex, ey);
      if (nd) {
        showNodePanel(nd);
      } else {
        // click on empty → deselect
        poeSelNode = null;
        const panel = getSnpPanel();
        if (panel) panel.classList.add("hidden");
        drawPoeTree();
      }
    });

    poeCanvas.addEventListener("pointerleave", () => {
      if (!poeDrag) {
        poeHoverNode = null;
        drawPoeTree();
        poeCanvas.style.cursor = "grab";
      }
    });

    if (typeof ResizeObserver !== "undefined") {
      new ResizeObserver(resizePoeCanvas).observe(poeCanvas);
    }
    resizePoeCanvas();
  }

  function openSkillTree() {
    if (!skillOverlay) return;
    buyMenu.classList.add("hidden"); tooltip.classList.add("hidden");
    skillOverlay.classList.remove("hidden"); state.uiPause = true;
    poeSelNode = null;
    const panel = getSnpPanel();
    if (panel) panel.classList.add("hidden");
    if (!poeCanvas) {
      initPassiveTreeUI();
    } else {
      requestAnimationFrame(() => {
        const dpr  = window.devicePixelRatio || 1;
        const rect = poeCanvas.getBoundingClientRect();
        poeCanvas.width  = Math.round(rect.width  * dpr);
        poeCanvas.height = Math.round(rect.height * dpr);
        centerTreeView();
        drawPoeTree();
      });
    }
    // sync active tab highlight
    document.querySelectorAll(".skill-tab-btn").forEach(btn => {
      btn.classList.toggle("active", btn.dataset.tree === poeActiveTree);
    });
  }

  function closeSkillTree() {
    if (!skillOverlay) return;
    skillOverlay.classList.add("hidden");
    state.uiPause = isSpecialOpen();
  }

  // ---------------- SPECIAL pick ----------------

  function isSpecialOpen() { return specialOverlay && !specialOverlay.classList.contains("hidden"); }

  function effectLabel(kind) {
    switch (kind) {
      case "RARITY_UP":    return "강화 계승 — 타입 유지 + 등급 +1";
      case "NEW_TOWER":    return "완전 갱신 — 새 타입 + 고품질 등급";
      case "OPTION_UP":   return "옵션 각인 — 타입·등급 유지, 옵션 상향";
      case "HOT_OVERDRIVE": return "HOT 오버드라이브 — HOT 효과 2배";
      case "REROLL_REFUND": return "티켓 환급 (+1 일반)";
      default: return "SPECIAL";
    }
  }

  function closeSpecialPick() {
    if (!specialOverlay) return;
    specialOverlay.classList.add("hidden"); state.pendingSpecial=null; state.uiPause=false;
  }

  function openGameOver() {
    if (!gameoverOverlay) return;
    buyMenu.classList.add("hidden"); tooltip.classList.add("hidden");
    if (helpOverlay) helpOverlay.classList.add("hidden");
    if (specialOverlay) specialOverlay.classList.add("hidden");
    if (skillOverlay) skillOverlay.classList.add("hidden");

    const st = state.stage;
    const sp = state.stageStats?.specials ?? 0;
    let bestText = "-";
    const best = state.stageStats?.best;
    if (best && best.rank >= 0) bestText = `${rarityName(best.rarity)} ${UNIT_DEFS[best.type]?.name??best.type}`;

    if (gameoverBody) {
      if (!state.metaAwarded) {
        const cleared = Math.max(0, st-1);
        const bestRank = best?.rank ?? 0;
        const bossTag = isBossRound(st) ? 1 : 0;
        const xpGain = Math.max(10, Math.round(30 + cleared*16 + bossTag*18 + sp*8 + bestRank*10));
        meta.xp = Math.max(0, (meta.xp??0) + xpGain);
        state.lastXpGain = xpGain; state.metaAwarded = true;
        saveMetaState(meta); syncMetaUI();
      }
      // ✅ 전체 런 통계 계산
      let totalDmg=0, totalKills=0, towerCount=0, bestDpsTower="—", bestDpsVal=0;
      for (const [, u] of state.units) {
        if (u.isSupport) continue;
        towerCount++;
        totalDmg += u.totalDamage||0;
        if ((u.totalDamage||0)>bestDpsVal) { bestDpsVal=u.totalDamage||0; bestDpsTower=`${rarityName(u.itemRarity)} ${u.name}`; }
      }
      gameoverBody.innerHTML = `
        <div style="margin-bottom:12px;font-size:16px;"><b>Stage ${st}</b> 에서 코어가 파괴되었습니다.</div>
        <div class="gameover-stats">
          <div class="gameover-stat"><div class="stat-label">도달 스테이지</div><div class="stat-value stage">${st}</div></div>
          <div class="gameover-stat"><div class="stat-label">획득 XP</div><div class="stat-value xp">+${state.lastXpGain||0}</div></div>
          <div class="gameover-stat"><div class="stat-label">보유 XP</div><div class="stat-value">${meta.xp??0}</div></div>
          <div class="gameover-stat"><div class="stat-label">타워 수</div><div class="stat-value">${towerCount}</div></div>
          <div class="gameover-stat"><div class="stat-label">총 피해량</div><div class="stat-value">${shortNum(totalDmg)}</div></div>
          <div class="gameover-stat"><div class="stat-label">MVP 타워</div><div class="stat-value" style="font-size:13px;">${safeText(bestDpsTower)}</div></div>
          <div class="gameover-stat"><div class="stat-label">SPECIAL 횟수</div><div class="stat-value">${sp}</div></div>
          <div class="gameover-stat"><div class="stat-label">최고 뽑기</div><div class="stat-value" style="font-size:13px;">${safeText(bestText)}</div></div>
        </div>
      `;
    }
    gameoverOverlay.classList.remove("hidden");
  }

  function applyRerollResultAtKey(key, result, { isSpecial = false } = {}) {
    if (!key || !result) return;
    const { nt, nr, opts, kind } = result;
    rebuildUnitAtKey(key, nt, nr, opts);
    const uu2 = state.units.get(key);
    if (uu2) uu2.optBoost = (result.optBoost != null) ? (result.optBoost|0) : (uu2.optBoost??0);
    if (isSpecial) {
      if (state.stageStats) state.stageStats.specials = (state.stageStats.specials??0)+1;
      const uu = state.units.get(key);
      if (uu) { addHitRing(uu.x, uu.y, "rgba(255,212,59,0.70)", true); addPuff(uu.x, uu.y, "rgba(255,212,59,0.45)", 1.25); }
      if (kind==="HOT_OVERDRIVE") state.specialBoosts.set(key, { hotMul:2, stage:state.stage });
      if (kind==="REROLL_REFUND") state.econ.tickets.common += 1;
      const ch = state.metaMods?.specialRefundChance ?? 0;
      if (ch > 0 && Math.random() < ch) {
        state.econ.tickets.common += 1;
        const uu3 = state.units.get(key);
        if (uu3) addFloater(uu3.x, uu3.y-18, "+1 일반", "rgba(255,255,255,0.85)", false);
      }
    }
    const uuJack = state.units.get(key);
    if (uuJack && uuJack.itemRarity===ITEM_RARITY.MYTHIC) {
      const ch = state.metaMods?.mythicJackpotChance ?? 0;
      if (ch > 0 && Math.random() < ch) {
        state.econ.tickets.legend += 1;
        addFloater(uuJack.x, uuJack.y-18, "+1 전설", "rgba(255,107,107,0.95)", true);
      }
    }
    const title = `${rarityName(nr)} ${UNIT_DEFS[nt]?.name??nt}`;
    state.msg = isSpecial ? { text:`SPECIAL PICK!  ${title}`, t:1.0 } : { text:title, t:0.8 };
    syncTopUI();
    if (state.selectedKey===key) { buildTooltip(state.units.get(key)); if (tooltip) tooltip.classList.remove("hidden"); }
  }

  function openSpecialPick(key, candidates) {
    if (!specialOverlay || !specialCards) { applyRerollResultAtKey(key, candidates&&candidates[0], { isSpecial:true }); return; }
    state.uiPause = true; state.pendingSpecial = { key, candidates };
    buyMenu.classList.add("hidden"); tooltip.classList.add("hidden");
    const html = (candidates||[]).map((c, idx) => {
      const rName = rarityName(c.nr); const rCol = rarityColor(c.nr); const uName = UNIT_DEFS[c.nt]?.name??c.nt;
      const optsHtml = (c.opts||[]).map((opt) => `<div style="color:${rarityColor(opt.rarity)};font-weight:${rarityRank(opt.rarity)>=3?800:600};">${safeText(formatOption(opt))}</div>`).join('');
      return `<button class="special-card" data-idx="${idx}" style="border-color:${rCol};"><div class="sc-title"><span class="${rarityClass(c.nr)}">${safeText(rName)}</span> ${safeText(uName)}</div><div class="sc-sub">${safeText(effectLabel(c.kind))} · 옵션 ${(c.opts||[]).length}줄</div><div class="sc-tag">${safeText(effectLabel(c.kind))}</div><div class="sc-opts">${optsHtml}</div></button>`;
    }).join('');
    specialCards.innerHTML = html || '<div class="small">후보 생성 실패</div>';
    specialOverlay.classList.remove("hidden");
  }

  function pickSpecialIndex(idx) {
    const p = state.pendingSpecial;
    if (!p || !p.candidates || !p.candidates[idx]) return;
    closeSpecialPick(); applyRerollResultAtKey(p.key, p.candidates[idx], { isSpecial:true });
  }

  if (specialCards) specialCards.addEventListener("click", (ev) => { const btn=ev.target.closest('.special-card'); if (!btn) return; const idx=Number(btn.getAttribute('data-idx')); if (Number.isFinite(idx)) pickSpecialIndex(idx); });
  if (specialRandomBtn) specialRandomBtn.addEventListener("click", () => { const p=state.pendingSpecial; if (!p||!p.candidates||p.candidates.length===0) return; pickSpecialIndex(Math.floor(Math.random()*p.candidates.length)); });

  // ---------------- Round & tickets ----------------

  function isBossRound(stage) { return stage % 10 === 0; }

  function startStage(stage) {
    const plan = (state.nextPlan && state.nextPlan.stage === stage) ? state.nextPlan : buildWavePlan(stage);
    state.currentPlan = plan;

    if (!state.stageStats || state.stageStats.stage !== stage) state.stageStats = makeStageStats(stage);
    state.stageStats.dmg.clear(); state.stageStats.kills.clear(); state.stageStats.crits.clear();

    // 스폰 일정: 성문마다 부대가 순서대로 출격 (여러 성문은 동시에)
    const events = [];
    const gateT = {};
    plan.gates.forEach((g, i) => { gateT[g] = i * 0.8; });
    for (const sq of plan.squads) {
      let t = gateT[sq.gate] ?? 0;
      if (sq.boss) t = Math.max(t, 3.5);
      sq.units.forEach((u, i) => events.push({ t: t + i * sq.spacing, u, gate: sq.gate }));
      gateT[sq.gate] = t + sq.units.length * sq.spacing + 2.4;
    }
    events.sort((x, y) => x.t - y.t);

    state.wave = {
      stage, boss: plan.boss, plan, events, idx: 0,
      elapsed: 0, doneSpawning: false, bossSpawned: false,
      totalSpawned: 0, totalToSpawn: events.length,
    };
    state.roundPhase = "RUN";
    state.msg = { text: plan.boss ? `BOSS ROUND ${stage}` : `ROUND ${stage}`, t: 1.4 };
    updateWaveTypeUI();
  }

  function grantStageRewards(stage) {
    const gain = { common: 0, rare: 0, legend: 0 };
    state.econ.tickets.common += 1; gain.common += 1;
    // 2스테이지마다 일반 +1 추가 (자원 여유)
    if (stage % 2 === 0) { state.econ.tickets.common += 1; gain.common += 1; }
    if (stage % 3 === 0) { state.econ.tickets.rare += 1; gain.rare += 1; }
    // 5스테이지마다 중간보상: 레어+1, 일반+2
    if (stage % 5 === 0 && !isBossRound(stage)) {
      state.econ.tickets.rare += 1; state.econ.tickets.common += 2;
      gain.rare += 1; gain.common += 2;
    }
    if (isBossRound(stage)) {
      state.econ.tickets.legend += 1; state.econ.tickets.rare += 2; state.econ.tickets.common += 2;
      gain.legend += 1; gain.rare += 2; gain.common += 2;
      const ch = state.metaMods?.bossExtraLegendChance ?? 0;
      if (ch > 0 && Math.random() < ch) { state.econ.tickets.legend += 1; gain.legend += 1; }
    }
    const cch = state.metaMods?.extraCommonChance ?? 0;
    if (cch > 0 && Math.random() < cch) { state.econ.tickets.common += 1; gain.common += 1; }
    const rch = state.metaMods?.extraRareChance ?? 0;
    if (rch > 0 && Math.random() < rch) { state.econ.tickets.rare += 1; gain.rare += 1; }
    return gain;
  }

  function clearStage(stage) {
    const g = grantStageRewards(stage);
    const tag = `+C${g.common} +R${g.rare} +L${g.legend}`;
    state.msg = { text: `CLEAR!  ${tag}`, t: 1.2 };
    state.stage += 1;
    state.roundPhase = "PREP";
    const base = isBossRound(state.stage) ? 3.5 : 2.5;
    state.prepTimer = Math.max(1.25, base - (state.metaMods?.prepReduceSec ?? 0));
    state.wave = null;
    applyShiftForUpcomingStage();
    state.stageStats = makeStageStats(state.stage);
    syncTopUI();
  }

  function decorateEnemyVisual(en) { en.animSeed = Math.random() * 10; }

  // 적 생성 (parent가 있으면 그 자리에서 분열/하차)
  function createEnemyUnit(u, gate, parent = null) {
    const en = makeEnemy(u.kind, state.stage, { affixes: u.affixes, champion: u.champion });
    decorateEnemyVisual(en);
    const ehm = state.metaMods?.enemyHpMul ?? 1;
    if (ehm !== 1) { en.maxHp = Math.max(1, Math.round(en.maxHp * ehm)); en.hp = en.maxHp; }
    en.gate = state.board.routes[gate] ? gate : "N";
    if (parent) {
      en.gate = parent.gate; en.phase = parent.phase; en.rushing = parent.rushing;
      en.dist = Math.max(0, parent.dist - Math.random() * 14); en.ringTravel = Math.max(0, parent.ringTravel - Math.random() * 14);
      en.laps = parent.laps; en.maxLaps = Math.max(en.maxLaps, parent.laps + 1);
      en.x = parent.x + (Math.random() - 0.5) * 14; en.y = parent.y + (Math.random() - 0.5) * 14;
    } else {
      en.dist = -Math.random() * 8;
      const p = routePoint(state.board.routes[en.gate], 0);
      en.x = p.x; en.y = p.y;
    }
    return en;
  }

  function shamanHeal(sh) {
    const R2 = 92 * 92;
    let n = 0;
    for (const o of state.enemies) {
      if (o.hp <= 0 || o.hp >= o.maxHp) continue;
      if (dist2(o.x, o.y, sh.x, sh.y) > R2) continue;
      const amt = Math.round(o.maxHp * (o.isBoss ? 0.015 : o === sh ? 0.03 : 0.06));
      o.hp = Math.min(o.maxHp, o.hp + amt);
      o.healFx = 0.5;
      if (n++ < 4) addFloater(o.x, o.y - 8, `+${amt}`, "rgba(120,255,160,0.95)", false);
    }
    sh.healFx = 0.7;
    addHitRing(sh.x, sh.y, "rgba(120,255,170,0.75)", true);
  }

  function confirmHighRarityReroll(actionName, unit, extraCostText="") {
    const isHigh = rarityRank(unit.itemRarity) >= rarityRank(ITEM_RARITY.LEGENDARY);
    if (!isHigh) return true;
    // 브라우저 confirm 대신 "한 번 더 누르면 실행" (임베드/샌드박스 환경에서도 동작)
    const now = performance.now();
    const a = _rerollArm;
    if (a.unit === unit && a.action === actionName && now - a.t < 3000) {
      _rerollArm = { unit: null, action: "", t: 0 };
      return true;
    }
    _rerollArm = { unit, action: actionName, t: now };
    state.msg = { text: `${rarityName(unit.itemRarity)} ${actionName}: 한 번 더 누르면 실행${extraCostText ? ` (${extraCostText})` : ""}`, t: 2.4 };
    return false;
  }
  let _rerollArm = { unit: null, action: "", t: 0 };

  // ---------------- Units actions ----------------

  function rebuildUnitAtKey(key, newType, newRarity, newOptions) {
    const prev = state.units.get(key);
    if (!prev) return;
    const cell = state.board.cells.find((cc) => cc.r===prev.r && cc.c===prev.c);
    const u = createUnit(newType, newRarity, newOptions, cell, state.board.pxPerCell);
    u.animSeed = prev.animSeed ?? Math.random() * 1000;
    u.kick = prev.kick ?? 0;
    u.optBoost = prev.optBoost ?? 0;
    u.totalDamage = prev.totalDamage ?? 0;
    u.dpsMeter = prev.dpsMeter ?? 0;
    // 이전 옵션 비교용 — 리롤/개조 직후 before/after 표시
    if (prev.prevOptions) { u.prevOptions = prev.prevOptions; u.prevOptionsTimer = prev.prevOptionsTimer ?? 0; }
    // 핀 초기화 (새 옵션 세트 적용 후)
    u.pinnedOptionIdxs = [];
    applyMetaToUnit(u);
    // 구매한 업그레이드 플래그 및 보너스 복원
    if (prev._aspdBuyCount) {
      u._aspdBuyCount = prev._aspdBuyCount;
      u.cooldown = Math.max(u.cooldownFloor ?? 0.22, u.cooldown * Math.pow(0.88, prev._aspdBuyCount));
    }
    if (prev._powerBuyCount) {
      u._powerBuyCount = prev._powerBuyCount;
      u.damage = Math.max(1, Math.round(u.damage * Math.pow(1.10, prev._powerBuyCount)));
    }
    if (prev._forgeBuyCount) {
      u._forgeBuyCount = prev._forgeBuyCount;
      u.damage = Math.max(1, Math.round(u.damage * Math.pow(1.15, prev._forgeBuyCount)));
    }
    if (prev._critAmpCount) {
      u._critAmpCount = prev._critAmpCount;
      u.critMult = (u.critMult ?? 2.0) + 0.40 * prev._critAmpCount;
    }
    if (prev._legendAwaken) {
      u._legendAwaken = true;
      u.damage = Math.max(1, Math.round(u.damage * 1.25));
      u.critChance = Math.min(0.95, (u.critChance ?? 0.05) + 0.06);
    }
    u.cd = Math.min(prev.cd, u.cooldown);
    state.units.set(key, u);
    recordBestRoll(u.type, u.itemRarity);
  }

  function acceptModPreview() {
    const pm = state.pendingMod; if (!pm) return;
    const { key, previewOpts, cost } = pm;
    const u = state.units.get(key); if (!u) return;
    if (state.econ.tickets.rare < cost) { state.msg={text:`레어 티켓 ${cost} 필요`,t:0.8}; return; }
    state.econ.tickets.rare -= cost;
    u.prevOptions = [...u.options];
    u.prevOptionsTimer = 4.0;
    state.pendingMod = null;
    rebuildUnitAtKey(key, u.type, u.itemRarity, previewOpts);
    const nu = state.units.get(key);
    if (nu) { nu.prevOptions = u.prevOptions; nu.prevOptionsTimer = 4.0; nu.pinnedOptionIdxs = []; }
    syncTopUI(); buildTooltip(nu ?? u);
  }

  function cancelModPreview() {
    state.pendingMod = null;
    if (state.selectedKey) buildTooltip(state.units.get(state.selectedKey));
  }

  function modSelectedUnit() {
    const key = state.selectedKey; if (!key) return;
    const u = state.units.get(key); if (!u) return;

    // 이미 이 타워의 미리보기가 열려 있으면 수락으로 처리
    if (state.pendingMod && state.pendingMod.key === key) { acceptModPreview(); return; }

    const pins = Array.isArray(u.pinnedOptionIdxs) ? u.pinnedOptionIdxs.filter(i => i >= 0 && i < u.options.length) : [];
    const cost = 1 + pins.length; // 핀 1개당 레어 티켓 +1
    if (state.econ.tickets.rare < cost) { state.msg={text:`레어 티켓 ${cost} 필요`,t:0.8}; return; }

    // 미리보기 옵션 생성
    const optCap = optionCapRarityForUnit(u);
    const freshOpts = rollOptions(u.type, optCap);
    // 핀된 옵션은 원본 유지
    const previewOpts = freshOpts.map((opt, i) => {
      const pinned = pins.find(pi => pi === i);
      return (pinned != null) ? u.options[i] : opt;
    });

    state.pendingMod = { key, previewOpts, cost };
    buildTooltip(u); // 미리보기 UI 포함 tooltip 갱신
  }

  function awakenSelectedUnit() {
    const key = state.selectedKey; if (!key) return;
    const u = state.units.get(key); if (!u) return;
    if (u.itemRarity===ITEM_RARITY.MYTHIC) { state.msg={text:"신화는 각성 불가",t:0.9}; return; }
    if (state.econ.tickets.legend <= 0) { state.msg={text:"전설 티켓 부족",t:0.9}; return; }
    state.econ.tickets.legend -= 1;
    const nr = nextRarity(u.itemRarity);
    const optCap = applyRarityBoost(nr, optionBoostForUnit(u));
    const opts = rollOptions(u.type, optCap);
    rebuildUnitAtKey(key, u.type, nr, opts);
    state.msg={text:"각성!",t:0.8}; syncTopUI(); buildTooltip(state.units.get(key));
  }

  function rerollSelectedUnit() {
    const key = state.selectedKey; if (!key) return;
    const u = state.units.get(key); if (!u) return;
    const isHot = isHotKey(key);
    const streak = state.rerollStreak.key===key ? state.rerollStreak.count : 0;
    const willSpecial = streak >= REROLL_STREAK_NEED;
    if (state.econ.tickets.common <= 0) { state.msg={text:"일반 티켓 부족",t:0.8}; return; }
    if (!confirmHighRarityReroll("리롤", u, "비용: 일반 1")) return;
    // 리롤 전 옵션 저장 (비교 표시용)
    u.prevOptions = [...u.options];
    u.prevOptionsTimer = 4.0;
    state.econ.tickets.common -= 1;
    const refundCh = state.metaMods?.rerollRefundChance ?? 0;
    if (refundCh > 0 && Math.random() < refundCh) {
      state.econ.tickets.common += 1;
      // 환불 시 눈에 잘 띄는 피드백
      addFloater(u.x, u.y-28, "리롤 환급! +1", "rgba(99,230,190,0.98)", true);
      const ticketEl = document.getElementById("t-common");
      if (ticketEl) { ticketEl.parentElement?.classList.add("ticket-flash"); setTimeout(() => ticketEl.parentElement?.classList.remove("ticket-flash"), 600); }
    }
    if (willSpecial) { state.rerollStreak={key:null, count:0}; }
    else {
      const nextCount = state.rerollStreak.key===key ? (streak+1) : 1;
      state.rerollStreak = { key, count: nextCount };
    }
    if (willSpecial) {
      const baseBoost = optionBoostForUnit(u);
      const candidates = [];

      // A: 강화 계승 — 타입 유지, 등급 +1, 새 옵션
      {
        const nt = u.type;
        const nr = rarityRank(u.itemRarity) >= rarityRank(ITEM_RARITY.MYTHIC)
          ? ITEM_RARITY.MYTHIC : nextRarity(u.itemRarity);
        const optCap = applyRarityBoost(nr, baseBoost);
        const opts = rollOptions(nt, optCap);
        candidates.push({ kind: "RARITY_UP", nt, nr, opts, optBoost: baseBoost });
      }

      // B: 완전 갱신 — 다른 타입, 고품질 등급 (RARE 이상 보장, 베스트오브4), 베스트오브3 옵션
      {
        let nt = rollUnitType(); let guard = 8;
        while (guard-- > 0 && nt === u.type) nt = rollUnitType();
        const rarityRolls = [1,2,3,4].map(() => rollItemRarityForDrawWithMeta());
        rarityRolls.sort((a, b) => rarityRank(b) - rarityRank(a));
        let nr = rarityRolls[0];
        if (rarityRank(nr) < rarityRank(ITEM_RARITY.RARE)) nr = ITEM_RARITY.RARE;
        nr = applyRarityUpChances(nr);
        const optCap = applyRarityBoost(nr, baseBoost);
        const opts = rollOptionsBestOf(3, rollOptions, nt, optCap, rarityRank, OPTION_KIND);
        candidates.push({ kind: "NEW_TOWER", nt, nr, opts, optBoost: baseBoost });
      }

      // C: 옵션 각인 (HOT ZONE이면 HOT 오버드라이브) — 타입·등급 유지, optBoost+1
      if (isHot) {
        const nt = u.type; const nr = u.itemRarity;
        const newBoost = Math.min(2, baseBoost + 1);
        const opts = rollOptions(nt, applyRarityBoost(nr, newBoost));
        candidates.push({ kind: "HOT_OVERDRIVE", nt, nr, opts, optBoost: newBoost });
      } else {
        const nt = u.type; const nr = u.itemRarity;
        const newBoost = Math.min(2, baseBoost + 1);
        const opts = rollOptions(nt, applyRarityBoost(nr, newBoost));
        candidates.push({ kind: "OPTION_UP", nt, nr, opts, optBoost: newBoost });
      }

      state.msg={text:"SPECIAL PICK!",t:0.8}; openSpecialPick(key, candidates); syncTopUI(); return;
    }
    const nt = rollUnitType();
    const postCount = state.rerollStreak.key===key ? state.rerollStreak.count : 0;
    const bestOfBase = (postCount>=REROLL_STREAK_NEED) ? 3 : (postCount>=1 ? 2 : 1);
    const bestOfBonus = state.metaMods?.streakBestOfBonus ?? 0;
    const bestOf = Math.min(4, bestOfBase+bestOfBonus);
    const nr = bestOf>1 ? rollItemRarityBestOf(bestOf, rollItemRarityForDrawWithMeta, rarityRank) : rollItemRarityForDrawWithMeta();
    const optCap = applyRarityBoost(nr, optionBoostForUnit(u));
    const opts = bestOf>1 ? rollOptionsBestOf(bestOf, rollOptions, nt, optCap, rarityRank, OPTION_KIND) : rollOptions(nt, optCap);
    rebuildUnitAtKey(key, nt, nr, opts);
    const bonusTag = bestOf>1 ? ` (BONUSx${bestOf})` : "";
    state.msg={text:`${rarityName(nr)} ${UNIT_DEFS[nt]?.name??nt}${bonusTag}`,t:0.8};
    syncTopUI(); buildTooltip(state.units.get(key));
  }

  function typeRerollSelectedUnit() {
    const key = state.selectedKey; if (!key) return;
    const u = state.units.get(key); if (!u) return;
    if (state.econ.tickets.common <= 0) { state.msg={text:"일반 티켓 부족",t:0.8}; return; }
    if (state.econ.tickets.rare <= 0) { state.msg={text:"레어 티켓 부족",t:0.8}; return; }
    if (!confirmHighRarityReroll("타입고정리롤", u, "비용: 일반1 + 레어1")) return;

    u.prevOptions = [...u.options];
    u.prevOptionsTimer = 4.0;
    state.econ.tickets.common -= 1;
    state.econ.tickets.rare -= 1;

    // 환불 체크
    const refundCh = state.metaMods?.rerollRefundChance ?? 0;
    if (refundCh > 0 && Math.random() < refundCh) {
      state.econ.tickets.common += 1;
      addFloater(u.x, u.y-28, "환급! +1 일반", "rgba(99,230,190,0.98)", true);
    }

    // 현재 등급 이상 보장, 베스트오브3 등급 롤
    const minRankVal = rarityRank(u.itemRarity);
    const rolls = [1,2,3].map(() => rollItemRarityForDrawWithMeta());
    rolls.sort((a, b) => rarityRank(b) - rarityRank(a));
    let nr = rolls[0];
    if (rarityRank(nr) < minRankVal) nr = u.itemRarity;
    nr = applyRarityUpChances(nr);

    const streak = state.rerollStreak.key===key ? state.rerollStreak.count : 0;
    const bestOfBonus = state.metaMods?.streakBestOfBonus ?? 0;
    const bestOf = Math.min(3, 1 + bestOfBonus + (streak >= 1 ? 1 : 0));
    const optCap = applyRarityBoost(nr, optionBoostForUnit(u));
    const opts = bestOf > 1 ? rollOptionsBestOf(bestOf, rollOptions, u.type, optCap, rarityRank, OPTION_KIND) : rollOptions(u.type, optCap);

    // 스트릭 리셋 (타입 고정 리롤은 같은 타입이므로 streak 유지)
    state.rerollStreak = { key, count: streak + 1 };

    rebuildUnitAtKey(key, u.type, nr, opts);
    const nu = state.units.get(key);
    if (nu) { nu.prevOptions = u.prevOptions; nu.prevOptionsTimer = 4.0; }
    state.msg={text:`타입고정 → ${rarityName(nr)} ${UNIT_DEFS[u.type]?.name??u.type}`,t:0.9};
    syncTopUI(); buildTooltip(state.units.get(key));
  }

  function rollItemRarityForLegendReroll(minRank) {
    const r = Math.random(); const rLegend = rarityRank(ITEM_RARITY.LEGENDARY);
    if (minRank<=rLegend) { if (r<0.92) return ITEM_RARITY.LEGENDARY; if (r<0.995) return ITEM_RARITY.UNIQUE; return ITEM_RARITY.MYTHIC; }
    if (r<0.97) return ITEM_RARITY.UNIQUE; return ITEM_RARITY.MYTHIC;
  }

  function legendRerollSelectedUnit() {
    const key = state.selectedKey; if (!key) return;
    const u = state.units.get(key); if (!u) return;
    if (u.itemRarity===ITEM_RARITY.MYTHIC) return;
    if (state.econ.tickets.legend<=0) { state.msg={text:"전설 티켓 부족",t:0.9}; return; }
    const cc = state.legendRerollCommonCost ?? LEGEND_REROLL_COMMON_COST_BASE;
    if (state.econ.tickets.common<cc) { state.msg={text:`일반 티켓 ${cc} 필요`,t:0.9}; return; }
    if (!confirmHighRarityReroll("전설리롤", u, `비용: 전설1+일반${cc}`)) return;
    state.econ.tickets.legend -= 1; state.econ.tickets.common -= cc;
    const nt = pickLegendUnitType(u.type);
    const minRank = Math.max(rarityRank(ITEM_RARITY.LEGENDARY), rarityRank(u.itemRarity));
    const nr = applyRarityUpChances(rollItemRarityForLegendReroll(minRank));
    const optCap = applyRarityBoost(nr, optionBoostForUnit(u));
    const opts = rollOptions(nt, optCap);
    rebuildUnitAtKey(key, nt, nr, opts);
    const uuJack = state.units.get(key);
    if (uuJack && uuJack.itemRarity===ITEM_RARITY.MYTHIC) {
      const ch = state.metaMods?.mythicJackpotChance ?? 0;
      if (ch>0 && Math.random()<ch) { state.econ.tickets.legend+=1; addFloater(uuJack.x, uuJack.y-18, "+1 전설", "rgba(255,107,107,0.95)", true); }
    }
    state.msg={text:`${rarityName(nr)} ${UNIT_DEFS[nt]?.name??nt}`,t:0.9}; syncTopUI(); buildTooltip(state.units.get(key));
  }

  function drawUnitAtCell(cell) {
    if (!cell) return;
    if (cell.r===2 && cell.c===2) return;
    const key = cellKey(cell.r, cell.c);
    if (state.units.has(key)) return;
    if (state.econ.tickets.common<=0) return;
    state.econ.tickets.common -= 1;
    const type = rollUnitType(); const rarity = rollItemRarityForDrawWithMeta();
    const opts = rollOptions(type, rarity);
    const unit = createUnit(type, rarity, opts, cell, state.board.pxPerCell);
    unit.animSeed = Math.random() * 1000; unit.kick = 0;
    applyMetaToUnit(unit);
    state.units.set(key, unit); recordBestRoll(unit.type, unit.itemRarity);
    if (unit.itemRarity===ITEM_RARITY.MYTHIC) {
      const ch = state.metaMods?.mythicJackpotChance ?? 0;
      if (ch>0 && Math.random()<ch) { state.econ.tickets.legend+=1; state.msg={text:"JACKPOT! 전설 +1",t:0.9}; }
    }
    syncTopUI();
  }

  // ---------------- Stage stats ----------------

  function statAdd(map, key, v) { if (!map) return; map.set(key, (map.get(key)||0)+v); }

  function recordDamage(key, dmg, isCrit) {
    const u = key ? state.units.get(key) : null;
    if (u) { u.totalDamage=(u.totalDamage||0)+dmg; u.dpsMeter=(u.dpsMeter||0)+dmg; }
    const st = state.stageStats;
    if (!st || st.stage!==state.stage) return;
    statAdd(st.dmg, key, dmg);
    if (isCrit) statAdd(st.crits, key, 1);
  }

  function recordKill(key) {
    const st = state.stageStats;
    if (!st || st.stage!=null && st.stage!==state.stage) return;
    statAdd(st.kills, key, 1);
  }

  function recordBestRoll(type, rarity) {
    const st = state.stageStats;
    if (!st || st.stage!==state.stage) return;
    const rk = rarityRank(rarity);
    if (rk > (st.best?.rank??-1)) st.best = { rank:rk, rarity, type };
  }

  // ---------------- Combat logic ----------------

  function enemyProgress(en) {
    return (en.prog || 0) + (en.rushing ? 10 : 0);
  }

  function pressureProgress(en) {
    if (en.rushing) return 1;
    return clamp(en.prog || 0, 0, 1);
  }

  function berserkerScore(en) { let s=enemyProgress(en); if(en.isBoss) s+=1000; else if(en.type===ENEMY_TYPES.ELITE) s+=100; return s; }
  function bossScore(en) { return (en.isBoss?10000:0)+enemyProgress(en); }
  function eliteScore(en) { return (en.type===ENEMY_TYPES.ELITE?3000:0)+enemyProgress(en); }
  function lowHpScore(en) { return (1-(en.maxHp>0?clamp(en.hp/en.maxHp,0,1):1))*10+enemyProgress(en); }
  function highHpScore(en) { return Math.log10((en.maxHp??1)+1)*5+enemyProgress(en); }

  function sortTargetsForUnit(u, arr) {
    const mode = u?.targetPriority;
    if (!mode||mode==="FRONT") { arr.sort((a,b)=>enemyProgress(b)-enemyProgress(a)); return; }
    switch (mode) {
      case "BERSERKER": arr.sort((a,b)=>berserkerScore(b)-berserkerScore(a)); return;
      case "BOSS": arr.sort((a,b)=>bossScore(b)-bossScore(a)); return;
      case "ELITE": arr.sort((a,b)=>eliteScore(b)-eliteScore(a)); return;
      case "LOW_HP": arr.sort((a,b)=>lowHpScore(b)-lowHpScore(a)); return;
      case "HIGH_HP": arr.sort((a,b)=>highHpScore(b)-highHpScore(a)); return;
      case "NEAR": arr.sort((a,b)=>{const ux=u.x??0,uy=u.y??0;const d=dist2(a.x,a.y,ux,uy)-dist2(b.x,b.y,ux,uy);return d!==0?d:enemyProgress(b)-enemyProgress(a);}); return;
      case "FAR": arr.sort((a,b)=>{const ux=u.x??0,uy=u.y??0;const d=dist2(b.x,b.y,ux,uy)-dist2(a.x,a.y,ux,uy);return d!==0?d:enemyProgress(b)-enemyProgress(a);}); return;
      case "BACK": arr.sort((a,b)=>enemyProgress(a)-enemyProgress(b)); return;
      default: arr.sort((a,b)=>enemyProgress(b)-enemyProgress(a)); return;
    }
  }

  function applySlow(en, factor, duration) {
    if (duration<=0) return;
    const sp = state.metaMods?.slowPower ?? 0;
    const f2 = sp>0 ? (factor*(1-sp)) : factor;
    en.slows.push({ factor:clamp(f2,0.18,0.98), t:duration });
  }

  function armorInteraction(pen, armor) {
    const a = Math.max(0, Number(armor)||0), p = Math.max(0, Number(pen)||0);
    if (a<=0.01) return { mul:1.0, ricochet:false };
    if (p>=a) { const over=p-a; return { mul:1+Math.min(0.15,over*0.03), ricochet:false }; }
    const ratio = clamp(p/a,0,1);
    const mul = 0.10+0.90*ratio*ratio;
    return { mul, ricochet:mul<0.78 };
  }

  function calcDamage(u, en, extra={}) {
    let dmg = u.damage * (extra.dmgMul??1);
    if (u.executeBonus>0 && en.hp/en.maxHp<=0.35) dmg *= 1+u.executeBonus;
    const m = state.metaMods;
    if (m) {
      if (en.isBoss) dmg *= 1+(m.bossDmgPct??0);
      else if (en.type===ENEMY_TYPES.ELITE) dmg *= 1+(m.eliteDmgPct??0);
      const pp = pressureProgress(en);
      if (pp>0) dmg *= 1+(m.pressureDmgPct??0)*pp;
      if (en.hp/en.maxHp<=0.35) dmg *= 1+(m.executeDmgPct??0);
    }
    if (u.pressureDmg>0) { const pp2=pressureProgress(en); if(pp2>0) dmg*=1+u.pressureDmg*pp2; }
    if (u.maxHpPctDmg>0) dmg += en.maxHp*u.maxHpPctDmg;
    // 저주: 받는 피해 증폭
    if (en.curseMul>1.0) dmg *= en.curseMul;
    let isCrit = false;
    const cc = clamp((u.critChance+(extra.critAdd??0))*(extra.critChanceMul??1),0,0.95);
    if (cc>0 && Math.random()<cc) { isCrit=true; dmg*=u.critMult; }
    const rawDmg = Math.max(1, Math.round(dmg));
    const ai = armorInteraction(u.penetration, en.armor);
    return { dmg:Math.max(1,Math.round(rawDmg*ai.mul)), rawDmg, isCrit, ricochet:ai.ricochet, armorMul:ai.mul };
  }

  function addBeam(x1, y1, x2, y2, color, thick=2, type=null) {
    if (!state.vfxEnabled) return;
    const dur = (type==="MORTAR"||type==="CANNON") ? 0.26 : (type==="SNIPER") ? 0.14 : 0.18;
    const beam = { x1, y1, x2, y2, t: dur, dur, prog: 0, color, thick, type };
    if (type === "TESLA") {
      beam.zigzag = Array.from({length: 6}, () => (Math.random()-0.5) * 14);
    }
    if (state.beams.length < 60) state.beams.push(beam);
    // 머즐 플래시 퍼프
    const dx=x2-x1, dy=y2-y1, len=Math.hypot(dx,dy);
    if (len>20 && state.puffs.length < 180) {
      const nx=dx/len, ny=dy/len;
      for (let i=0; i<3; i++) {
        state.puffs.push({ x:x1+nx*8,y:y1+ny*8,vx:nx*(30+Math.random()*30)+(Math.random()-0.5)*14,vy:ny*(30+Math.random()*30)+(Math.random()-0.5)*14,t:0.14+Math.random()*0.08,life:0.22,g:0,fric:0.82,r:1.8+Math.random()*1.4,color });
      }
    }
  }

  function triggerScreenShake(strength=0.25, dur=0.20, maxOffset=12) {
    if (!state.vfxEnabled) return;
    const s = state.screenShake; if (!s) return;
    s.life=Math.max(s.life||0,dur); s.t=Math.max(s.t||0,dur);
    s.strength=clamp((s.strength||0)+strength,0,1); s.maxOffset=Math.max(s.maxOffset||12,maxOffset);
    if (!s.seed) s.seed=Math.random()*1000;
  }

  function addFloater(x, y, text, color, crit) {
    const isNum=/^\d+$/.test(String(text));
    const dmgCrit = !!crit && isNum;
    const life = dmgCrit?0.95:0.85;
    if (state.floaters.length < 40) state.floaters.push({ x,y,text,t:life,life,vy:dmgCrit?-52:-38,size:dmgCrit?24:16,color,crit,seed:Math.random()*1000 });
  }

  function densityScoreAt(candidate, all, r2) {
    let score=0;
    for (const en of all) { if(dist2(en.x,en.y,candidate.x,candidate.y)<=r2) score+=en.isBoss?1.35:(en.type===ENEMY_TYPES.ELITE?1.15:1.0); }
    return score;
  }

  function smartTargetsForUnit(u, inRange, shotCount) {
    const n = Math.max(1, Math.min(shotCount|0, inRange.length));
    if (inRange.length<=1) return inRange.slice(0,n);
    const ordered = inRange.slice();
    sortTargetsForUnit(u, ordered);
    if (u.type===UNIT_TYPES.MORTAR || u.type===UNIT_TYPES.CANNON) {
      const cand=ordered.slice(0,Math.min(10,ordered.length));
      const r=Math.max(1.0,u.blastRadiusCells||0)*state.board.pxPerCell;
      const r2=r*r;
      const scores=new Map();
      for (const e of cand) scores.set(e.id, densityScoreAt(e,inRange,r2));
      cand.sort((a,b)=>{const da=scores.get(a.id)||0,db=scores.get(b.id)||0;return db!==da?db-da:enemyProgress(b)-enemyProgress(a);});
      return cand.slice(0,n);
    }
    if (u.type===UNIT_TYPES.SNIPER||u.type===UNIT_TYPES.GIANTSLAYER) {
      const cand=ordered.slice(0,Math.min(12,ordered.length));
      cand.sort((a,b)=>b.hp!==a.hp?b.hp-a.hp:enemyProgress(b)-enemyProgress(a));
      return cand.slice(0,n);
    }
    return ordered.slice(0,n);
  }

  function addHitRing(x, y, color, crit=false, towerType=null) {
    if (!state.vfxEnabled) return;
    // 임팩트 스타버스트 (확장 X — 즉시 최대 크기로 등장 후 페이드)
    const burst = crit
      ? { r: 22, life: 0.30, spikes: 8, innerRatio: 0.36, lw: 2.2 }
      : { r: 14, life: 0.20, spikes: 6, innerRatio: 0.40, lw: 1.6 };
    if (state.rings.length < 30) state.rings.push({ x, y, t: burst.life, life: burst.life, r: burst.r, grow: 0,
                       color, crit, spikes: burst.spikes,
                       innerRatio: burst.innerRatio, lw: burst.lw });

    // ── 중세 타격 스파크 (타입별 색상/형태) ──
    const isFrost  = towerType === "FROST";
    const isTesla  = towerType === "TESLA";
    const isCannon = towerType === "MORTAR" || towerType === "CANNON";
    const sparkN   = crit ? 9 : 6;
    const sparkCol = isFrost ? "#c5f6fa" : isTesla ? "#ffe066" : color;

    for (let i = 0; i < sparkN; i++) {
      const baseAng = (i / sparkN) * Math.PI * 2;
      const ang = baseAng + (Math.random() - 0.5) * 0.55;
      const spd = crit
        ? 85 + Math.random() * 75
        : 55 + Math.random() * 50;
      const life = 0.18 + Math.random() * 0.14;
      // 프로스트: 얼음 파편(천천히), 캐논: 무거운 파편(짧게), 테슬라: 전기 호(빠르게)
      const grav  = isFrost ? 20 : isCannon ? 80 : 30;
      const fric  = isFrost ? 0.88 : isCannon ? 0.78 : 0.82;
      if (state.puffs.length < 180) state.puffs.push({
        x, y,
        vx: Math.cos(ang) * spd, vy: Math.sin(ang) * spd,
        t: life, life, g: grav, fric,
        r: crit ? 2.2 : 1.4,
        color: sparkCol, spark: true
      });
    }

    // ── 캐논/모타르: 추가 연기 잔해 파편 ──
    if (isCannon) {
      for (let i = 0; i < (crit ? 5 : 3); i++) {
        const ang = Math.random() * Math.PI * 2;
        const spd = 30 + Math.random() * 40;
        if (state.puffs.length < 180) state.puffs.push({
          x, y,
          vx: Math.cos(ang)*spd, vy: Math.sin(ang)*spd - 25,
          t: 0.30 + Math.random()*0.20, life: 0.50,
          g: 110, fric: 0.86,
          r: 2.5 + Math.random()*1.8,
          color: "rgba(140,110,80,0.72)", spark: false
        });
      }
    }

    // ── ×자 임팩트 슬래시 마크 ──
    if (crit || isCannon) {
      state.slashes.push({
        x, y,
        t: 0.26, life: 0.26,
        size: crit ? 16 : 10,
        color,
        rot: Math.random() * Math.PI * 0.5   // 0~90° 랜덤 회전
      });
    }
  }

  function addPuff(x, y, color, power=1.0) {
    if (!state.vfxEnabled) return;
    const vfx=VFX_INTENSITY_BASE;
    const count=Math.max(2,Math.round((6+6*power)*vfx));
    for (let i=0; i<count; i++) {
      const ang=Math.random()*Math.PI*2;
      const spd=(40+Math.random()*120)*power*(0.75+0.25*vfx);
      const life=0.45+Math.random()*0.25;
      if (state.puffs.length < 180) state.puffs.push({ x,y,vx:Math.cos(ang)*spd,vy:Math.sin(ang)*spd-10,t:life,life,g:90,fric:0.90,r:2+Math.random()*3,color });
    }
  }

  function dealDamage(attackerKey, u, en, baseDmg, isCrit, hitX, hitY, flags={}) {
    const ric=!!flags.ricochet;
    en.hp-=baseDmg; en.hitFlash=0.14;
    if (attackerKey) { en.lastHitKey=attackerKey; recordDamage(attackerKey,baseDmg,isCrit); }
    const ringCol=rarityColor(u.itemRarity);
    const floaterCol=isCrit?"rgba(255,215,0,0.98)":(ric?"rgba(210,210,210,0.92)":"rgba(255,255,255,0.92)");
    addFloater(hitX,hitY,`${baseDmg}`,floaterCol,isCrit);
    addHitRing(hitX,hitY,ringCol,isCrit,u.type);
    if (ric && flags.showRicochetText!==false) {
      en.ricochetPopupCd=en.ricochetPopupCd??0;
      if (en.ricochetPopupCd<=0) { addFloater(hitX,hitY-18,"도탄!","rgba(210,210,210,0.92)",false); en.ricochetPopupCd=0.35; }
    }
    if (u.slowDuration>0) applySlow(en,u.slowFactor,u.slowDuration);
    // 점화 (IGNITE): 화염 지속피해 적용
    if (u.igniteChance>0 && Math.random()<u.igniteChance) {
      const dpt = Math.max(1, Math.round(u.damage * u.igniteDmgRatio));
      const dur = 3.0;
      if (!en.ignite || en.ignite.dmgPerTick < dpt) {
        en.ignite = { dmgPerTick: dpt, t: dur, tick: 0 };
      }
    }
    // 저주 (CURSE): 피해 증폭 디버프 부여
    if (u.curseChance>0 && Math.random()<u.curseChance) {
      const mul = 1 + u.curseDmgMul;
      if (mul > (en.curseMul ?? 1.0)) { en.curseMul = mul; en.curseT = 5.0 + u.curseDmgMul * 4; }
    }
  }

  // 관통 (PIERCE): 같은 방향 ±30° 적 추가 타격
  function applyPierce(attackerKey, u, mainEn, baseDmg, hitX, hitY) {
    if (!u.pierce || u.pierce <= 0) return;
    const angle = Math.atan2(mainEn.y - u.y, mainEn.x - u.x);
    const tol = Math.PI / 6; // 30°
    const rangeR2 = (u.range * 1.5) ** 2;
    let count = 0;
    for (const en of state.enemies) {
      if (count >= u.pierce) break;
      if (en.id === mainEn.id || en.hp <= 0) continue;
      const d2 = (en.x - u.x) ** 2 + (en.y - u.y) ** 2;
      if (d2 > rangeR2) continue;
      const a2 = Math.atan2(en.y - u.y, en.x - u.x);
      let diff = Math.abs(angle - a2);
      if (diff > Math.PI) diff = 2 * Math.PI - diff;
      if (diff < tol) {
        const hit = calcDamage(u, en);
        dealDamage(attackerKey, u, en, hit.dmg, hit.isCrit, en.x, en.y, { ricochet: false });
        count++;
      }
    }
  }

  function applySplash(attackerKey, u, centerX, centerY, mainTargetId, mainRawDmg) {
    if (u.blastRadiusCells<=0||u.splashMul<=0) return;
    const r2=(u.blastRadiusCells*state.board.pxPerCell)**2;
    for (const en of state.enemies) {
      if (en.id===mainTargetId) continue;
      if (dist2(en.x,en.y,centerX,centerY)<=r2) {
        const ai=armorInteraction(u.penetration,en.armor);
        const splashDmg=Math.max(1,Math.round(Math.max(1,Math.round(mainRawDmg*u.splashMul))*ai.mul));
        en.hp-=splashDmg; en.hitFlash=0.10;
        if (attackerKey) { en.lastHitKey=attackerKey; recordDamage(attackerKey,splashDmg,false); }
        addFloater(en.x,en.y,`${splashDmg}`,ai.ricochet?"rgba(210,210,210,0.82)":"rgba(255,255,255,0.85)",false);
        addHitRing(en.x,en.y,"rgba(255,255,255,0.55)",false);
        if (u.slowDuration>0) applySlow(en,u.slowFactor,u.slowDuration*0.75);
      }
    }
  }

  function applyRicochet(attackerKey, u, fromEnemy, startRawDmg, hitX, hitY) {
    if (u.ricochet<=0) return;
    let last=fromEnemy, raw=startRawDmg;
    const used=new Set([fromEnemy.id]);
    const chainR2=(state.board.pxPerCell*3.0)**2;
    for (let i=0; i<u.ricochet; i++) {
      raw=Math.max(1,Math.round(raw*u.ricochetFactor));
      let best=null, bestD2=Infinity;
      for (const en of state.enemies) {
        if (used.has(en.id)) continue;
        const d2=dist2(en.x,en.y,last.x,last.y);
        if (d2<=chainR2&&d2<bestD2) { best=en; bestD2=d2; }
      }
      if (!best) break;
      used.add(best.id);
      addBeam(last.x,last.y,best.x,best.y,"rgba(255,255,255,0.55)");
      const ai=armorInteraction(u.penetration,best.armor);
      const dmg=Math.max(1,Math.round(raw*ai.mul));
      best.hp-=dmg; best.hitFlash=0.10;
      if (attackerKey) { best.lastHitKey=attackerKey; recordDamage(attackerKey,dmg,false); }
      addFloater(best.x,best.y,`${dmg}`,ai.ricochet?"rgba(210,210,210,0.92)":"rgba(255,255,255,0.92)",false);
      addHitRing(best.x,best.y,"rgba(255,255,255,0.45)",false);
      if (u.slowDuration>0) applySlow(best,u.slowFactor,u.slowDuration*0.65);
      last=best;
    }
  }

  function cleanupDeadEnemies() {
    if (state.enemies.length===0) return;
    const alive=[];
    for (const en of state.enemies) {
      if (en.hp>0) { alive.push(en); continue; }
      if (!en.diedToCore&&en.lastHitKey) recordKill(en.lastHitKey);
      if (!en.diedToCore && !en.escaped) {
        // 공성 망치: 고블린 3 하차 / 분열 특성: 졸개 2 분열
        const kids = en.kind === "RAM" ? ["GOBLIN", "GOBLIN", "GOBLIN"]
                   : (en.affixes && en.affixes.includes("SPLIT")) ? (en.kind === "WOLF" ? ["WOLF", "WOLF"] : ["GOBLIN", "GOBLIN"]) : null;
        if (kids) {
          for (const k of kids) alive.push(createEnemyUnit({ kind: k, affixes: [] }, en.gate, en));
          if (state.wave) { state.wave.totalToSpawn += kids.length; state.wave.totalSpawned += kids.length; }
          addFloater(en.x, en.y - 14, en.kind === "RAM" ? "하차!" : "분열!", "rgba(220,160,255,0.95)", true);
        }
        if (en.kind === "TREASURE") {
          let txt = "+일반2"; state.econ.tickets.common += 2;
          if (Math.random() < 0.3) { state.econ.tickets.rare += 1; txt += " +레어1"; }
          state.msg = { text: `💰 보물 획득! ${txt}`, t: 1.4 };
          addPuff(en.x, en.y, "rgba(255,212,59,0.95)", 2.0);
          syncTopUI();
        }
      }
      const c=en.color||"rgba(255,255,255,0.9)";
      const power=en.isBoss?3.0:(en.type===ENEMY_TYPES.ELITE?1.8:1.0);
      addPuff(en.x,en.y,c,power); addHitRing(en.x,en.y,c,en.isBoss||en.type===ENEMY_TYPES.ELITE);
      if (en.isBoss) {
        // 보스 킬: 추가 골드 파티클 버스트
        addPuff(en.x,en.y,"rgba(255,212,59,0.90)",1.8);
        addHitRing(en.x,en.y,"rgba(255,212,59,0.70)",true);
        state.msg={text:"BOSS DOWN!",t:1.1};
      }
    }
    state.enemies=alive;
  }

  // ---------------- Aura ----------------

  function applyAuraBuffs() {
    for (const [,u] of state.units) { u.auraOn=false; u.auraRangeMul=1.0; u.auraCritChanceMul=1.0; }
    for (const [,sup] of state.units) {
      if (!sup||!sup.isSupport||sup.type!==UNIT_TYPES.RADAR) continue;
      const cells=Math.max(1,sup.auraProvideCells||1);
      const gs=state.board.gridSize||5;
      for (let dr=-cells; dr<=cells; dr++) {
        for (let dc=-cells; dc<=cells; dc++) {
          if (dr===0&&dc===0) continue;
          const rr=sup.r+dr, cc=sup.c+dc;
          if (rr<0||rr>=gs||cc<0||cc>=gs) continue;
          if (rr===2&&cc===2) continue;
          const k=cellKey(rr,cc); const tu=state.units.get(k);
          if (!tu||tu.isSupport) continue;
          tu.auraOn=true;
          tu.auraRangeMul=Math.max(tu.auraRangeMul||1.0,sup.auraProvideRangeMul||1.2);
          tu.auraCritChanceMul=Math.max(tu.auraCritChanceMul||1.0,sup.auraProvideCritChanceMul||1.2);
        }
      }
    }
  }

  function updateUnits(dt) {
    applyAuraBuffs();
    for (const [key, u] of state.units) {
      u.kick=Math.max(0,(u.kick||0)-dt*6); u.aimAngle=u.aimAngle??0;
      if (u.reloadT!=null&&u.reloadT>0) { u.reloadT=Math.max(0,u.reloadT-dt); if(u.reloadT<=0&&u.magSize>0) u.magAmmo=u.magSize; }
      if (u.overheatT!=null&&u.overheatT>0) { u.overheatT=Math.max(0,u.overheatT-dt); if(u.overheatT<=0) u.overheatShots=0; }
      if (u.isSupport) { u.aimAngle=(u.aimAngle+dt*0.9)%(Math.PI*2); continue; }
      const mods=stageModsForUnit(key,u);
      const def=UNIT_DEFS[u.type]||{};
      const effCooldown=Math.max(def.cooldownFloor??0.20, u.cooldown*mods.cdMul);
      u.cd-=dt;
      const rangeMul=u.auraOn?(u.auraRangeMul??1.0):1.0;
      const effRange=(u.range??0)*rangeMul;
      const r2=effRange*effRange;
      const inRange=r2>0?state.enemies.filter((en)=>dist2(en.x,en.y,u.x,u.y)<=r2):[];
      const shotCount=1+u.multiShots;
      const targetsForAim=inRange.length>0?smartTargetsForUnit(u,inRange,shotCount):[];
      if (targetsForAim.length>0) {
        const aim=targetsForAim[0]; const desired=Math.atan2(aim.y-u.y,aim.x-u.x);
        u.aimAngle=lerpAngle(u.aimAngle,desired,clamp(dt*14,0,1));
      }
      if (u.cd>0) continue;
      if (targetsForAim.length===0) { u.cd=0.05; continue; }
      if (u.reloadT>0) { u.cd=0.05; continue; }
      if (u.overheatT>0) { u.cd=0.05; continue; }
      if (u.magSize>0&&u.magAmmo<=0) { u.reloadT=u.reloadTime; u.cd=0.05; continue; }
      const targets=smartTargetsForUnit(u,inRange,shotCount);
      const critChanceMul=u.auraOn?(u.auraCritChanceMul??1.0):1.0;
      for (const en of targets) {
        const hit=calcDamage(u,en,{critAdd:mods.critAdd,dmgMul:mods.dmgMul,critChanceMul});
        const beamThick = [1.5,2,2.5,3,3.5,4.5][rarityRank(u.itemRarity)] ?? 2;
        addBeam(u.x,u.y,en.x,en.y,rarityColor(u.itemRarity),hit.isCrit?beamThick*1.6:beamThick,u.type);
        u.kick=Math.max(u.kick||0,0.18);
        dealDamage(key,u,en,hit.dmg,hit.isCrit,en.x,en.y,{ricochet:hit.ricochet});
        if (u.blastRadiusCells>0&&u.splashMul>0) applySplash(key,u,en.x,en.y,en.id,hit.rawDmg);
        if (u.ricochet>0) applyRicochet(key,u,en,hit.rawDmg,en.x,en.y);
        // 연격 (DOUBLE_STRIKE): 75% 위력 추가 공격
        if (u.doubleStrikeChance>0 && Math.random()<u.doubleStrikeChance && en.hp>0) {
          const hit2=calcDamage(u,en,{dmgMul:0.75,critAdd:0,critChanceMul:1});
          dealDamage(key,u,en,hit2.dmg,hit2.isCrit,en.x+6,en.y-6,{ricochet:false});
        }
        // 관통 (PIERCE): 같은 방향 추가 타격
        if (u.pierce>0) applyPierce(key,u,en,hit.dmg,en.x,en.y);
      }
      if (u.magSize>0) { u.magAmmo=Math.max(0,(u.magAmmo||0)-1); if(u.magAmmo<=0){u.magAmmo=0;u.reloadT=u.reloadTime;} }
      if (u.overheatMax>0) { u.overheatShots=(u.overheatShots||0)+1; if(u.overheatShots>=u.overheatMax){u.overheatShots=0;u.overheatT=u.overheatCool;} }
      const burstMul=(u.magSize>0&&u.magAmmo>0)?(u.burstCdMul||1.0):1.0;
      u.cd=effCooldown*burstMul;
    }
    cleanupDeadEnemies();
  }

  function updateEnemies(dt) {
    const core=state.board.core;
    const ring=state.board.ring, RP=rectPerimeter(ring);
    for (const en of state.enemies) {
      if (en.hp<=0) continue;
      if (en.healFx) en.healFx=Math.max(0,en.healFx-dt);
      // 정예 특성: 재생
      if (en.affixes && en.affixes.includes("REGEN") && en.hp<en.maxHp) en.hp=Math.min(en.maxHp, en.hp+en.maxHp*0.03*dt);
      // 주술사: 주기적 치유
      if (en.kind==="SHAMAN") { en.healT-=dt; if (en.healT<=0) { en.healT=1.6; shamanHeal(en); } }
      for (const s of en.slows) s.t-=dt;
      en.slows=en.slows.filter((s)=>s.t>0);
      if (en.ricochetPopupCd!=null) en.ricochetPopupCd=Math.max(0,en.ricochetPopupCd-dt);
      // 점화 DoT 처리
      if (en.ignite && en.ignite.t>0) {
        en.ignite.t-=dt;
        en.ignite.tick=(en.ignite.tick??0)-dt;
        if (en.ignite.tick<=0) {
          const bd=en.ignite.dmgPerTick;
          en.hp-=bd;
          addFloater(en.x,en.y-10,`${bd}`,"rgba(255,120,20,0.90)",false);
          en.ignite.tick=0.5;
        }
        if (en.ignite.t<=0) en.ignite=null;
      }
      // 저주 시간 감소
      if (en.curseT>0) { en.curseT-=dt; if(en.curseT<=0){en.curseMul=1.0;en.curseT=0;} }
      let slowMul=1.0;
      if (en.slows.length>0) { slowMul=1.0; for (const s of en.slows) slowMul=Math.min(slowMul,s.factor); }
      let spd=en.speed*slowMul;
      if (en.affixes && en.affixes.includes("FRENZY") && en.hp<en.maxHp*0.5) spd*=1.7;
      if (en.pendingCoreHit) { en.hitFlash=Math.max(0,en.hitFlash-dt*6); continue; }
      if (!en.rushing) {
        const rt=state.board.routes[en.gate]||state.board.routes.N;
        if (en.phase==="route") {
          en.dist+=spd*dt;
          if (en.dist>=rt.len) { en.phase="ring"; en.ringTravel=en.dist-rt.len; en.dist=rt.len; }
          else { const p=routePoint(rt,en.dist); en.x=p.x; en.y=p.y; }
        } else en.ringTravel+=spd*dt;
        if (en.phase==="ring") {
          en.laps=Math.floor(en.ringTravel/RP);
          if (en.laps>=en.maxLaps) {
            if (en.kind==="TREASURE") {
              en.escaped=true; en.diedToCore=true; en.hp=0;
              addPuff(en.x,en.y,"rgba(255,212,59,0.8)",1.2);
              state.msg={text:"보물 고블린이 도망쳤다…",t:1.2};
              continue;
            }
            en.rushing=true;
          }
          const p=pointOnRect(ring, rt.ringStart+en.ringTravel); en.x=p.x; en.y=p.y;
        }
        en.prog=(Math.min(Math.max(0,en.dist),rt.len)+en.ringTravel)/(rt.len+RP*en.maxLaps);
      } else {
        const vx=core.x-en.x, vy=core.y-en.y;
        const len=Math.hypot(vx,vy)||1; const rs=spd*1.25;
        en.x+=(vx/len)*rs*dt; en.y+=(vy/len)*rs*dt;
        if (Math.hypot(core.x-en.x,core.y-en.y)<=core.r*1.15) {
          const mul=state.metaMods?.coreDmgMul??1;
          en.pendingCoreHit=true; en.pendingCoreDmg=Math.max(1,Math.round(en.coreDmg*mul));
          en.x=core.x-(vx/len)*core.r*0.95; en.y=core.y-(vy/len)*core.r*0.95;
        }
      }
      en.hitFlash=Math.max(0,en.hitFlash-dt*6);
    }
  }

  function processPendingCoreHits() {
    if (state.gameOver) return;
    let any=false;
    for (const en of state.enemies) {
      if (!en.pendingCoreHit) continue;
      en.pendingCoreHit=false; const cdmg=Math.max(1,Math.round(en.pendingCoreDmg??en.coreDmg??1)); en.pendingCoreDmg=0;
      if (en.hp<=0) continue;
      any=true; en.diedToCore=true; en.hp=0;
      // 코어 방어막 체크
      if (state.coreShield) {
        state.coreShield=false; state.msg={text:`방어막 흡수!`,t:0.8}; syncTopUI(); continue;
      }
      state.coreHp-=cdmg;
      state.msg={text:`CORE -${cdmg}`,t:0.6};
      if (state.coreHp<=0) { state.coreHp=0; state.gameOver=true; openGameOver(); break; }
    }
    if (any) { if(state.coreHp<0) state.coreHp=0; syncTopUI(); cleanupDeadEnemies(); }
  }

  function updateWave(dt) {
    if (state.roundPhase!=="RUN"||!state.wave) return;
    const w=state.wave;
    w.elapsed+=dt;
    while (w.idx<w.events.length && w.events[w.idx].t<=w.elapsed) {
      const ev=w.events[w.idx++];
      const en=createEnemyUnit(ev.u, ev.gate);
      state.enemies.push(en);
      w.totalSpawned++;
      if (en.isBoss) { w.bossSpawned=true; state.msg={text:"👑 오우거 군주 출현!",t:1.6}; }
      else if (en.champion) state.msg={text:"⭐ 정예 대장 출현!",t:1.3};
    }
    if (w.idx>=w.events.length) w.doneSpawning=true;
    if (w.doneSpawning&&state.enemies.length===0) clearStage(w.stage);
  }

  function updateEffects(dt) {
    // 배경 파티클 업데이트
    for (const p of state.bgParticles) {
      p.x += p.vx * dt; p.y += p.vy * dt;
      p.pulse += p.pulseSpeed * dt;
      if (p.x < -10) p.x = logical.w + 10;
      if (p.x > logical.w + 10) p.x = -10;
      if (p.y < -10) p.y = logical.h + 10;
      if (p.y > logical.h + 10) p.y = -10;
    }
    if (state.gateOpenFx) { state.gateOpenFx.t-=dt; if (state.gateOpenFx.t<=0) state.gateOpenFx=null; }
    for (const b of state.beams) { b.t-=dt; b.prog=clamp(1-(b.t/(b.dur||0.18)),0,1); }
    state.beams=state.beams.filter((b)=>b.t>0);
    for (const r of state.rings) { r.t-=dt; if (r.grow) r.r+=r.grow*dt; }
    state.rings=state.rings.filter((r)=>r.t>0);
    for (const p of state.puffs) { p.t-=dt; p.x+=p.vx*dt; p.y+=p.vy*dt; p.vx*=(p.fric??0.90); p.vy=p.vy*(p.fric??0.90)+(p.g??90)*dt; }
    state.puffs=state.puffs.filter((p)=>p.t>0);
    for (const f of state.floaters) { f.t-=dt; f.y+=f.vy*dt; f.vy+=90*dt; }
    state.floaters=state.floaters.filter((f)=>f.t>0);
    for (const s of state.slashes) { s.t-=dt; }
    state.slashes=state.slashes.filter((s)=>s.t>0);
    state.msg.t=Math.max(0,state.msg.t-dt);
    if (state.banner) state.banner.t=Math.max(0,(state.banner.t||0)-dt);
    // prevOptions 비교 표시 타이머 틱
    for (const [, u] of state.units) {
      if ((u.prevOptionsTimer ?? 0) > 0) { u.prevOptionsTimer = Math.max(0, u.prevOptionsTimer - dt); if (u.prevOptionsTimer <= 0) u.prevOptions = null; }
    }
    if (state.screenShake) {
      const s=state.screenShake;
      if ((s.t||0)>0) {
        s.t=Math.max(0,(s.t||0)-dt);
        if (s.t<=0) { s.t=0; s.life=0; s.strength=0; s.maxOffset=12; }
      }
    }
    updateDpsMeterUI();
  }

  function update(dt) {
    if (state.gameOver) { updateEffects(dt); return; }
    if (state.uiPause||state.userPause) { updateEffects(dt); return; }
    updateDpsMeters(dt);
    if (state.roundPhase==="PREP") {
      state.prepTimer-=dt;
      if (state.prepTimer<=0) startStage(state.stage);
    }
    updateWave(dt); updateEnemies(dt); updateUnits(dt); processPendingCoreHits(); updateEffects(dt);
  }

  // ---------------- Render ----------------

  function setLogicalTransform() {
    const sx=canvas.width/logical.w, sy=canvas.height/logical.h;
    ctx.setTransform(sx,0,0,sy,0,0);
  }

  // ════════════════ 중세 테마 렌더러 ════════════════
  const SERIF = 'Georgia, "Noto Serif KR", "Nanum Myeongjo", "Times New Roman", serif';

  // ── 오프스크린 레이어/스프라이트 캐시 ──
  function renderScale() { return canvas.width / logical.w; }
  function makeLayer(w, h) {
    const c = document.createElement("canvas");
    c.width = Math.max(1, Math.ceil(w)); c.height = Math.max(1, Math.ceil(h));
    return c;
  }
  let _staticLayer = null, _sceneLayer = null, _sceneKey = "";
  const _spriteCache = new Map();
  function invalidateSceneLayer() { _sceneLayer = null; _sceneKey = ""; }
  function invalidateRenderCaches() { _staticLayer = null; _sceneLayer = null; _sceneKey = ""; _spriteCache.clear(); }
  // 정적 레이어(배경+보드)와 장면 레이어(정적+흙길)를 하나로 합쳐 프레임당 큰 drawImage는 1회만
  function ensureStaticLayer() {
    if (_staticLayer && _staticLayer.width === canvas.width && _staticLayer.height === canvas.height) return;
    const c = buildBgLayer();
    const g = c.getContext("2d");
    g.setTransform(1, 0, 0, 1, 0, 0);
    g.drawImage(buildBoardLayer(), 0, 0);
    _staticLayer = c; _sceneLayer = null; _sceneKey = "";
  }
  function currentPathRect() {
    const base = state.board.path;
    let px = base.x, py = base.y;
    if (state.pathShiftAnim) {
      const t = clamp(state.pathShiftAnim.t / state.pathShiftAnim.dur, 0, 1);
      const ease = t * t * (3 - 2 * t);
      px = lerp(state.pathShiftAnim.from.x, state.pathShiftAnim.to.x, ease);
      py = lerp(state.pathShiftAnim.from.y, state.pathShiftAnim.to.y, ease);
    }
    return { x: px, y: py, w: base.w, h: base.h };
  }
  function seededRand(seed) { let t = seed >>> 0; return () => { t += 0x6D2B79F5; let r = Math.imul(t ^ (t >>> 15), 1 | t); r ^= r + Math.imul(r ^ (r >>> 7), 61 | r); return ((r ^ (r >>> 14)) >>> 0) / 4294967296; }; }
  function getSprite(key, half, draw) {
    const s = renderScale();
    const k = `${key}|${s.toFixed(3)}`;
    let sp = _spriteCache.get(k);
    if (sp) return sp;
    if (_spriteCache.size > 500) _spriteCache.clear();
    const px = Math.ceil(half * 2 * s);
    const c = makeLayer(px, px); const g = c.getContext("2d");
    g.setTransform(s, 0, 0, s, px / 2, px / 2);
    draw(g, s);
    sp = { c, half };
    _spriteCache.set(k, sp);
    return sp;
  }
  function blitSprite(sp, x, y, sx = 1, sy = 1) {
    ctx.drawImage(sp.c, x - sp.half * sx, y - sp.half * sy, sp.half * 2 * sx, sp.half * 2 * sy);
  }
  function hexToRgbStr(hex) {
    const h = String(hex || "").replace("#", "");
    const n = parseInt(h.length === 3 ? h.split("").map(c => c + c).join("") : h.slice(0, 6), 16);
    if (!Number.isFinite(n)) return "200,160,90";
    return `${(n >> 16) & 255},${(n >> 8) & 255},${n & 255}`;
  }
  function hexAdj(hex, amt) {
    const n = parseInt(String(hex).replace("#",""), 16);
    const r = clamp(((n>>16)&0xff)+amt, 0, 255);
    const g = clamp(((n>>8)&0xff)+amt, 0, 255);
    const b = clamp((n&0xff)+amt, 0, 255);
    return `rgb(${r},${g},${b})`;
  }
  function ell(g, x, y, rx, ry) { g.beginPath(); g.ellipse(x, y, Math.max(0.1, rx), Math.max(0.1, ry), 0, 0, Math.PI * 2); }

  // ── 배경: 초원 + 숲 ──
  function drawRoundTree(g, x, y, s, rnd) {
    ell(g, x + s * 0.45, y + s * 0.12, s * 1.05, s * 0.4); g.fillStyle = "rgba(0,0,0,0.30)"; g.fill();
    g.fillStyle = "#5a3a1e"; g.fillRect(x - s * 0.1, y - s * 0.45, s * 0.2, s * 0.5);
    const blobs = [[0, -0.62, 0.6], [-0.42, -0.95, 0.5], [0.42, -0.98, 0.5], [0, -1.22, 0.52]];
    const tone = ["#2f5a24", "#3a6b2b", "#2a5220"][(rnd() * 3) | 0];
    for (const [bx, by, br] of blobs) {
      const cx = x + bx * s, cy = y + by * s, r = br * s;
      const gr = g.createRadialGradient(cx - r * 0.4, cy - r * 0.45, r * 0.1, cx, cy, r);
      gr.addColorStop(0, "#6fa848"); gr.addColorStop(0.55, tone); gr.addColorStop(1, "#1b3514");
      g.fillStyle = gr; g.beginPath(); g.arc(cx, cy, r, 0, Math.PI * 2); g.fill();
    }
  }
  function drawPineTree(g, x, y, s) {
    ell(g, x + s * 0.4, y + s * 0.1, s * 0.8, s * 0.3); g.fillStyle = "rgba(0,0,0,0.30)"; g.fill();
    g.fillStyle = "#4e3219"; g.fillRect(x - s * 0.08, y - s * 0.35, s * 0.16, s * 0.4);
    for (let i = 0; i < 3; i++) {
      const by = y - s * (0.25 + i * 0.42), w = s * (0.78 - i * 0.18), h = s * 0.75;
      g.beginPath(); g.moveTo(x - w, by); g.lineTo(x, by - h); g.lineTo(x + w, by); g.closePath();
      const gr = g.createLinearGradient(x - w, 0, x + w, 0);
      gr.addColorStop(0, "#4f8a3a"); gr.addColorStop(0.5, "#2c5a26"); gr.addColorStop(1, "#173a17");
      g.fillStyle = gr; g.fill();
      g.strokeStyle = "rgba(10,30,10,0.5)"; g.lineWidth = 0.8; g.stroke();
    }
  }
  function buildBgLayer() {
    const s = renderScale();
    const c = makeLayer(canvas.width, canvas.height); const g = c.getContext("2d");
    g.setTransform(s, 0, 0, s, 0, 0);
    const W = logical.w, H = logical.h, rnd = seededRand(7);
    const base = g.createLinearGradient(0, 0, 0, H);
    base.addColorStop(0, "#5f8f3c"); base.addColorStop(1, "#46732d");
    g.fillStyle = base; g.fillRect(0, 0, W, H);
    // 명암 패치
    for (let i = 0; i < 28; i++) {
      const x = rnd() * W, y = rnd() * H, r = 40 + rnd() * 110;
      const light = rnd() < 0.5;
      const rg = g.createRadialGradient(x, y, 0, x, y, r);
      rg.addColorStop(0, light ? "rgba(150,190,90,0.22)" : "rgba(30,65,22,0.25)"); rg.addColorStop(1, "rgba(0,0,0,0)");
      g.fillStyle = rg; g.fillRect(x - r, y - r, r * 2, r * 2);
    }
    // 풀잎
    const blades = ["#86b956", "#5d8f3b", "#4a7a2f", "#98c866", "#3f6b28"];
    g.lineWidth = 1; g.lineCap = "round";
    for (let i = 0; i < 1500; i++) {
      const x = rnd() * W, y = rnd() * H;
      g.strokeStyle = blades[(rnd() * blades.length) | 0];
      g.beginPath();
      for (let b = -1; b <= 1; b++) { g.moveTo(x + b * 1.4, y); g.lineTo(x + b * 2.4 + (rnd() - 0.5) * 1.5, y - (2.5 + rnd() * 4)); }
      g.stroke();
    }
    // 꽃
    const petals = ["#fff8e7", "#ffe066", "#ffa8c5", "#d0bfff"];
    for (let i = 0; i < 80; i++) {
      const x = rnd() * W, y = rnd() * H, col = petals[(rnd() * petals.length) | 0];
      g.fillStyle = col;
      for (let k = 0; k < 4; k++) { const a = k * Math.PI / 2; g.beginPath(); g.arc(x + Math.cos(a) * 1.3, y + Math.sin(a) * 1.3, 1.1, 0, Math.PI * 2); g.fill(); }
      g.fillStyle = "#e8a317"; g.beginPath(); g.arc(x, y, 0.8, 0, Math.PI * 2); g.fill();
    }
    // 돌멩이
    for (let i = 0; i < 30; i++) {
      const x = rnd() * W, y = rnd() * H, r = 1.5 + rnd() * 3.5;
      ell(g, x + 0.8, y + 0.8, r, r * 0.7); g.fillStyle = "rgba(0,0,0,0.25)"; g.fill();
      ell(g, x, y, r, r * 0.7); g.fillStyle = "#8d877a"; g.fill();
      ell(g, x - r * 0.25, y - r * 0.2, r * 0.45, r * 0.3); g.fillStyle = "#b9b3a5"; g.fill();
    }
    // 숲 (보드 좌우 여백)
    const bx0 = state.board.gridX - 40, bx1 = state.board.gridX + state.board.gridW + 40;
    const trees = [];
    for (let i = 0; i < 46; i++) {
      const left = i % 2 === 0;
      const x = left ? -25 + rnd() * (bx0 + 10) : bx1 - 10 + rnd() * (W - bx1 + 35);
      const y = -10 + rnd() * (H + 30);
      trees.push({ x, y, s: 14 + rnd() * 14, pine: rnd() < 0.45 });
    }
    trees.sort((a, b) => a.y - b.y);
    for (const t of trees) t.pine ? drawPineTree(g, t.x, t.y, t.s) : drawRoundTree(g, t.x, t.y, t.s, rnd);
    // 햇살 + 비넷
    const sun = g.createRadialGradient(W * 0.2, -H * 0.1, 0, W * 0.2, -H * 0.1, W * 0.8);
    sun.addColorStop(0, "rgba(255,235,170,0.16)"); sun.addColorStop(1, "rgba(255,235,170,0)");
    g.fillStyle = sun; g.fillRect(0, 0, W, H);
    const vg = g.createRadialGradient(W / 2, H / 2, W * 0.3, W / 2, H / 2, W * 0.72);
    vg.addColorStop(0, "rgba(0,0,0,0)"); vg.addColorStop(1, "rgba(10,15,5,0.45)");
    g.fillStyle = vg; g.fillRect(0, 0, W, H);
    return c;
  }

  // ── 보드: 성벽으로 둘러싸인 안뜰 + 돌 포석 건설 부지 ──
  function drawCornerTower(g, x, y, r) {
    ell(g, x + 4, y + 6, r * 1.1, r * 0.8); g.fillStyle = "rgba(0,0,0,0.35)"; g.fill();
    // 몸통 (원통 하단)
    g.fillStyle = "#6e6759"; g.beginPath(); g.arc(x, y + 5, r, 0, Math.PI); g.lineTo(x - r, y); g.arc(x, y, r, Math.PI, 0, true); g.closePath(); g.fill();
    g.beginPath(); g.arc(x, y, r, 0, Math.PI * 2); g.fillStyle = "#b0a894"; g.fill();
    g.strokeStyle = "rgba(40,35,28,0.7)"; g.lineWidth = 1.2; g.stroke();
    // 원뿔 지붕
    const rg = g.createRadialGradient(x - r * 0.35, y - r * 0.45, 1, x, y, r * 0.95);
    rg.addColorStop(0, "#d9584a"); rg.addColorStop(0.55, "#9b2f24"); rg.addColorStop(1, "#5a1912");
    g.fillStyle = rg; g.beginPath(); g.arc(x, y - 2, r * 0.88, 0, Math.PI * 2); g.fill();
    g.strokeStyle = "rgba(50,10,6,0.55)"; g.lineWidth = 0.8;
    for (let i = 0; i < 10; i++) { const a = i * Math.PI / 5; g.beginPath(); g.moveTo(x, y - 2); g.lineTo(x + Math.cos(a) * r * 0.88, y - 2 + Math.sin(a) * r * 0.88); g.stroke(); }
    for (const k of [0.35, 0.65]) { g.beginPath(); g.arc(x, y - 2, r * 0.88 * k, 0, Math.PI * 2); g.stroke(); }
    g.fillStyle = "#e6be5a"; g.beginPath(); g.arc(x, y - 2, 2.4, 0, Math.PI * 2); g.fill();
  }
  function drawFlagstones(g, x, y, w, h, rnd) {
    const pal = ["#b4ad9c", "#a8a190", "#9d9686", "#bdb6a5", "#aaa392", "#a39b88"];
    const cols = [0, w / 3 + (rnd() - 0.5) * 8, (2 * w) / 3 + (rnd() - 0.5) * 8, w];
    for (let ci = 0; ci < 3; ci++) {
      const rows = [0, h / 3 + (rnd() - 0.5) * 8, (2 * h) / 3 + (rnd() - 0.5) * 8, h];
      for (let ri = 0; ri < 3; ri++) {
        const sx = x + cols[ci] + 1.4, sy = y + rows[ri] + 1.4, sw = cols[ci + 1] - cols[ci] - 2.8, sh = rows[ri + 1] - rows[ri] - 2.8;
        g.fillStyle = pal[(rnd() * pal.length) | 0];
        roundRect(g, sx, sy, sw, sh, 3); g.fill();
        g.strokeStyle = "rgba(255,255,255,0.22)"; g.lineWidth = 1;
        g.beginPath(); g.moveTo(sx + 2, sy + 0.6); g.lineTo(sx + sw - 2, sy + 0.6); g.moveTo(sx + 0.6, sy + 2); g.lineTo(sx + 0.6, sy + sh - 2); g.stroke();
        g.strokeStyle = "rgba(0,0,0,0.18)";
        g.beginPath(); g.moveTo(sx + 2, sy + sh - 0.6); g.lineTo(sx + sw - 2, sy + sh - 0.6); g.stroke();
        if (rnd() < 0.25) { // 금
          g.strokeStyle = "rgba(60,55,45,0.45)"; g.lineWidth = 0.7;
          const cx = sx + sw * rnd(), cy = sy + sh * rnd();
          g.beginPath(); g.moveTo(cx, cy); g.lineTo(cx + (rnd() - 0.5) * 10, cy + (rnd() - 0.5) * 10); g.lineTo(cx + (rnd() - 0.5) * 14, cy + (rnd() - 0.5) * 14); g.stroke();
        }
      }
    }
  }
  function buildBoardLayer() {
    const s = renderScale();
    const c = makeLayer(canvas.width, canvas.height); const g = c.getContext("2d");
    g.setTransform(s, 0, 0, s, 0, 0);
    const b = state.board, rnd = seededRand(99);
    const fx = b.gridX - 16, fy = b.gridY - 16, fw = b.gridW + 32, fh = b.gridW + 32, T = 12;

    // 그림자
    g.fillStyle = "rgba(0,0,0,0.35)"; g.fillRect(fx - T + 6, fy - T + 8, fw + T * 2, fh + T * 2);
    // 안뜰 바닥 (다져진 흙 + 풀)
    const cg = g.createLinearGradient(0, fy, 0, fy + fh);
    cg.addColorStop(0, "#6e8a45"); cg.addColorStop(1, "#5d7a3a");
    g.fillStyle = cg; g.fillRect(fx, fy, fw, fh);
    for (let i = 0; i < 90; i++) {
      const x = fx + rnd() * fw, y = fy + rnd() * fh, r = 4 + rnd() * 14;
      ell(g, x, y, r, r * 0.6); g.fillStyle = `rgba(${rnd() < 0.5 ? "120,95,60" : "80,110,50"},0.18)`; g.fill();
    }
    g.lineWidth = 1;
    for (let i = 0; i < 400; i++) {
      const x = fx + rnd() * fw, y = fy + rnd() * fh;
      g.strokeStyle = rnd() < 0.5 ? "#86ad55" : "#4f7432";
      g.beginPath(); g.moveTo(x, y); g.lineTo(x + (rnd() - 0.5) * 2, y - 2 - rnd() * 3); g.stroke();
    }
    // 북쪽 성벽 안쪽 면 + 그림자
    g.fillStyle = "#6b6456"; g.fillRect(fx, fy, fw, 6);
    const ns = g.createLinearGradient(0, fy + 6, 0, fy + 22);
    ns.addColorStop(0, "rgba(0,0,0,0.30)"); ns.addColorStop(1, "rgba(0,0,0,0)");
    g.fillStyle = ns; g.fillRect(fx, fy + 6, fw, 16);
    // 남쪽 바깥 면
    g.fillStyle = "#5c5649"; g.fillRect(fx - T, fy + fh + T, fw + T * 2, 7);
    g.strokeStyle = "rgba(30,25,20,0.5)";
    for (let x = fx - T + 9; x < fx + fw + T; x += 18) { g.beginPath(); g.moveTo(x, fy + fh + T); g.lineTo(x, fy + fh + T + 7); g.stroke(); }
    // 성벽 윗면
    g.beginPath(); g.rect(fx - T, fy - T, fw + T * 2, fh + T * 2); g.rect(fx, fy, fw, fh);
    const wg = g.createLinearGradient(fx - T, fy - T, fx + fw, fy + fh);
    wg.addColorStop(0, "#c2baa6"); wg.addColorStop(1, "#a39b87");
    g.fillStyle = wg; g.fill("evenodd");
    // 블록 줄눈
    g.strokeStyle = "rgba(55,50,42,0.55)"; g.lineWidth = 1;
    g.strokeRect(fx - T + 0.5, fy - T + 0.5, fw + T * 2 - 1, fh + T * 2 - 1); g.strokeRect(fx - 0.5, fy - 0.5, fw + 1, fh + 1);
    g.beginPath();
    g.moveTo(fx - T, fy - T / 2); g.lineTo(fx + fw + T, fy - T / 2);
    g.moveTo(fx - T, fy + fh + T / 2); g.lineTo(fx + fw + T, fy + fh + T / 2);
    g.moveTo(fx - T / 2, fy - T); g.lineTo(fx - T / 2, fy + fh + T);
    g.moveTo(fx + fw + T / 2, fy - T); g.lineTo(fx + fw + T / 2, fy + fh + T);
    for (let x = fx; x < fx + fw; x += 18) { const o = (Math.round(x / 18) % 2) * 9; g.moveTo(x + o, fy - T); g.lineTo(x + o, fy - T / 2); g.moveTo(x + 9 - o, fy - T / 2); g.lineTo(x + 9 - o, fy); g.moveTo(x + o, fy + fh); g.lineTo(x + o, fy + fh + T / 2); g.moveTo(x + 9 - o, fy + fh + T / 2); g.lineTo(x + 9 - o, fy + fh + T); }
    for (let y = fy; y < fy + fh; y += 18) { const o = (Math.round(y / 18) % 2) * 9; g.moveTo(fx - T, y + o); g.lineTo(fx - T / 2, y + o); g.moveTo(fx - T / 2, y + 9 - o); g.lineTo(fx, y + 9 - o); g.moveTo(fx + fw, y + o); g.lineTo(fx + fw + T / 2, y + o); g.moveTo(fx + fw + T / 2, y + 9 - o); g.lineTo(fx + fw + T, y + 9 - o); }
    g.stroke();
    // 흉벽 (바깥 가장자리)
    const merlon = (x, y) => {
      g.fillStyle = "#4f4a3f"; g.fillRect(x - 3.5, y - 1, 7, 7);
      g.fillStyle = "#d3cbb7"; g.fillRect(x - 3.5, y - 4, 7, 4);
      g.strokeStyle = "rgba(40,35,28,0.6)"; g.lineWidth = 0.8; g.strokeRect(x - 3.5, y - 4, 7, 9);
    };
    for (let x = fx - T + 8; x < fx + fw + T - 4; x += 15) { merlon(x, fy - T + 2); merlon(x, fy + fh + T - 6); }
    for (let y = fy - T + 22; y < fy + fh + T - 14; y += 15) { merlon(fx - T + 3, y); merlon(fx + fw + T - 3, y); }
    // 모서리 탑
    for (const [x, y] of [[fx - T / 2, fy - T / 2], [fx + fw + T / 2, fy - T / 2], [fx - T / 2, fy + fh + T / 2], [fx + fw + T / 2, fy + fh + T / 2]]) drawCornerTower(g, x, y, 16);

    // 건설 부지 타일
    for (const cell of b.cells) {
      const isCore = cell.r === 2 && cell.c === 2;
      const { x, y, w, h } = cell;
      if (isCore) {
        const cx = x + w / 2, cy = y + h / 2;
        g.fillStyle = "rgba(0,0,0,0.25)"; g.beginPath(); g.arc(cx + 1, cy + 3, w * 0.49, 0, Math.PI * 2); g.fill();
        g.fillStyle = "#8f8776"; g.beginPath(); g.arc(cx, cy, w * 0.49, 0, Math.PI * 2); g.fill();
        g.strokeStyle = "rgba(55,50,42,0.6)"; g.lineWidth = 1;
        for (const k of [0.49, 0.36, 0.22]) { g.beginPath(); g.arc(cx, cy, w * k, 0, Math.PI * 2); g.stroke(); }
        for (let i = 0; i < 16; i++) { const a = i * Math.PI / 8 + (i % 2) * 0.2; g.beginPath(); g.moveTo(cx + Math.cos(a) * w * 0.22, cy + Math.sin(a) * w * 0.22); g.lineTo(cx + Math.cos(a) * w * 0.49, cy + Math.sin(a) * w * 0.49); g.stroke(); }
        continue;
      }
      g.fillStyle = "rgba(0,0,0,0.35)"; roundRect(g, x + 2, y + 6, w, h, 8); g.fill();
      g.fillStyle = "#6a6356"; roundRect(g, x, y + 4, w, h, 8); g.fill();
      g.fillStyle = "#6f685b"; roundRect(g, x, y, w, h, 8); g.fill();
      g.save(); roundRect(g, x, y, w, h, 8); g.clip();
      drawFlagstones(g, x, y, w, h, rnd);
      // 이끼
      for (let i = 0; i < 5; i++) {
        const edge = rnd() < 0.5;
        const mx = edge ? x + rnd() * w : (rnd() < 0.5 ? x + 3 : x + w - 3), my = edge ? (rnd() < 0.5 ? y + 3 : y + h - 3) : y + rnd() * h;
        ell(g, mx, my, 3 + rnd() * 5, 2 + rnd() * 3); g.fillStyle = "rgba(90,130,50,0.55)"; g.fill();
      }
      g.restore();
      g.strokeStyle = "rgba(40,35,28,0.65)"; g.lineWidth = 1.2; roundRect(g, x + 0.6, y + 0.6, w - 1.2, h - 1.2, 8); g.stroke();
    }
    return c;
  }

  function drawBackground() {
    ensureStaticLayer();
    const openKey = GATES.filter((g) => state.stage >= g.openStage).map((g) => g.id).join("");
    if (!_sceneLayer || _sceneKey !== openKey) {
      const c = makeLayer(canvas.width, canvas.height); const g = c.getContext("2d");
      g.drawImage(_staticLayer, 0, 0);
      g.drawImage(buildRoadLayer(), 0, 0);
      _sceneLayer = c; _sceneKey = openKey;
    }
    ctx.drawImage(_sceneLayer, 0, 0, logical.w, logical.h);
    // 떠다니는 꽃가루/반딧불 (은은하게)
    const now = perfNow() / 1000;
    ctx.save();
    for (const p of state.bgParticles) {
      const pulse = 0.5 + 0.5 * Math.sin(p.pulse + now * p.pulseSpeed);
      ctx.globalAlpha = p.a * 0.9 * (0.4 + 0.6 * pulse);
      ctx.fillStyle = "#fff6c8";
      ctx.beginPath(); ctx.arc(p.x, p.y, p.r * 0.8, 0, Math.PI * 2); ctx.fill();
    }
    ctx.restore();
  }

  function drawGrid() {
    const b = state.board;
    const now = perfNow() / 1000;

    // HOT ZONE: 축복받은 땅 (빛나는 룬 문양)
    for (const cell of b.cells) {
      const hk = hotKindForKey(cellKey(cell.r, cell.c));
      if (!hk) continue;
      const pulse = 0.55 + 0.45 * Math.sin(now * 4.5 + (cell.r * 7 + cell.c));
      const isAspd = hk === "ASPD";
      const rgb = isAspd ? "110,190,255" : "255,200,70";
      const { x, y, w, h } = cell, cx = x + w / 2, cy = y + h / 2;
      ctx.save();
      const fg = ctx.createRadialGradient(cx, cy, w * 0.15, cx, cy, w * 0.72);
      fg.addColorStop(0, `rgba(${rgb},0.04)`); fg.addColorStop(1, `rgba(${rgb},${0.30 + 0.15 * pulse})`);
      ctx.fillStyle = fg; roundRect(ctx, x, y, w, h, 8); ctx.fill();
      ctx.globalCompositeOperation = "lighter";
      ctx.lineWidth = 2; ctx.strokeStyle = `rgba(${rgb},${0.45 + 0.3 * pulse})`;
      roundRect(ctx, x + 1.5, y + 1.5, w - 3, h - 3, 7); ctx.stroke();
      // 룬 원
      ctx.translate(cx, cy);
      ctx.strokeStyle = `rgba(${rgb},${0.35 + 0.25 * pulse})`; ctx.lineWidth = 1.4;
      ctx.beginPath(); ctx.arc(0, 0, w * 0.40, 0, Math.PI * 2); ctx.stroke();
      ctx.rotate(now * (isAspd ? 0.6 : -0.4));
      ctx.setLineDash([3, 7]);
      ctx.beginPath(); ctx.arc(0, 0, w * 0.34, 0, Math.PI * 2); ctx.stroke();
      ctx.setLineDash([]);
      for (let i = 0; i < 6; i++) {
        const a = i * Math.PI / 3, rx = Math.cos(a) * w * 0.40, ry = Math.sin(a) * w * 0.40;
        ctx.save(); ctx.translate(rx, ry); ctx.rotate(a);
        ctx.beginPath(); ctx.moveTo(-3, -3); ctx.lineTo(0, 3); ctx.lineTo(3, -3); ctx.stroke();
        ctx.restore();
      }
      ctx.restore();
    }

    if (state.drag && state.drag.active && state.drag.hoverCell) {
      const hc = state.drag.hoverCell; const ok = !!state.drag.hoverValid;
      ctx.save(); ctx.lineWidth = 3;
      ctx.strokeStyle = ok ? "rgba(255,230,140,0.85)" : "rgba(220,60,40,0.75)";
      ctx.fillStyle = ok ? "rgba(255,230,140,0.18)" : "rgba(220,60,40,0.15)";
      roundRect(ctx, hc.x + 2, hc.y + 2, hc.w - 4, hc.h - 4, 8); ctx.fill(); ctx.stroke(); ctx.restore();
    }
  }

  // ── 흙길 (경로) ──
  function buildRoadLayer() {
    const s = renderScale();
    const b = state.board;
    const c = makeLayer(canvas.width, canvas.height); const g = c.getContext("2d");
    g.setTransform(s, 0, 0, s, 0, 0);
    const rnd = seededRand(4242);
    const R = b.ring;
    const ringPts = [{ x: R.x, y: R.y }, { x: R.x + R.w, y: R.y }, { x: R.x + R.w, y: R.y + R.h }, { x: R.x, y: R.y + R.h }, { x: R.x, y: R.y }];
    const polys = [];   // [{pts, open}]
    for (const gt of GATES) polys.push({ pts: b.routes[gt.id].pts, open: state.stage >= gt.openStage, id: gt.id });
    const tracePoly = (pts) => { g.beginPath(); g.moveTo(pts[0].x, pts[0].y); for (let i = 1; i < pts.length; i++) g.lineTo(pts[i].x, pts[i].y); };
    const roads = (filter) => polys.filter(filter);
    g.lineJoin = "round"; g.lineCap = "round";

    // 닫힌 길: 잡초가 무성한 옛길
    for (const pl of roads((p) => !p.open)) {
      tracePoly(pl.pts); g.lineWidth = 22; g.strokeStyle = "rgba(110,90,55,0.35)"; g.stroke();
      tracePoly(pl.pts); g.lineWidth = 10; g.strokeStyle = "rgba(150,120,80,0.25)"; g.stroke();
    }
    // 열린 길 + 포위로
    const live = roads((p) => p.open).map((p) => p.pts).concat([ringPts]);
    for (const pts of live) { tracePoly(pts); g.lineWidth = 33; g.strokeStyle = "rgba(55,38,20,0.45)"; g.save(); g.translate(0, 1.5); g.stroke(); g.restore(); }
    for (const pts of live) { tracePoly(pts); g.lineWidth = 28; g.strokeStyle = "#9a7347"; g.stroke(); }
    for (const pts of live) { tracePoly(pts); g.lineWidth = 15; g.strokeStyle = "rgba(200,160,105,0.45)"; g.stroke(); }
    // 포위로: 포석 테두리
    g.lineWidth = 1.4; g.strokeStyle = "rgba(80,60,40,0.55)"; g.setLineDash([5, 4]);
    roundRect(g, R.x - 9, R.y - 9, R.w + 18, R.h + 18, 12); g.stroke();
    g.setLineDash([]);

    // 자갈 / 길가 풀 (선분 따라)
    const segs = [];
    for (const pts of live) for (let i = 1; i < pts.length; i++) segs.push([pts[i - 1], pts[i]]);
    const totalL = segs.reduce((t, [a2, b2]) => t + Math.hypot(b2.x - a2.x, b2.y - a2.y), 0);
    const sampleOn = () => {
      let d = rnd() * totalL;
      for (const [a2, b2] of segs) {
        const L = Math.hypot(b2.x - a2.x, b2.y - a2.y);
        if (d <= L) { const t = d / L; return { x: a2.x + (b2.x - a2.x) * t, y: a2.y + (b2.y - a2.y) * t, horiz: Math.abs(b2.y - a2.y) < 1 }; }
        d -= L;
      }
      return { x: segs[0][0].x, y: segs[0][0].y, horiz: true };
    };
    for (let i = 0; i < 220; i++) {
      const pt = sampleOn();
      const x = pt.x + (rnd() - 0.5) * 22, y = pt.y + (rnd() - 0.5) * 22, r = 0.8 + rnd() * 1.8;
      ell(g, x, y, r, r * 0.75); g.fillStyle = rnd() < 0.5 ? "#7a6a55" : "#c2b49a"; g.fill();
    }
    g.lineWidth = 1;
    for (let i = 0; i < 320; i++) {
      const pt = sampleOn(), side = rnd() < 0.5 ? -1 : 1;
      const x = pt.x + (pt.horiz ? (rnd() - 0.5) * 6 : side * (12 + rnd() * 3));
      const y = pt.y + (pt.horiz ? side * (12 + rnd() * 3) : (rnd() - 0.5) * 6);
      g.strokeStyle = rnd() < 0.5 ? "#7aa84a" : "#4f7a30";
      g.beginPath(); g.moveTo(x, y); g.lineTo(x + (rnd() - 0.5) * 2, y - 2.5 - rnd() * 3); g.stroke();
    }
    // 진행 방향 화살표
    g.strokeStyle = "rgba(90,60,30,0.38)"; g.lineWidth = 2;
    const chevrons = (pts, step) => {
      for (let i = 1; i < pts.length; i++) {
        const a2 = pts[i - 1], b2 = pts[i], L = Math.hypot(b2.x - a2.x, b2.y - a2.y), ang = Math.atan2(b2.y - a2.y, b2.x - a2.x);
        for (let d = step * 0.5; d < L - 8; d += step) {
          g.save(); g.translate(a2.x + Math.cos(ang) * d, a2.y + Math.sin(ang) * d); g.rotate(ang);
          g.beginPath(); g.moveTo(-4, -4); g.lineTo(1, 0); g.lineTo(-4, 4); g.stroke(); g.restore();
        }
      }
    };
    for (const pl of roads((p) => p.open)) chevrons(pl.pts, 72);
    chevrons(ringPts, 54);
    return c;
  }

  function drawSpawnGateBody(g) {
    ell(g, 2, 9, 24, 7); g.fillStyle = "rgba(0,0,0,0.35)"; g.fill();
    // 어두운 입구
    g.beginPath(); g.moveTo(-11, 8); g.lineTo(-11, -6); g.arc(0, -6, 11, Math.PI, 0); g.lineTo(11, 8); g.closePath();
    const ig = g.createLinearGradient(0, -17, 0, 8);
    ig.addColorStop(0, "#050304"); ig.addColorStop(1, "#1d1210");
    g.fillStyle = ig; g.fill();
    // 기둥
    for (const sx of [-1, 1]) {
      const x0 = sx < 0 ? -19 : 11;
      const pg = g.createLinearGradient(x0, 0, x0 + 8, 0);
      pg.addColorStop(0, "#c2baa6"); pg.addColorStop(1, "#7a7363");
      g.fillStyle = pg; g.fillRect(x0, -10, 8, 19);
      g.strokeStyle = "rgba(40,35,28,0.7)"; g.lineWidth = 0.9; g.strokeRect(x0, -10, 8, 19);
      g.beginPath(); for (const yy of [-4, 2]) { g.moveTo(x0, yy); g.lineTo(x0 + 8, yy); } g.stroke();
    }
    // 아치
    g.lineWidth = 8; g.strokeStyle = "#aaa28f";
    g.beginPath(); g.arc(0, -6, 15, Math.PI, 0); g.stroke();
    g.lineWidth = 1; g.strokeStyle = "rgba(40,35,28,0.7)";
    g.beginPath(); g.arc(0, -6, 19, Math.PI, 0); g.stroke();
    g.beginPath(); g.arc(0, -6, 11, Math.PI, 0); g.stroke();
    for (let i = 1; i < 6; i++) { const a = Math.PI + i * Math.PI / 6; g.beginPath(); g.moveTo(Math.cos(a) * 11, -6 + Math.sin(a) * 11); g.lineTo(Math.cos(a) * 19, -6 + Math.sin(a) * 19); g.stroke(); }
    // 쐐기돌 + 해골
    g.fillStyle = "#cfc6b0"; g.beginPath(); g.moveTo(-3.5, -25); g.lineTo(3.5, -25); g.lineTo(2.5, -17); g.lineTo(-2.5, -17); g.closePath(); g.fill(); g.stroke();
    g.fillStyle = "#efe6cf"; g.beginPath(); g.arc(0, -22, 2.4, 0, Math.PI * 2); g.fill();
    g.fillStyle = "#2a1a10"; g.fillRect(-1.3, -22.6, 0.9, 0.9); g.fillRect(0.4, -22.6, 0.9, 0.9);
    // 횃대
    for (const sx of [-15, 15]) { g.fillStyle = "#4a2e16"; g.fillRect(sx - 1, -17, 2, 6); }
  }

  function drawFlame(x, y, sz, now, seed) {
    const f = 0.8 + 0.2 * Math.sin(now * 17 + seed) + 0.1 * Math.sin(now * 31 + seed * 2);
    ctx.save();
    ctx.globalCompositeOperation = "lighter";
    const gl = ctx.createRadialGradient(x, y, 0, x, y, sz * 3.5);
    gl.addColorStop(0, "rgba(255,170,60,0.45)"); gl.addColorStop(1, "rgba(255,120,30,0)");
    ctx.fillStyle = gl; ctx.beginPath(); ctx.arc(x, y, sz * 3.5, 0, Math.PI * 2); ctx.fill();
    ctx.fillStyle = "rgba(255,120,30,0.9)";
    ctx.beginPath(); ctx.moveTo(x - sz, y); ctx.quadraticCurveTo(x - sz * 0.6, y - sz * 1.6 * f, x, y - sz * 2.4 * f); ctx.quadraticCurveTo(x + sz * 0.6, y - sz * 1.6 * f, x + sz, y); ctx.closePath(); ctx.fill();
    ctx.fillStyle = "rgba(255,235,150,0.95)";
    ctx.beginPath(); ctx.moveTo(x - sz * 0.5, y); ctx.quadraticCurveTo(x, y - sz * 1.5 * f, x + sz * 0.5, y); ctx.closePath(); ctx.fill();
    ctx.restore();
  }

  function drawPath() {
    const b = state.board;
    const now = perfNow() / 1000;
    const run = state.roundPhase === "RUN";
    const plan = run ? state.currentPlan : state.nextPlan;
    const summary = (!run && plan) ? summarizePlan(plan) : null;
    for (const gt of GATES) {
      const gp = b.gatePos[gt.id];
      const open = state.stage >= gt.openStage;
      const active = plan ? plan.gates.includes(gt.id) : open;
      ctx.save(); ctx.translate(gp.x, gp.y - 4);
      blitSprite(getSprite("gate", 30, (g) => drawSpawnGateBody(g)), 0, 0);
      if (open) {
        const fx = state.gateOpenFx && state.gateOpenFx.id === gt.id ? state.gateOpenFx.t : 0;
        const boss = plan && plan.boss;
        const rgb = boss ? "170,60,200" : "200,60,60";
        ctx.globalCompositeOperation = "lighter";
        const ig = ctx.createRadialGradient(0, -2, 0, 0, -2, 12 + fx * 4);
        ig.addColorStop(0, `rgba(${rgb},${(run && active ? 0.55 + 0.2 * Math.sin(now * 5) : 0.28) + fx * 0.15})`); ig.addColorStop(1, `rgba(${rgb},0)`);
        ctx.fillStyle = ig; ctx.beginPath(); ctx.arc(0, -2, 12 + fx * 4, 0, Math.PI * 2); ctx.fill();
      } else {
        // 닫힌 성문: 내려진 창살
        ctx.fillStyle = "rgba(20,14,8,0.85)"; ctx.fillRect(-8, -10, 16, 15);
        ctx.strokeStyle = "#6b6f75"; ctx.lineWidth = 1.4;
        for (let i = -6; i <= 6; i += 4) { ctx.beginPath(); ctx.moveTo(i, -10); ctx.lineTo(i, 5); ctx.stroke(); }
        ctx.beginPath(); ctx.moveTo(-8, -3); ctx.lineTo(8, -3); ctx.stroke();
      }
      ctx.restore();
      if (open) { drawFlame(gp.x - 15, gp.y - 21, 2.6, now, 1.3 + gt.openStage); drawFlame(gp.x + 15, gp.y - 21, 2.6, now, 4.1 + gt.openStage); }
      else drawGateLock(gp, gt);
      if (summary && summary[gt.id]) drawGatePreview(gt, gp, summary[gt.id]);
    }
  }

  function drawGateLock(gp, gt) {
    ctx.save();
    ctx.font = `700 9px ${SERIF}`; ctx.textAlign = "center"; ctx.textBaseline = "middle";
    const t = `${gt.openStage}R`; const w = ctx.measureText(t).width + 8;
    const x = gp.x, y = gp.y + 13;
    ctx.fillStyle = "rgba(28,18,9,0.85)"; roundRect(ctx, x - w / 2, y - 6, w, 12, 3); ctx.fill();
    ctx.strokeStyle = "rgba(230,190,90,0.5)"; ctx.lineWidth = 0.8; roundRect(ctx, x - w / 2, y - 6, w, 12, 3); ctx.stroke();
    ctx.fillStyle = "rgba(243,230,196,0.75)"; ctx.fillText(t, x, y + 0.5);
    ctx.restore();
  }

  // PREP: 성문 옆 예고 팻말 (어떤 부대가 올지)
  function drawGatePreview(gt, gp, items) {
    const b = state.board;
    ctx.save();
    ctx.font = `700 11px ${SERIF}`;
    const parts = items.map(([ic, n]) => `${ic}${n}`);
    const txt = parts.join(" ");
    const w = Math.max(44, ctx.measureText(txt).width + 14), h = 32;
    let x, y;
    if (gt.id === "N") { x = gp.x + 24; y = gp.y - 16; }          // 성벽 위, 문 오른쪽
    else if (gt.id === "S") { x = gp.x - w - 24; y = gp.y - 16; } // 성벽 위, 문 왼쪽
    else if (gt.id === "E") { x = gp.x + 18; y = gp.y - h / 2; }  // 바깥 숲
    else { x = gp.x - w - 18; y = gp.y - h / 2; }
    x = clamp(x, 4, logical.w - w - 4); y = clamp(y, 4, logical.h - h - 4);
    const pulse = 0.5 + 0.5 * Math.sin(perfNow() / 250);
    drawWoodPanel(x, y, w, h);
    ctx.fillStyle = `rgba(255,120,90,${0.65 + 0.3 * pulse})`; ctx.font = `800 9px ${SERIF}`; ctx.textAlign = "left"; ctx.textBaseline = "top";
    ctx.fillText(`${gt.name} ▶`, x + 7, y + 4);
    ctx.font = `700 11px ${SERIF}`; ctx.fillStyle = "#f6e7c1";
    ctx.fillText(txt, x + 7, y + 16);
    ctx.restore();
  }

  // ── 코어: 성 (킵) ──
  function drawKeepBody(g, cell) {
    const k = cell / 96;
    g.scale(k, k);
    const stone = (x0, x1) => { const sg = g.createLinearGradient(x0, 0, x1, 0); sg.addColorStop(0, "#d2cab6"); sg.addColorStop(0.5, "#ada591"); sg.addColorStop(1, "#6e6757"); return sg; };
    const roofG = (x0, x1) => { const rg = g.createLinearGradient(x0, 0, x1, 0); rg.addColorStop(0, "#d65445"); rg.addColorStop(0.5, "#a3342a"); rg.addColorStop(1, "#5e1913"); return rg; };
    const cone = (cx, baseY, rw, h) => {
      g.beginPath(); g.moveTo(cx - rw, baseY); g.quadraticCurveTo(cx - rw * 0.3, baseY - h * 0.5, cx, baseY - h); g.quadraticCurveTo(cx + rw * 0.3, baseY - h * 0.5, cx + rw, baseY);
      g.ellipse(cx, baseY, rw, rw * 0.35, 0, 0, Math.PI); g.closePath();
      g.fillStyle = roofG(cx - rw, cx + rw); g.fill();
      g.save(); g.clip(); g.strokeStyle = "rgba(60,12,8,0.4)"; g.lineWidth = 0.8;
      for (let y = baseY - h + 5; y < baseY + rw * 0.35; y += 4) { g.beginPath(); g.moveTo(cx - rw, y); g.lineTo(cx + rw, y); g.stroke(); }
      g.restore();
      g.strokeStyle = "rgba(40,8,5,0.7)"; g.lineWidth = 1; g.beginPath(); g.moveTo(cx - rw, baseY); g.quadraticCurveTo(cx - rw * 0.3, baseY - h * 0.5, cx, baseY - h); g.quadraticCurveTo(cx + rw * 0.3, baseY - h * 0.5, cx + rw, baseY); g.ellipse(cx, baseY, rw, rw * 0.35, 0, 0, Math.PI); g.stroke();
      g.fillStyle = "#e6be5a"; g.beginPath(); g.arc(cx, baseY - h, 1.8, 0, Math.PI * 2); g.fill();
    };
    const cyl = (cx, top, bot, r) => {
      g.beginPath(); g.moveTo(cx - r, top); g.lineTo(cx - r, bot); g.ellipse(cx, bot, r, r * 0.35, 0, Math.PI, 0, true); g.lineTo(cx + r, top); g.closePath();
      g.fillStyle = stone(cx - r, cx + r); g.fill();
      g.save(); g.clip(); g.strokeStyle = "rgba(55,50,42,0.45)"; g.lineWidth = 0.8;
      for (let y = top + 5; y < bot + r * 0.35; y += 5) { g.beginPath(); g.ellipse(cx, y, r, r * 0.35, 0, 0, Math.PI); g.stroke(); }
      g.restore();
      g.strokeStyle = "rgba(40,35,28,0.75)"; g.lineWidth = 1; g.beginPath(); g.moveTo(cx - r, top); g.lineTo(cx - r, bot); g.ellipse(cx, bot, r, r * 0.35, 0, Math.PI, 0, true); g.lineTo(cx + r, top); g.stroke();
    };
    // 그림자
    ell(g, 6, 30, 44, 13); g.fillStyle = "rgba(0,0,0,0.35)"; g.fill();
    // 중앙 탑 (뒤)
    cyl(0, -30, -6, 12);
    g.fillStyle = "#ffd77a"; g.beginPath(); g.moveTo(-2, -14); g.lineTo(-2, -20); g.arc(0, -20, 2, Math.PI, 0); g.lineTo(2, -14); g.closePath(); g.fill();
    cone(0, -30, 15, 24);
    // 본관 윗면 (성벽 보도)
    g.fillStyle = "#c9c1ad"; g.fillRect(-31, -17, 62, 12);
    g.strokeStyle = "rgba(40,35,28,0.7)"; g.lineWidth = 1; g.strokeRect(-31, -17, 62, 12);
    g.fillStyle = "#8a826f"; g.fillRect(-27, -14, 54, 7);
    // 본관 정면
    g.fillStyle = stone(-31, 31); g.fillRect(-31, -6, 62, 32);
    g.save(); g.beginPath(); g.rect(-31, -6, 62, 32); g.clip();
    g.strokeStyle = "rgba(55,50,42,0.45)"; g.lineWidth = 0.8;
    for (let y = -6, row = 0; y < 26; y += 5, row++) {
      g.beginPath(); g.moveTo(-31, y); g.lineTo(31, y);
      for (let x = -31 + (row % 2) * 5; x < 31; x += 10) { g.moveTo(x, y); g.lineTo(x, y + 5); }
      g.stroke();
    }
    g.restore();
    g.strokeStyle = "rgba(40,35,28,0.8)"; g.lineWidth = 1.1; g.strokeRect(-31, -6, 62, 32);
    // 흉벽 (앞 가장자리)
    for (let x = -28; x <= 28; x += 8) {
      g.fillStyle = "#6e6757"; g.fillRect(x - 3, -9, 6, 4);
      g.fillStyle = "#ddd5c1"; g.fillRect(x - 3, -12, 6, 3);
      g.strokeStyle = "rgba(40,35,28,0.7)"; g.lineWidth = 0.7; g.strokeRect(x - 3, -12, 6, 7);
    }
    // 창문
    for (const wx of [-19, 19]) {
      g.fillStyle = "#2a1a10"; g.beginPath(); g.moveTo(wx - 3, 8); g.lineTo(wx - 3, 2); g.arc(wx, 2, 3, Math.PI, 0); g.lineTo(wx + 3, 8); g.closePath(); g.fill();
      g.fillStyle = "rgba(255,200,100,0.85)"; g.beginPath(); g.moveTo(wx - 2, 8); g.lineTo(wx - 2, 2.5); g.arc(wx, 2.5, 2, Math.PI, 0); g.lineTo(wx + 2, 8); g.closePath(); g.fill();
    }
    // 왕실 깃발 (정면 중앙)
    g.fillStyle = "#2b4f9e"; g.beginPath(); g.moveTo(-5, -5); g.lineTo(5, -5); g.lineTo(5, 7); g.lineTo(0, 4); g.lineTo(-5, 7); g.closePath(); g.fill();
    g.strokeStyle = "#e6be5a"; g.lineWidth = 0.9; g.stroke();
    g.fillStyle = "#e6be5a"; g.fillRect(-0.7, -3, 1.4, 6); g.fillRect(-2.5, -1.2, 5, 1.4);
    // 성문
    g.fillStyle = "#2a1a10"; g.beginPath(); g.moveTo(-8, 26); g.lineTo(-8, 15); g.arc(0, 15, 8, Math.PI, 0); g.lineTo(8, 26); g.closePath(); g.fill();
    g.fillStyle = "#6b4220"; g.beginPath(); g.moveTo(-6.5, 26); g.lineTo(-6.5, 15.5); g.arc(0, 15.5, 6.5, Math.PI, 0); g.lineTo(6.5, 26); g.closePath(); g.fill();
    g.strokeStyle = "rgba(30,18,8,0.8)"; g.lineWidth = 0.8;
    g.beginPath(); for (const x of [-3.2, 0, 3.2]) { g.moveTo(x, 10); g.lineTo(x, 26); } g.moveTo(-6.5, 18); g.lineTo(6.5, 18); g.moveTo(-6.5, 23); g.lineTo(6.5, 23); g.stroke();
    // 양쪽 둥근 탑 (앞)
    for (const tx of [-31, 31]) { cyl(tx, -14, 28, 9.5); cone(tx, -14, 11.5, 20); g.fillStyle = "#2a1a10"; g.fillRect(tx - 1, 2, 2, 7); }
  }

  function drawCore() {
    const c = state.board.core;
    const cell = state.board.cell;
    const now = perfNow() / 1000;
    const hpPct = clamp(state.coreHp / (state.coreHpMax || 20), 0, 1);
    const k = cell / 96;
    const x0 = c.x, y0 = c.y - 2 * k;
    blitSprite(getSprite(`keep|${cell}`, cell * 0.72, (g) => drawKeepBody(g, cell)), x0, y0);
    // 휘날리는 깃발 (중앙 탑 꼭대기)
    const topX = x0, topY = y0 - 54 * k;
    ctx.save();
    ctx.strokeStyle = "#3a2a1a"; ctx.lineWidth = 1.2;
    ctx.beginPath(); ctx.moveTo(topX, topY + 2); ctx.lineTo(topX, topY - 12 * k); ctx.stroke();
    const flagCol = hpPct < 0.3 ? "#8b1a1a" : "#2b4f9e";
    ctx.fillStyle = flagCol; ctx.strokeStyle = "rgba(20,10,5,0.6)"; ctx.lineWidth = 0.6;
    ctx.beginPath(); ctx.moveTo(topX, topY - 12 * k);
    const fw = 14 * k, fh = 7 * k;
    for (let i = 0; i <= 6; i++) { const t = i / 6; ctx.lineTo(topX + fw * t, topY - 12 * k + Math.sin(now * 6 - t * 4) * 1.6 * t); }
    for (let i = 6; i >= 0; i--) { const t = i / 6; ctx.lineTo(topX + fw * t, topY - 12 * k + fh + Math.sin(now * 6 - t * 4) * 1.6 * t); }
    ctx.closePath(); ctx.fill(); ctx.stroke();
    ctx.fillStyle = "#e6be5a"; ctx.beginPath(); ctx.arc(topX + fw * 0.45, topY - 12 * k + fh * 0.5 + Math.sin(now * 6 - 1.8) * 0.7, 1.4, 0, Math.PI * 2); ctx.fill();
    ctx.restore();
    // 피해 연출: 연기 / 화염
    if (hpPct < 0.65) {
      ctx.save();
      for (let i = 0; i < (hpPct < 0.3 ? 6 : 3); i++) {
        const t = (now * 0.5 + i / 6) % 1;
        const sx = x0 + (i % 2 ? 18 : -14) * k + Math.sin(now + i) * 3, sy = y0 - 14 * k - t * 32;
        ctx.globalAlpha = (1 - t) * 0.45; ctx.fillStyle = "#4a4540";
        ctx.beginPath(); ctx.arc(sx, sy, 3 + t * 6, 0, Math.PI * 2); ctx.fill();
      }
      ctx.restore();
    }
    if (hpPct < 0.3) { drawFlame(x0 - 22 * k, y0 + 2 * k, 3, now, 0.7); drawFlame(x0 + 12 * k, y0 - 10 * k, 2.6, now, 2.9); }

    // HP 방패 배지
    ctx.save();
    const bx = c.x, by = c.y + cell * 0.40;
    ctx.translate(bx, by);
    ctx.beginPath(); ctx.moveTo(-12, -9); ctx.lineTo(12, -9); ctx.lineTo(12, 1); ctx.quadraticCurveTo(12, 8, 0, 12); ctx.quadraticCurveTo(-12, 8, -12, 1); ctx.closePath();
    const sg = ctx.createLinearGradient(0, -9, 0, 12);
    const low = hpPct < 0.3;
    sg.addColorStop(0, low ? "#d9534f" : "#f3e2b5"); sg.addColorStop(1, low ? "#8b1a1a" : "#c9a86a");
    ctx.fillStyle = sg; ctx.fill();
    ctx.strokeStyle = "#4a2e16"; ctx.lineWidth = 1.6; ctx.stroke();
    ctx.strokeStyle = "rgba(255,255,255,0.35)"; ctx.lineWidth = 0.8;
    ctx.beginPath(); ctx.moveTo(-10, -7.5); ctx.lineTo(10, -7.5); ctx.stroke();
    ctx.fillStyle = low ? "#fff" : "#3b2412"; ctx.font = `900 11px ${SERIF}`; ctx.textAlign = "center"; ctx.textBaseline = "middle";
    ctx.fillText(String(state.coreHp), 0, 0.5);
    ctx.restore();
  }

  // HOT ZONE 라벨 (나무 명패)
  function drawHotLabels() {
    const ha = state.hotAspdBonus ?? HOTZONE_ASPD_BONUS_BASE;
    const hc = state.hotCritBonus ?? HOTZONE_CRIT_BONUS_BASE;
    ctx.save();
    ctx.font = `800 9px ${SERIF}`; ctx.textAlign = "left"; ctx.textBaseline = "middle";
    for (const cell of state.board.cells) {
      const hk = hotKindForKey(cellKey(cell.r, cell.c));
      if (!hk) continue;
      const isAspd = hk === "ASPD";
      const label = isAspd ? `⚡+${Math.round(ha * 100)}%` : `✦+${Math.round(hc * 100)}%p`;
      const tw = ctx.measureText(label).width + 8;
      const x = cell.x + 3, y = cell.y + 3;
      ctx.fillStyle = "#3b2616"; roundRect(ctx, x, y, tw, 13, 3); ctx.fill();
      ctx.strokeStyle = isAspd ? "#74c0fc" : "#e6be5a"; ctx.lineWidth = 1; roundRect(ctx, x + 0.5, y + 0.5, tw - 1, 12, 3); ctx.stroke();
      ctx.fillStyle = isAspd ? "#a5d8ff" : "#ffe08a"; ctx.fillText(label, x + 4, y + 7);
    }
    ctx.restore();
  }

  // ── 타워 ──
  const TOWER_STYLE = {
    SNIPER:      { kind: "keep", weapon: "crossbow" },
    SHOTGUN:     { kind: "keep", weapon: "scatter" },
    BARRAGE:     { kind: "keep", weapon: "volley" },
    GATLING:     { kind: "keep", weapon: "repeater" },
    CANNON:      { kind: "keep", weapon: "cannon" },
    MORTAR:      { kind: "keep", weapon: "catapult" },
    BERSERKER:   { kind: "keep", weapon: "axes" },
    EXECUTIONER: { kind: "keep", weapon: "headsman" },
    GIANTSLAYER: { kind: "keep", weapon: "ballista" },
    FROST:       { kind: "mage", roof: "#2f6fb5", orb: "#a5e8ff" },
    TESLA:       { kind: "mage", roof: "#7048b8", orb: "#ffe066" },
    PINBALL:     { kind: "mage", roof: "#167a87", orb: "#66f0ff" },
    RADAR:       { kind: "mage", roof: "#4b2f8f", orb: "#d0bfff" },
  };
  function towerDims(u) {
    const cell = state.board.cell;
    const rr = rarityRank(u.itemRarity);
    const sb = [1.0, 1.03, 1.06, 1.09, 1.12, 1.15][rr] ?? 1.0;
    const st = TOWER_STYLE[u.type] || TOWER_STYLE.SNIPER;
    const mage = st.kind === "mage";
    const W = cell * (mage ? 0.20 : 0.235) * sb;
    const B = cell * 0.31;
    const T = mage ? cell * 0.0 - (sb - 1) * cell * 0.25 : -cell * 0.10 - (sb - 1) * cell * 0.3;
    return { cell, rr, st, mage, W, B, T, roofH: cell * 0.32 };
  }

  function drawMerlons(g, pr, pry, T, front) {
    const n = 10;
    const items = [];
    for (let i = 0; i < n; i++) {
      const a = (i + 0.5) / n * Math.PI * 2, sa = Math.sin(a);
      if (front ? sa <= 0 : sa > 0) continue;
      items.push({ x: Math.cos(a) * pr * 0.9, y: T + sa * pry * 0.9 });
    }
    items.sort((a, b) => a.y - b.y);
    for (const m of items) {
      g.fillStyle = "#7a7363"; g.fillRect(m.x - 2.8, m.y - 4, 5.6, 5);
      g.fillStyle = "#ddd5c1"; g.fillRect(m.x - 2.8, m.y - 6, 5.6, 2.2);
      g.strokeStyle = "rgba(40,35,28,0.75)"; g.lineWidth = 0.7; g.strokeRect(m.x - 2.8, m.y - 6, 5.6, 7);
    }
  }

  function drawTowerBody(g, d, rcol) {
    const { W, B, T, mage, st, rr, cell } = d;
    // 그림자 + 기초
    ell(g, W * 0.45, B + 2.5, W * 1.6, W * 0.5); g.fillStyle = "rgba(0,0,0,0.35)"; g.fill();
    ell(g, 0, B + 1.5, W * 1.22, W * 0.46); g.fillStyle = "#575145"; g.fill();
    ell(g, 0, B - 0.5, W * 1.22, W * 0.46); g.fillStyle = "#958e7c"; g.fill();
    g.strokeStyle = "rgba(40,35,28,0.6)"; g.lineWidth = 0.8; g.stroke();
    // 원통 몸체
    const cyl = () => { g.beginPath(); g.moveTo(-W, T); g.lineTo(-W, B); g.ellipse(0, B, W, W * 0.38, 0, Math.PI, 0, true); g.lineTo(W, T); g.closePath(); };
    const sg = g.createLinearGradient(-W, 0, W, 0);
    if (mage) { sg.addColorStop(0, "#d6d0e0"); sg.addColorStop(0.45, "#a49db3"); sg.addColorStop(1, "#5c566e"); }
    else { sg.addColorStop(0, "#d4cdbb"); sg.addColorStop(0.45, "#a69e8b"); sg.addColorStop(1, "#5f594d"); }
    cyl(); g.fillStyle = sg; g.fill();
    // 벽돌
    g.save(); cyl(); g.clip();
    g.strokeStyle = "rgba(45,40,34,0.5)"; g.lineWidth = 0.8;
    const rowH = 6;
    for (let y = T + rowH, row = 0; y < B + W * 0.4; y += rowH, row++) {
      g.beginPath(); g.ellipse(0, y, W, W * 0.38, 0, 0, Math.PI); g.stroke();
      g.beginPath();
      for (let kk = 0; kk < 4; kk++) {
        const th = ((kk + (row % 2 ? 0.5 : 0) + 0.25) / 4) * Math.PI;
        const x = Math.cos(th) * W, yy = y + Math.sin(th) * W * 0.38;
        g.moveTo(x, yy); g.lineTo(x, yy - rowH);
      }
      g.stroke();
    }
    // 이끼 얼룩
    g.fillStyle = "rgba(80,110,50,0.35)";
    ell(g, -W * 0.6, B - 2, W * 0.35, 3); g.fill();
    g.restore();
    cyl(); g.strokeStyle = "rgba(35,30,25,0.8)"; g.lineWidth = 1.1; g.stroke();

    // 레어리티 띠 (원통을 두르는 장식 띠)
    if (rr >= 1) {
      const by = T + cell * 0.06;
      g.save(); cyl(); g.clip();
      g.strokeStyle = rcol; g.lineWidth = 3;
      g.beginPath(); g.ellipse(0, by, W, W * 0.38, 0, 0, Math.PI); g.stroke();
      if (rr >= 3) { g.strokeStyle = "#e6be5a"; g.lineWidth = 0.9; g.beginPath(); g.ellipse(0, by - 1.8, W, W * 0.38, 0, 0, Math.PI); g.stroke(); g.beginPath(); g.ellipse(0, by + 1.8, W, W * 0.38, 0, 0, Math.PI); g.stroke(); }
      g.restore();
    }

    // 문
    const db = B + W * 0.37, dw = W * 0.30, dh = cell * 0.10;
    g.fillStyle = "#2a1a10"; g.beginPath(); g.moveTo(-dw - 1, db); g.lineTo(-dw - 1, db - dh); g.arc(0, db - dh, dw + 1, Math.PI, 0); g.lineTo(dw + 1, db); g.closePath(); g.fill();
    g.fillStyle = "#6b4220"; g.beginPath(); g.moveTo(-dw, db); g.lineTo(-dw, db - dh); g.arc(0, db - dh, dw, Math.PI, 0); g.lineTo(dw, db); g.closePath(); g.fill();
    g.strokeStyle = "rgba(30,18,8,0.8)"; g.lineWidth = 0.6; g.beginPath(); g.moveTo(0, db - dh - dw); g.lineTo(0, db); g.moveTo(-dw, db - dh * 0.4); g.lineTo(dw, db - dh * 0.4); g.stroke();

    if (!mage) {
      // 화살 구멍
      g.fillStyle = "#1e140c";
      g.fillRect(-W * 0.62 - 0.8, T + cell * 0.13, 1.6, 6); g.fillRect(W * 0.62 - 0.8, T + cell * 0.13, 1.6, 6);
      // 레어리티 깃발 (정면)
      const bw = W * 0.30, bt = T + 3, bh = cell * 0.14;
      g.fillStyle = "#3a2414"; g.fillRect(-bw - 1.5, bt - 1, bw * 2 + 3, 2);
      const fg = g.createLinearGradient(0, bt, 0, bt + bh);
      fg.addColorStop(0, rcol); fg.addColorStop(1, hexAdj(rcol, -70));
      g.fillStyle = fg; g.beginPath(); g.moveTo(-bw, bt); g.lineTo(bw, bt); g.lineTo(bw, bt + bh); g.lineTo(0, bt + bh * 0.78); g.lineTo(-bw, bt + bh); g.closePath(); g.fill();
      g.strokeStyle = rr >= 3 ? "#e6be5a" : "rgba(20,12,6,0.6)"; g.lineWidth = rr >= 3 ? 1 : 0.7; g.stroke();
      g.fillStyle = "rgba(255,255,255,0.55)"; g.beginPath(); g.arc(0, bt + bh * 0.38, bw * 0.38, 0, Math.PI * 2); g.fill();
      // 꼭대기 흉벽 테라스
      const pr = W * 1.15, pry = pr * 0.42;
      ell(g, 0, T + 3, pr, pry); g.fillStyle = "rgba(0,0,0,0.35)"; g.fill();
      const pg = g.createLinearGradient(-pr, 0, pr, 0);
      pg.addColorStop(0, "#ddd5c1"); pg.addColorStop(0.5, "#b4ac98"); pg.addColorStop(1, "#7a7363");
      ell(g, 0, T, pr, pry); g.fillStyle = pg; g.fill();
      g.strokeStyle = "rgba(35,30,25,0.8)"; g.lineWidth = 1; g.stroke();
      const fr = pr * 0.76;
      ell(g, 0, T, fr, fr * 0.42); g.fillStyle = "#7a5230"; g.fill();
      g.save(); ell(g, 0, T, fr, fr * 0.42); g.clip();
      g.strokeStyle = "rgba(40,22,10,0.5)"; g.lineWidth = 0.6;
      for (let x = -fr; x < fr; x += 3.5) { g.beginPath(); g.moveTo(x, T - fr); g.lineTo(x, T + fr); g.stroke(); }
      g.restore();
      if (rr >= 3) { ell(g, 0, T, pr - 0.8, pry - 0.4); g.strokeStyle = "#e6be5a"; g.lineWidth = 1; g.stroke(); }
      drawMerlons(g, pr, pry, T, false);
    } else {
      // 빛나는 창
      const wy = T + cell * 0.08;
      g.fillStyle = "#1e140c"; g.beginPath(); g.moveTo(-3, wy + 9); g.lineTo(-3, wy + 3); g.arc(0, wy + 3, 3, Math.PI, 0); g.lineTo(3, wy + 9); g.closePath(); g.fill();
      g.fillStyle = st.orb; g.globalAlpha = 0.9; g.beginPath(); g.moveTo(-2, wy + 9); g.lineTo(-2, wy + 3.5); g.arc(0, wy + 3.5, 2, Math.PI, 0); g.lineTo(2, wy + 9); g.closePath(); g.fill(); g.globalAlpha = 1;
      // 원뿔 지붕
      const rw = W * 1.35, rh = d.roofH, apex = T - rh;
      ell(g, 0, T + 2, rw, rw * 0.36); g.fillStyle = "rgba(0,0,0,0.3)"; g.fill();
      const roofPath = () => { g.beginPath(); g.moveTo(-rw, T); g.quadraticCurveTo(-rw * 0.3, T - rh * 0.45, 0, apex); g.quadraticCurveTo(rw * 0.3, T - rh * 0.45, rw, T); g.ellipse(0, T, rw, rw * 0.36, 0, 0, Math.PI); g.closePath(); };
      const rg = g.createLinearGradient(-rw, 0, rw, 0);
      rg.addColorStop(0, hexAdj(st.roof, 60)); rg.addColorStop(0.5, st.roof); rg.addColorStop(1, hexAdj(st.roof, -70));
      roofPath(); g.fillStyle = rg; g.fill();
      g.save(); roofPath(); g.clip();
      g.strokeStyle = "rgba(0,0,0,0.25)"; g.lineWidth = 0.7;
      for (let y = apex + 5, row = 0; y < T + rw * 0.36; y += 4.5, row++) {
        g.beginPath();
        for (let x = -rw + (row % 2) * 2.5; x < rw; x += 5) { g.moveTo(x + 5, y); g.arc(x + 2.5, y, 2.5, 0, Math.PI); }
        g.stroke();
      }
      g.restore();
      roofPath(); g.strokeStyle = "rgba(15,10,25,0.75)"; g.lineWidth = 1; g.stroke();
      if (rr >= 3) { g.strokeStyle = "#e6be5a"; g.lineWidth = 1.2; g.beginPath(); g.ellipse(0, T, rw, rw * 0.36, 0, 0, Math.PI); g.stroke(); }
      // 첨탑 장식 + 레어리티 보석
      g.strokeStyle = "#c9a14a"; g.lineWidth = 1.3; g.beginPath(); g.moveTo(0, apex); g.lineTo(0, apex - 5); g.stroke();
      g.fillStyle = rcol; g.beginPath(); g.moveTo(0, apex - 8); g.lineTo(2.2, apex - 5.5); g.lineTo(0, apex - 3); g.lineTo(-2.2, apex - 5.5); g.closePath(); g.fill();
      g.strokeStyle = "rgba(20,12,6,0.6)"; g.lineWidth = 0.5; g.stroke();
    }
  }

  function drawTowerFront(g, d) {
    const pr = d.W * 1.15, pry = pr * 0.42, T = d.T;
    drawMerlons(g, pr, pry, T, true);
  }

  // 타워 무기 (aim 방향 = +x)
  function drawWeapon(kind, k, now, kick, rcol) {
    const c = ctx;
    c.save(); c.scale(k, k);
    c.lineCap = "round"; c.lineJoin = "round";
    const wood = (x, y, w, h, col = "#7a4a22") => { c.fillStyle = col; roundRect(c, x, y, w, h, 1.2); c.fill(); c.strokeStyle = "rgba(30,15,5,0.8)"; c.lineWidth = 0.7; c.stroke(); };
    const bolt = (x0, x1, y = 0, big = false) => {
      c.strokeStyle = "#b5874f"; c.lineWidth = big ? 2.2 : 1.3; c.beginPath(); c.moveTo(x0, y); c.lineTo(x1, y); c.stroke();
      c.fillStyle = "#d8dce2"; c.beginPath(); c.moveTo(x1 + (big ? 5 : 3.5), y); c.lineTo(x1, y - (big ? 2.6 : 1.7)); c.lineTo(x1, y + (big ? 2.6 : 1.7)); c.closePath(); c.fill();
      c.fillStyle = rcol; c.beginPath(); c.moveTo(x0, y); c.lineTo(x0 - 3, y - 2); c.lineTo(x0 + 1.5, y); c.lineTo(x0 - 3, y + 2); c.closePath(); c.fill();
    };
    const bow = (x, span, bend) => {
      c.strokeStyle = "#3a3d44"; c.lineWidth = 2.6; c.beginPath(); c.moveTo(x, -span); c.quadraticCurveTo(x + bend, 0, x, span); c.stroke();
      c.strokeStyle = "#c8ccd2"; c.lineWidth = 0.9; c.beginPath(); c.moveTo(x + 0.6, -span + 1); c.quadraticCurveTo(x + bend + 0.6, 0, x + 0.6, span - 1); c.stroke();
    };
    const string = (x, span, pull) => { c.strokeStyle = "#efe6cf"; c.lineWidth = 0.7; c.beginPath(); c.moveTo(x, -span); c.lineTo(pull, 0); c.lineTo(x, span); c.stroke(); };
    const recoil = -kick * 4;
    switch (kind) {
      case "scatter": {
        c.translate(recoil, 0);
        wood(-9, -2.5, 19, 5);
        bow(5, 14, 8); string(5, 14, -3 + kick * 6);
        for (const a of [-0.28, 0, 0.28]) { c.save(); c.rotate(a); bolt(-2, 12); c.restore(); }
        break;
      }
      case "volley": {
        c.translate(recoil * 0.5, 0);
        wood(-8, -9, 14, 18, "#6b4220");
        c.strokeStyle = "#3a3d44"; c.lineWidth = 1.2; c.strokeRect(-8, -9, 14, 18);
        for (let i = -2; i <= 2; i++) bolt(-6, 9, i * 3.4);
        break;
      }
      case "repeater": {
        c.translate(recoil, 0);
        wood(-10, -2.5, 21, 5);
        bow(6, 12, 7); string(6, 12, -1);
        bolt(-1, 13);
        wood(-6, -6, 9, 5, "#9a6a3a");
        c.save(); c.translate(-6, 0); c.rotate(now * 8);
        c.fillStyle = "#4a4d55"; c.beginPath(); c.arc(0, 0, 4, 0, Math.PI * 2); c.fill();
        c.strokeStyle = "#c8ccd2"; c.lineWidth = 0.8; for (let i = 0; i < 4; i++) { c.rotate(Math.PI / 2); c.beginPath(); c.moveTo(0, 0); c.lineTo(3.6, 0); c.stroke(); }
        c.restore();
        break;
      }
      case "cannon": {
        wood(-9, -7, 13, 14, "#5c3a1a");
        c.fillStyle = "#2b2b2f"; c.fillRect(-7, -9, 8, 2.5); c.fillRect(-7, 6.5, 8, 2.5);
        c.translate(-kick * 5, 0);
        const bg = c.createLinearGradient(0, -4, 0, 4);
        bg.addColorStop(0, "#e0b060"); bg.addColorStop(0.5, "#a8742c"); bg.addColorStop(1, "#5e3d14");
        c.fillStyle = bg; roundRect(c, -7, -3.8, 21, 7.6, 3.5); c.fill();
        c.strokeStyle = "rgba(40,22,5,0.8)"; c.lineWidth = 0.8; c.stroke();
        c.fillStyle = "#c08a3c"; c.fillRect(12, -4.6, 3, 9.2); c.strokeRect(12, -4.6, 3, 9.2);
        c.strokeStyle = "rgba(60,35,10,0.7)"; c.beginPath(); c.moveTo(1, -3.8); c.lineTo(1, 3.8); c.moveTo(6, -3.8); c.lineTo(6, 3.8); c.stroke();
        c.fillStyle = "#111"; c.beginPath(); c.arc(15, 0, 1.8, 0, Math.PI * 2); c.fill();
        if (kick > 0.25) { c.globalAlpha = kick * 0.7; c.fillStyle = "#bbb4a8"; for (let i = 0; i < 3; i++) { c.beginPath(); c.arc(19 + i * 4, (i - 1) * 2, 3 + i, 0, Math.PI * 2); c.fill(); } c.globalAlpha = 1; }
        break;
      }
      case "catapult": {
        wood(-9, -7, 18, 14, "#5c3a1a");
        c.strokeStyle = "#3a2414"; c.lineWidth = 1.2; c.beginPath(); c.moveTo(-9, -7); c.lineTo(9, 7); c.moveTo(-9, 7); c.lineTo(9, -7); c.stroke();
        const reach = 13 * (1 - kick * 0.85);
        c.strokeStyle = "#8a5a2b"; c.lineWidth = 2.8; c.beginPath(); c.moveTo(-4, 0); c.lineTo(-4 + reach, 0); c.stroke();
        c.fillStyle = "#4a2e16"; c.beginPath(); c.arc(-4 + reach, 0, 4, 0, Math.PI * 2); c.fill();
        if (kick < 0.3) { c.fillStyle = "#8d877a"; c.beginPath(); c.arc(-4 + reach, 0, 2.8, 0, Math.PI * 2); c.fill(); c.fillStyle = "#b9b3a5"; c.beginPath(); c.arc(-5 + reach, -1, 1, 0, Math.PI * 2); c.fill(); }
        c.fillStyle = "#2b2b2f"; c.beginPath(); c.arc(-4, 0, 1.6, 0, Math.PI * 2); c.fill();
        break;
      }
      case "axes": {
        c.rotate(now * 6);
        c.strokeStyle = "#6b4220"; c.lineWidth = 2.2; c.beginPath(); c.moveTo(-12, 0); c.lineTo(12, 0); c.stroke();
        for (const sx of [-1, 1]) {
          const bg = c.createLinearGradient(0, -7, 0, 7); bg.addColorStop(0, "#eef0f3"); bg.addColorStop(1, "#7d838c");
          c.fillStyle = bg; c.beginPath(); c.moveTo(sx * 9, -1.5); c.quadraticCurveTo(sx * 12, -8, sx * 15, -7); c.quadraticCurveTo(sx * 12.5, 0, sx * 15, 7); c.quadraticCurveTo(sx * 12, 8, sx * 9, 1.5); c.closePath(); c.fill();
          c.strokeStyle = "rgba(30,30,35,0.8)"; c.lineWidth = 0.7; c.stroke();
        }
        c.fillStyle = "#c9a14a"; c.beginPath(); c.arc(0, 0, 2.2, 0, Math.PI * 2); c.fill();
        break;
      }
      case "headsman": {
        c.translate(recoil, 0);
        c.strokeStyle = "#5c3a1a"; c.lineWidth = 2.4; c.beginPath(); c.moveTo(-11, 0); c.lineTo(12, 0); c.stroke();
        const bg = c.createLinearGradient(0, -12, 0, 4); bg.addColorStop(0, "#eef0f3"); bg.addColorStop(1, "#6e747d");
        c.fillStyle = bg; c.beginPath(); c.moveTo(5, -1.5); c.lineTo(5, -12); c.quadraticCurveTo(15, -9, 15, 2); c.lineTo(5, 2); c.closePath(); c.fill();
        c.strokeStyle = "rgba(30,30,35,0.85)"; c.lineWidth = 0.8; c.stroke();
        c.strokeStyle = "rgba(150,20,20,0.75)"; c.lineWidth = 1.1; c.beginPath(); c.moveTo(5.5, -11.5); c.quadraticCurveTo(14.5, -8.5, 14.5, 1.5); c.stroke();
        c.fillStyle = "#c9a14a"; c.fillRect(-12, -1.6, 2.5, 3.2);
        break;
      }
      case "ballista": {
        c.translate(recoil, 0);
        wood(-13, -3, 27, 6, "#6b4220");
        c.fillStyle = "#c9a14a"; c.fillRect(-2, -3.5, 2.5, 7);
        bow(6, 18, 9); string(6, 18, -6 + kick * 9);
        bolt(-6, 16, 0, true);
        break;
      }
      default: { // crossbow
        c.translate(recoil, 0);
        wood(-9, -2.2, 19, 4.4);
        bow(5, 12, 7); string(5, 12, -2 + kick * 5);
        bolt(-2, 12);
      }
    }
    c.restore();
  }

  function drawMageOrb(u, d, now) {
    const col = d.st.orb, apex = d.T - d.roofH;
    const bob = Math.sin(now * 2.4 + (u.animSeed || 0)) * 2;
    const oy = apex - 14 + bob, kick = u.kick || 0;
    const rgb = hexToRgbStr(col);
    ctx.save();
    ctx.globalCompositeOperation = "lighter";
    const gr = ctx.createRadialGradient(0, oy, 0, 0, oy, 13 + kick * 6);
    gr.addColorStop(0, `rgba(${rgb},${0.55 + kick * 0.3})`); gr.addColorStop(1, `rgba(${rgb},0)`);
    ctx.fillStyle = gr; ctx.beginPath(); ctx.arc(0, oy, 13 + kick * 6, 0, Math.PI * 2); ctx.fill();
    const t = u.type;
    if (t === "FROST") {
      ctx.fillStyle = "rgba(220,245,255,0.9)";
      for (let i = 0; i < 3; i++) {
        const a = now * 1.6 + i * Math.PI * 2 / 3, x = Math.cos(a) * 8, y = oy + Math.sin(a) * 3;
        ctx.beginPath(); ctx.moveTo(x, y - 2.5); ctx.lineTo(x + 1.3, y); ctx.lineTo(x, y + 2.5); ctx.lineTo(x - 1.3, y); ctx.closePath(); ctx.fill();
      }
    } else if (t === "TESLA") {
      ctx.strokeStyle = "rgba(255,240,150,0.9)"; ctx.lineWidth = 0.9;
      for (let i = 0; i < 2; i++) {
        if (Math.random() < 0.55) {
          const a = Math.random() * Math.PI * 2; let x = 0, y = oy;
          ctx.beginPath(); ctx.moveTo(x, y);
          for (let s = 0; s < 3; s++) { x += Math.cos(a) * 3.5 + (Math.random() - 0.5) * 3; y += Math.sin(a) * 3.5 + (Math.random() - 0.5) * 3; ctx.lineTo(x, y); }
          ctx.stroke();
        }
      }
    } else if (t === "PINBALL") {
      ctx.fillStyle = col;
      for (let i = 0; i < 2; i++) { const a = now * 3.2 + i * Math.PI; ctx.beginPath(); ctx.arc(Math.cos(a) * 9, oy + Math.sin(a) * 3.5, 1.8, 0, Math.PI * 2); ctx.fill(); }
    } else {
      ctx.strokeStyle = `rgba(${rgb},0.7)`; ctx.lineWidth = 1;
      ctx.beginPath(); ctx.ellipse(0, oy, 9, 3.2, 0, now * 2, now * 2 + Math.PI * 1.3); ctx.stroke();
    }
    ctx.globalCompositeOperation = "source-over";
    const og = ctx.createRadialGradient(-1.5, oy - 1.5, 0.5, 0, oy, 5);
    og.addColorStop(0, "#ffffff"); og.addColorStop(0.45, col); og.addColorStop(1, hexAdj(col, -90));
    ctx.fillStyle = og; ctx.beginPath(); ctx.arc(0, oy, 4.6, 0, Math.PI * 2); ctx.fill();
    ctx.restore();
  }

  // ── 레어리티 표시: 받침대(색) + 별 배지(1~6개) + 등급별로 강해지는 효과 ──
  // 0 일반: 맨 돌 받침 / 1 마법: 색 받침 / 2 희귀: + 금테·회전 룬 / 3 전설: + 발광·불씨
  // 4 고유: + 빛기둥·궤도 광구 / 5 신화: + 무지개 후광·왕관 링
  function drawDaisSprite(g, rr, rcol, cell) {
    const R = cell * 0.42, ry = R * 0.42, h = 5 + rr * 0.6;
    const rgb = hexToRgbStr(rcol);
    // 그림자
    ell(g, 2, h + 2, R * 1.04, ry * 1.04); g.fillStyle = "rgba(0,0,0,0.38)"; g.fill();
    // 옆면
    const side = g.createLinearGradient(-R, 0, R, 0);
    if (rr === 0) { side.addColorStop(0, "#8e8676"); side.addColorStop(1, "#4d473d"); }
    else { side.addColorStop(0, hexAdj(rcol, -40)); side.addColorStop(0.5, hexAdj(rcol, -95)); side.addColorStop(1, hexAdj(rcol, -140)); }
    g.beginPath(); g.ellipse(0, 0, R, ry, 0, 0, Math.PI); g.lineTo(-R, h); g.ellipse(0, h, R, ry, 0, Math.PI, 0, true); g.closePath();
    g.beginPath(); g.moveTo(-R, 0); g.lineTo(-R, h); g.ellipse(0, h, R, ry, 0, Math.PI, 0, true); g.lineTo(R, 0); g.ellipse(0, 0, R, ry, 0, 0, Math.PI); g.closePath();
    g.fillStyle = side; g.fill(); g.strokeStyle = "rgba(20,14,8,0.8)"; g.lineWidth = 1; g.stroke();
    // 윗면
    const top = g.createRadialGradient(0, -ry * 0.3, R * 0.1, 0, 0, R);
    if (rr === 0) { top.addColorStop(0, "#b9b2a1"); top.addColorStop(1, "#8a8372"); }
    else { top.addColorStop(0, `rgba(${rgb},0.95)`); top.addColorStop(0.65, hexAdj(rcol, -45)); top.addColorStop(1, hexAdj(rcol, -100)); }
    ell(g, 0, 0, R, ry); g.fillStyle = top; g.fill();
    // 판석 줄눈 (일반) / 문양 (그 이상)
    g.save(); ell(g, 0, 0, R, ry); g.clip();
    g.strokeStyle = rr === 0 ? "rgba(50,44,36,0.45)" : "rgba(255,255,255,0.28)"; g.lineWidth = 0.8;
    for (let i = 0; i < 8; i++) { const an = i * Math.PI / 4; g.beginPath(); g.moveTo(Math.cos(an) * R * 0.55, Math.sin(an) * ry * 0.55); g.lineTo(Math.cos(an) * R, Math.sin(an) * ry); g.stroke(); }
    ell(g, 0, 0, R * 0.55, ry * 0.55); g.stroke();
    g.restore();
    // 테두리: 희귀 이상 금테, 전설 이상 이중 금테
    ell(g, 0, 0, R, ry);
    g.strokeStyle = rr >= 2 ? "#f1cf6a" : rr === 1 ? hexAdj(rcol, 40) : "rgba(40,34,26,0.8)";
    g.lineWidth = rr >= 2 ? 2 : 1.2; g.stroke();
    if (rr >= 3) { ell(g, 0, h, R, ry); g.strokeStyle = "#c9a14a"; g.lineWidth = 1.4; g.stroke(); }
    if (rr >= 2) {
      // 앞쪽 보석 박힘
      const gem = (x, y, s2) => { g.beginPath(); g.moveTo(x, y - s2); g.lineTo(x + s2 * 0.8, y); g.lineTo(x, y + s2); g.lineTo(x - s2 * 0.8, y); g.closePath();
        g.fillStyle = rcol; g.fill(); g.strokeStyle = "#3a2410"; g.lineWidth = 0.8; g.stroke();
        g.fillStyle = "rgba(255,255,255,0.7)"; g.beginPath(); g.arc(x - s2 * 0.2, y - s2 * 0.35, s2 * 0.25, 0, Math.PI * 2); g.fill(); };
      gem(0, ry + h * 0.5, 3.2 + rr * 0.3);
      if (rr >= 3) { gem(-R * 0.72, ry * 0.7 + h * 0.5, 2.6); gem(R * 0.72, ry * 0.7 + h * 0.5, 2.6); }
    }
  }

  function drawStar(g, x, y, ro, ri) {
    g.beginPath();
    for (let i = 0; i < 10; i++) { const an = -Math.PI / 2 + i * Math.PI / 5, rad = i % 2 ? ri : ro; g.lineTo(x + Math.cos(an) * rad, y + Math.sin(an) * rad); }
    g.closePath();
  }

  function drawStarBadgeSprite(g, rr, rcol) {
    const n = rr + 1, sp = 8.2, w = n * sp + 7, hh = 11;
    const x0 = -w / 2;
    g.fillStyle = "rgba(0,0,0,0.45)"; roundRect(g, x0 + 1, -hh / 2 + 1.5, w, hh, 5); g.fill();
    const bg = g.createLinearGradient(0, -hh / 2, 0, hh / 2);
    bg.addColorStop(0, "#3b2614"); bg.addColorStop(1, "#1d120a");
    g.fillStyle = bg; roundRect(g, x0, -hh / 2, w, hh, 5); g.fill();
    g.strokeStyle = rr >= 2 ? "#e6be5a" : rr === 1 ? hexAdj(rcol, -20) : "#6f6556"; g.lineWidth = 1; roundRect(g, x0, -hh / 2, w, hh, 5); g.stroke();
    for (let i = 0; i < n; i++) {
      const x = x0 + 3.5 + sp * (i + 0.5);
      drawStar(g, x, 0.3, 4.1, 1.75);
      g.fillStyle = rcol; g.fill();
      g.strokeStyle = "rgba(20,10,4,0.85)"; g.lineWidth = 0.7; g.stroke();
      drawStar(g, x - 0.4, -0.5, 1.8, 0.8); g.fillStyle = "rgba(255,255,255,0.55)"; g.fill();
    }
  }

  // 타워 뒤쪽(받침대 + 빛기둥 + 회전 룬)
  function drawRarityBack(d, rcol, now) {
    const rr = d.rr, cell = d.cell, R = cell * 0.42, ry = R * 0.42, dy = d.B + 3;
    const rgb = hexToRgbStr(rcol);
    // 바닥 발광 (전설+)
    if (rr >= 3) {
      const pulse = 0.5 + 0.5 * Math.sin(now * 2.4);
      ctx.save(); ctx.globalCompositeOperation = "lighter"; ctx.translate(0, dy); ctx.scale(1, 0.42);
      const gr = ctx.createRadialGradient(0, 0, R * 0.6, 0, 0, R * 1.45);
      gr.addColorStop(0, `rgba(${rgb},${0.30 + 0.15 * pulse})`); gr.addColorStop(1, `rgba(${rgb},0)`);
      ctx.fillStyle = gr; ctx.beginPath(); ctx.arc(0, 0, R * 1.45, 0, Math.PI * 2); ctx.fill();
      ctx.restore();
    }
    blitSprite(getSprite(`dais|${rr}|${cell}`, cell * 0.5, (g) => drawDaisSprite(g, rr, rcol, cell)), 0, dy);
    // 회전 룬 링 (희귀+)
    if (rr >= 2) {
      ctx.save(); ctx.translate(0, dy); ctx.scale(1, 0.42); ctx.globalCompositeOperation = "lighter";
      ctx.strokeStyle = `rgba(${rgb},${0.55 + rr * 0.07})`; ctx.lineWidth = 2;
      ctx.setLineDash([6, 6]); ctx.lineDashOffset = -now * 22;
      ctx.beginPath(); ctx.arc(0, 0, R * 0.80, 0, Math.PI * 2); ctx.stroke(); ctx.setLineDash([]);
      if (rr >= 4) {
        ctx.rotate(-now * 0.6);
        for (let i = 0; i < 6; i++) {
          const an = i * Math.PI / 3; ctx.save(); ctx.translate(Math.cos(an) * R * 0.68, Math.sin(an) * R * 0.68); ctx.rotate(an);
          ctx.beginPath(); ctx.moveTo(-3, -3); ctx.lineTo(0, 3); ctx.lineTo(3, -3); ctx.moveTo(0, -4); ctx.lineTo(0, 3); ctx.stroke(); ctx.restore();
        }
      }
      ctx.restore();
    }
    // 빛기둥 (고유+)
    if (rr >= 4) {
      const pulse = 0.5 + 0.5 * Math.sin(now * 3.1);
      const top = -cell * (rr >= 5 ? 0.95 : 0.75), bw = d.W * (rr >= 5 ? 1.9 : 1.5);
      ctx.save(); ctx.globalCompositeOperation = "lighter";
      const lg = ctx.createLinearGradient(0, dy, 0, top);
      lg.addColorStop(0, `rgba(${rgb},${0.34 + 0.14 * pulse})`); lg.addColorStop(1, `rgba(${rgb},0)`);
      ctx.fillStyle = lg;
      ctx.beginPath(); ctx.moveTo(-bw, dy); ctx.lineTo(-bw * 0.55, top); ctx.lineTo(bw * 0.55, top); ctx.lineTo(bw, dy); ctx.closePath(); ctx.fill();
      ctx.restore();
    }
  }

  // 타워 앞쪽(불씨/광구/후광 + 별 배지)
  function drawRarityFront(d, rcol, now, seed) {
    const rr = d.rr, cell = d.cell, R = cell * 0.42;
    const rgb = hexToRgbStr(rcol);
    // 떠오르는 불씨 (전설+)
    if (rr >= 3 && state.vfxEnabled !== false) {
      ctx.save(); ctx.globalCompositeOperation = "lighter";
      const n = rr >= 5 ? 7 : rr >= 4 ? 5 : 4;
      for (let i = 0; i < n; i++) {
        const t = (now * 0.55 + i / n + seed * 0.013) % 1;
        const x = Math.sin(i * 2.4 + seed) * R * 0.75 + Math.sin(now * 2 + i) * 2;
        const y = d.B - t * cell * 0.62;
        const a = Math.sin(t * Math.PI) * 0.9;
        ctx.fillStyle = `rgba(${rgb},${a})`; ctx.beginPath(); ctx.arc(x, y, 1.4 + (1 - t) * 1.2, 0, Math.PI * 2); ctx.fill();
      }
      ctx.restore();
    }
    // 궤도 광구 (고유+)
    if (rr >= 4) {
      const n = rr >= 5 ? 3 : 2;
      for (let i = 0; i < n; i++) {
        const an = now * 1.8 + i * Math.PI * 2 / n;
        const x = Math.cos(an) * R * 0.95, y = d.T * 0.4 + Math.sin(an) * R * 0.32;
        if (Math.sin(an) < 0) continue; // 뒤쪽 반바퀴는 탑에 가려짐 (앞쪽만)
        ctx.save(); ctx.globalCompositeOperation = "lighter";
        const og = ctx.createRadialGradient(x, y, 0, x, y, 7);
        og.addColorStop(0, "rgba(255,255,255,0.95)"); og.addColorStop(0.35, `rgba(${rgb},0.85)`); og.addColorStop(1, `rgba(${rgb},0)`);
        ctx.fillStyle = og; ctx.beginPath(); ctx.arc(x, y, 7, 0, Math.PI * 2); ctx.fill();
        ctx.restore();
      }
    }
    // 신화: 머리 위 회전 왕관 링
    if (rr >= 5) {
      const cy = d.T - cell * (d.mage ? 0.42 : 0.2);
      ctx.save(); ctx.translate(0, cy); ctx.scale(1, 0.38); ctx.globalCompositeOperation = "lighter";
      const hue = (now * 60) % 360;
      ctx.lineWidth = 3;
      ctx.strokeStyle = `hsla(${hue},90%,72%,0.85)`;
      ctx.beginPath(); ctx.arc(0, 0, d.W * 1.05, 0, Math.PI * 2); ctx.stroke();
      ctx.rotate(now * 1.2);
      for (let i = 0; i < 6; i++) {
        const an = i * Math.PI / 3;
        ctx.fillStyle = `hsla(${(hue + i * 60) % 360},95%,75%,0.95)`;
        ctx.beginPath(); ctx.arc(Math.cos(an) * d.W * 1.05, Math.sin(an) * d.W * 1.05, 2.6, 0, Math.PI * 2); ctx.fill();
      }
      ctx.restore();
    }
    // 별 배지 (항상)
    blitSprite(getSprite(`stars|${rr}`, 34, (g) => drawStarBadgeSprite(g, rr, rcol)), 0, d.B + cell * 0.145);
  }

  function drawTowerFull(u, d, now, kick, withRunes = true) {
    const rcol = rarityColor(u.itemRarity);
    if (withRunes) drawRarityBack(d, rcol, now);
    blitSprite(getSprite(`tb|${u.type}|${d.rr}|${d.cell}`, d.cell * 0.58, (g) => drawTowerBody(g, d, rcol)), 0, 0);
    if (!d.mage) {
      ctx.save(); ctx.translate(0, d.T - 2.5);
      ctx.rotate(u.aimAngle || 0);
      drawWeapon(d.st.weapon, d.W / 20, now, kick, rcol);
      ctx.restore();
      blitSprite(getSprite(`tf|${d.rr}|${d.cell}`, d.cell * 0.58, (g) => drawTowerFront(g, d)), 0, 0);
    } else {
      drawMageOrb(u, d, now);
    }
    if (withRunes) drawRarityFront(d, rcol, now, u.animSeed ?? 0);
  }

  function drawUnits() {
    for (const [key, u] of state.units) drawUnit(u, key===state.selectedKey);
    if (state.drag&&state.drag.active&&state.drag.unit) drawUnitGhost(state.drag.unit,state.drag.x,state.drag.y);
  }

  function drawUnit(u, selected) {
    const d = towerDims(u);
    const { cell, W, B } = d;
    const key = cellKey(u.r, u.c);
    const hk = hotKindForKey(key);
    const hotMul = hotMulForKey(key);
    const now = perfNow() / 1000;

    ctx.save(); ctx.translate(snap(u.x), snap(u.y));

    if (selected) {
      ctx.save();
      ctx.strokeStyle = "rgba(255,225,140,0.95)"; ctx.lineWidth = 2.5;
      ctx.beginPath(); ctx.ellipse(0, B + 1, W * 1.75, W * 0.66, 0, 0, Math.PI * 2); ctx.stroke();
      ctx.strokeStyle = "rgba(90,55,20,0.8)"; ctx.lineWidth = 1;
      ctx.beginPath(); ctx.ellipse(0, B + 1, W * 1.95, W * 0.75, 0, 0, Math.PI * 2); ctx.stroke();
      ctx.restore();
    }

    if (u.auraOn) {
      ctx.save();
      ctx.translate(0, B + 1); ctx.scale(1, 0.42);
      ctx.strokeStyle = "rgba(120,220,120,0.7)"; ctx.lineWidth = 2; ctx.setLineDash([6, 6]); ctx.lineDashOffset = -now * 20;
      ctx.beginPath(); ctx.arc(0, 0, cell * 0.47, 0, Math.PI * 2); ctx.stroke();
      ctx.restore();
    }

    drawTowerFull(u, d, now, u.kick || 0);

    // HOT ZONE 보석 핍 (기초 앞)
    if (hk) {
      const pulse = 0.55 + 0.45 * Math.sin(now * 4.7 + (u.r * 3 + u.c));
      const pip = (px, col) => {
        ctx.fillStyle = col; ctx.beginPath(); ctx.moveTo(px, B + W * 0.38); ctx.lineTo(px + 3.5, B + W * 0.38 + 3.5); ctx.lineTo(px, B + W * 0.38 + 7); ctx.lineTo(px - 3.5, B + W * 0.38 + 3.5); ctx.closePath(); ctx.fill();
        ctx.strokeStyle = "rgba(30,18,8,0.8)"; ctx.lineWidth = 0.7; ctx.stroke();
      };
      ctx.save();
      ctx.globalAlpha = 0.75 + 0.25 * pulse;
      const base = W * 1.45;
      pip(hotMul > 1 ? base - 4 : base, hk === "ASPD" ? "#74c0fc" : "#ffd43b");
      if (hotMul > 1) pip(base + 4, "#ffffff");
      ctx.restore();
    }

    // 장전/과열 게이지 (나무 막대)
    const barW = cell * 0.56, barH = 4, bx = -barW / 2, by = -cell * 0.47;
    const bar = (p, col) => {
      ctx.save();
      ctx.fillStyle = "#2a1a0e"; roundRect(ctx, bx - 1, by - 1, barW + 2, barH + 2, 2); ctx.fill();
      ctx.fillStyle = col; roundRect(ctx, bx, by, barW * p, barH, 1.5); ctx.fill();
      ctx.strokeStyle = "#8a6a3a"; ctx.lineWidth = 0.8; roundRect(ctx, bx - 1, by - 1, barW + 2, barH + 2, 2); ctx.stroke();
      ctx.restore();
    };
    if (u.reloadT > 0 && u.reloadTime > 0) bar(clamp(1 - u.reloadT / u.reloadTime, 0, 1), "#e6be5a");
    else if (u.overheatT > 0 && u.overheatCool > 0) bar(clamp(1 - u.overheatT / u.overheatCool, 0, 1), "#e8590c");
    ctx.restore();
  }

  function drawUnitGhost(u, x, y) {
    const d = towerDims(u);
    const rangePx = (u.rangeCells || 0) * state.board.pxPerCell;
    ctx.save();
    ctx.globalAlpha = 0.55;
    ctx.translate(snap(x), snap(y));
    if (rangePx > 4) {
      ctx.beginPath(); ctx.arc(0, 0, rangePx, 0, Math.PI * 2);
      ctx.fillStyle = "rgba(255,230,150,0.10)"; ctx.fill();
      ctx.lineWidth = 2; ctx.strokeStyle = "rgba(255,220,130,0.45)"; ctx.stroke();
    }
    drawTowerFull(u, d, perfNow() / 1000, 0, false);
    ctx.restore();
  }

  // ── 적: 고블린 / 오크 기사 / 오우거 군주 ──
  function drawEnemies() { for (const en of state.enemies) drawEnemy(en); }

  function drawEnemy(en) {
    const flash = en.hitFlash;
    const isElite = en.type === ENEMY_TYPES.ELITE;
    const isBoss = en.isBoss;
    const r = en.radius;
    const now = perfNow() / 1000;
    const seed = en.animSeed ?? (en.animSeed = Math.random() * 100);
    if (en._lx !== undefined) { const dx = en.x - en._lx; if (Math.abs(dx) > 0.05) en._face = dx > 0 ? 1 : -1; }
    en._lx = en.x;
    const face = en._face || 1;

    ctx.save();
    ctx.translate(snap(en.x), snap(en.y));

    // 정예 특성 / 대장 / 치유 오라 (발밑)
    if (en.champion) {
      const pulse = 0.5 + 0.5 * Math.sin(now * 4 + seed);
      ctx.save(); ctx.translate(0, r * 0.9); ctx.scale(1, 0.4);
      const ag = ctx.createRadialGradient(0, 0, r * 0.3, 0, 0, r * 2);
      ag.addColorStop(0, `rgba(255,200,60,${0.35 + 0.2 * pulse})`); ag.addColorStop(1, "rgba(255,200,60,0)");
      ctx.fillStyle = ag; ctx.beginPath(); ctx.arc(0, 0, r * 2, 0, Math.PI * 2); ctx.fill();
      ctx.restore();
    }
    if (en.affixes && en.affixes.length) {
      en.affixes.forEach((af, i) => {
        const col = AFFIXES[af]?.color ?? "#fff";
        ctx.save(); ctx.translate(0, r * 0.92); ctx.scale(1, 0.42);
        ctx.rotate(now * (i ? -1.6 : 1.6));
        ctx.setLineDash([5, 4]); ctx.lineWidth = 2.2 / 0.42 * 0.5;
        ctx.strokeStyle = col; ctx.globalAlpha = 0.85;
        ctx.beginPath(); ctx.arc(0, 0, r * (1.15 + i * 0.25), 0, Math.PI * 2); ctx.stroke();
        ctx.restore();
      });
    }
    if (en.kind === "SHAMAN" || en.healFx > 0) {
      const hp2 = en.kind === "SHAMAN" ? 0.25 + 0.15 * Math.sin(now * 3 + seed) + (en.healFx || 0) * 0.6 : en.healFx;
      ctx.save(); ctx.globalCompositeOperation = "lighter";
      const hg = ctx.createRadialGradient(0, 0, 0, 0, 0, r * (en.kind === "SHAMAN" ? 2.4 : 1.6));
      hg.addColorStop(0, `rgba(110,255,160,${clamp(hp2, 0, 0.8)})`); hg.addColorStop(1, "rgba(110,255,160,0)");
      ctx.fillStyle = hg; ctx.beginPath(); ctx.arc(0, 0, r * 2.4, 0, Math.PI * 2); ctx.fill();
      ctx.restore();
    }

    if (isBoss) {
      const pulse = 0.5 + 0.5 * Math.sin(now * 3 + seed);
      ctx.save(); ctx.translate(0, r * 0.9); ctx.scale(1, 0.4);
      const ag = ctx.createRadialGradient(0, 0, r * 0.3, 0, 0, r * 2.2);
      ag.addColorStop(0, `rgba(140,20,30,${0.35 + 0.2 * pulse})`); ag.addColorStop(1, "rgba(140,20,30,0)");
      ctx.fillStyle = ag; ctx.beginPath(); ctx.arc(0, 0, r * 2.2, 0, Math.PI * 2); ctx.fill();
      ctx.restore();
    }

    const kindCode = { GOBLIN: "M", KNIGHT: "E", OGRE: "B", WOLF: "W", SHAMAN: "S", TREASURE: "T", RAM: "R" }[en.kind] || (isBoss ? "B" : isElite ? "E" : "M");
    const step = Math.sin(now * (kindCode === "W" ? 16 : kindCode === "R" ? 9 : isBoss ? 5 : isElite ? 8.5 : 11) + seed);
    const hop = Math.abs(step);
    const lift = hop * r * (kindCode === "R" ? 0.02 : isBoss ? 0.06 : kindCode === "W" ? 0.2 : 0.14);
    ell(ctx, 0, r * 0.92, r * (0.78 - hop * 0.1), r * 0.26); ctx.fillStyle = "rgba(0,0,0,0.35)"; ctx.fill();

    const kind = kindCode;
    const half = r * 2.5;
    const sp = getSprite(`en|${kind}|${en.color}|${r}`, half, (g) => drawEnemyBody(g, kind, r, en.color));
    ctx.save();
    ctx.translate(0, -lift); ctx.rotate(step * (kind === "R" ? 0.015 : 0.06));
    if (face < 0) ctx.scale(-1, 1);
    blitSprite(sp, 0, 0);
    if (flash > 0 && state.vfxEnabled) {
      const ws = getSprite(`enw|${kind}|${en.color}|${r}`, half, (g) => { drawEnemyBody(g, kind, r, en.color); g.globalCompositeOperation = "source-in"; g.fillStyle = "#ffffff"; g.fillRect(-half, -half, half * 2, half * 2); });
      ctx.globalAlpha = clamp(flash * 4.5, 0, 0.85);
      blitSprite(ws, 0, 0);
    }
    ctx.restore();

    ctx.restore();
    drawEnemyHp(en);
  }

  function drawEnemyBody(g, kind, r, color) {
    const OUT = "rgba(25,18,10,0.9)";
    const tunicG = (y0, y1) => { const tg = g.createLinearGradient(0, y0, 0, y1); tg.addColorStop(0, hexAdj(color, 35)); tg.addColorStop(0.5, color); tg.addColorStop(1, hexAdj(color, -80)); return tg; };
    const skinG = (cx, cy, rr, L, M, D) => { const sg = g.createRadialGradient(cx - rr * 0.35, cy - rr * 0.4, rr * 0.1, cx, cy, rr * 1.1); sg.addColorStop(0, L); sg.addColorStop(0.55, M); sg.addColorStop(1, D); return sg; };
    g.lineJoin = "round"; g.lineCap = "round";

    if (kind === "W") { // 늑대 기수
      const fur = g.createLinearGradient(0, -r * 0.2, 0, r * 0.8); fur.addColorStop(0, "#9a9187"); fur.addColorStop(1, "#4a443d");
      // 꼬리
      g.beginPath(); g.moveTo(-r * 0.85, r * 0.15); g.quadraticCurveTo(-r * 1.35, -r * 0.05, -r * 1.25, -r * 0.35); g.quadraticCurveTo(-r * 1.1, r * 0.05, -r * 0.8, r * 0.35); g.closePath();
      g.fillStyle = "#6e665c"; g.fill(); g.strokeStyle = OUT; g.lineWidth = 0.9; g.stroke();
      // 다리
      g.strokeStyle = "#3d3832"; g.lineWidth = r * 0.16;
      for (const lx of [-r * 0.6, -r * 0.35, r * 0.4, r * 0.62]) { g.beginPath(); g.moveTo(lx, r * 0.4); g.lineTo(lx + r * 0.05, r * 0.9); g.stroke(); }
      // 몸통
      ell(g, -r * 0.05, r * 0.3, r * 0.92, r * 0.38); g.fillStyle = fur; g.fill(); g.strokeStyle = OUT; g.lineWidth = 1.1; g.stroke();
      // 머리
      g.beginPath(); g.moveTo(r * 0.6, r * 0.05); g.lineTo(r * 1.0, -r * 0.35); g.lineTo(r * 1.0, -r * 0.62); g.lineTo(r * 1.12, -r * 0.4); g.lineTo(r * 1.45, -r * 0.05); g.lineTo(r * 1.15, r * 0.25); g.lineTo(r * 0.7, r * 0.45); g.closePath();
      g.fillStyle = "#857c71"; g.fill(); g.strokeStyle = OUT; g.lineWidth = 1; g.stroke();
      g.fillStyle = "#ffcf3f"; g.beginPath(); g.arc(r * 1.08, -r * 0.18, r * 0.06, 0, Math.PI * 2); g.fill();
      g.fillStyle = "#f5ecd5"; g.beginPath(); g.moveTo(r * 1.25, r * 0.08); g.lineTo(r * 1.3, r * 0.2); g.lineTo(r * 1.36, r * 0.06); g.closePath(); g.fill();
      // 안장 + 기수(작은 고블린)
      g.fillStyle = color; ell(g, -r * 0.1, r * 0.02, r * 0.42, r * 0.16); g.fill(); g.strokeStyle = OUT; g.lineWidth = 0.8; g.stroke();
      g.save(); g.translate(-r * 0.08, -r * 0.42); drawEnemyBody(g, "M", r * 0.62, color); g.restore();
      return;
    }

    if (kind === "S") { // 고블린 주술사
      // 지팡이 (뒤)
      g.strokeStyle = "#5c3a1a"; g.lineWidth = r * 0.12; g.beginPath(); g.moveTo(r * 0.65, r * 0.9); g.lineTo(r * 0.78, -r * 1.05); g.stroke();
      g.save(); g.shadowColor = "#6cff9c"; g.shadowBlur = 8;
      g.fillStyle = "#9dffc0"; g.beginPath(); g.arc(r * 0.8, -r * 1.18, r * 0.2, 0, Math.PI * 2); g.fill(); g.restore();
      g.strokeStyle = "#e6be5a"; g.lineWidth = 0.9; g.beginPath(); g.arc(r * 0.8, -r * 1.18, r * 0.26, 0.3, Math.PI * 1.3); g.stroke();
      // 로브
      g.beginPath(); g.moveTo(-r * 0.35, -r * 0.15); g.lineTo(-r * 0.68, r * 0.92); g.lineTo(r * 0.62, r * 0.92); g.lineTo(r * 0.38, -r * 0.15); g.closePath();
      g.fillStyle = tunicG(-r * 0.15, r * 0.92); g.fill(); g.strokeStyle = OUT; g.lineWidth = 1.1; g.stroke();
      g.strokeStyle = "#e6be5a"; g.lineWidth = 1; g.beginPath(); g.moveTo(-r * 0.66, r * 0.86); g.lineTo(r * 0.6, r * 0.86); g.stroke();
      g.fillStyle = "#e9dcc0"; for (const [bx, by] of [[-0.12, 0.2], [0.05, 0.32], [0.2, 0.18]]) { g.beginPath(); g.arc(r * bx, r * by, r * 0.06, 0, Math.PI * 2); g.fill(); }
      // 손
      g.beginPath(); g.arc(r * 0.66, r * 0.15, r * 0.12, 0, Math.PI * 2); g.fillStyle = "#74ad3c"; g.fill(); g.strokeStyle = OUT; g.lineWidth = 0.8; g.stroke();
      // 머리 + 두건
      for (const sx of [-1, 1]) {
        g.beginPath(); g.moveTo(r * 0.05 + sx * r * 0.36, -r * 0.5); g.lineTo(r * 0.05 + sx * r * 0.92, -r * 0.6); g.lineTo(r * 0.05 + sx * r * 0.4, -r * 0.28); g.closePath();
        g.fillStyle = "#74ad3c"; g.fill(); g.strokeStyle = OUT; g.lineWidth = 0.9; g.stroke();
      }
      ell(g, r * 0.05, -r * 0.36, r * 0.46, r * 0.42); g.fillStyle = skinG(r * 0.05, -r * 0.36, r * 0.46, "#b4dc78", "#74ad3c", "#3d6a1e"); g.fill(); g.strokeStyle = OUT; g.lineWidth = 1; g.stroke();
      g.beginPath(); g.moveTo(-r * 0.42, -r * 0.3); g.quadraticCurveTo(-r * 0.4, -r * 1.05, r * 0.15, -r * 1.12); g.quadraticCurveTo(r * 0.55, -r * 0.95, r * 0.52, -r * 0.5); g.quadraticCurveTo(r * 0.1, -r * 0.72, -r * 0.42, -r * 0.3); g.closePath();
      g.fillStyle = hexAdj(color, -40); g.fill(); g.strokeStyle = OUT; g.lineWidth = 0.9; g.stroke();
      g.save(); g.shadowColor = "#6cff9c"; g.shadowBlur = 4; g.fillStyle = "#b6ffcf";
      g.beginPath(); g.arc(r * 0.12, -r * 0.38, r * 0.06, 0, Math.PI * 2); g.arc(r * 0.36, -r * 0.38, r * 0.06, 0, Math.PI * 2); g.fill(); g.restore();
      return;
    }

    if (kind === "T") { // 보물 고블린
      // 보따리 (등 뒤)
      const sg2 = g.createRadialGradient(-r * 0.7, -r * 0.25, r * 0.1, -r * 0.55, -r * 0.05, r * 0.75);
      sg2.addColorStop(0, "#c9a06a"); sg2.addColorStop(1, "#6b4a26");
      ell(g, -r * 0.55, -r * 0.05, r * 0.68, r * 0.62); g.fillStyle = sg2; g.fill(); g.strokeStyle = OUT; g.lineWidth = 1.1; g.stroke();
      g.strokeStyle = "#4a3018"; g.lineWidth = r * 0.08; g.beginPath(); g.moveTo(-r * 0.95, -r * 0.5); g.lineTo(-r * 0.2, -r * 0.62); g.stroke();
      g.fillStyle = "#ffd43b"; g.strokeStyle = "#8a5a12"; g.lineWidth = 0.7;
      for (const [cx2, cy2] of [[-0.75, -0.62], [-0.5, -0.72], [-0.3, -0.6], [-0.6, -0.5]]) { g.beginPath(); g.arc(r * cx2, r * cy2, r * 0.12, 0, Math.PI * 2); g.fill(); g.stroke(); }
      g.save(); g.translate(r * 0.15, 0); drawEnemyBody(g, "M", r, color); g.restore();
      return;
    }

    if (kind === "R") { // 공성 망치
      const wood = (y0, y1) => { const wg = g.createLinearGradient(0, y0, 0, y1); wg.addColorStop(0, "#b07a45"); wg.addColorStop(1, "#5a3a1a"); return wg; };
      // 바퀴 (뒤)
      for (const wx of [-r * 0.75, r * 0.55]) { g.beginPath(); g.arc(wx, r * 0.72, r * 0.3, 0, Math.PI * 2); g.fillStyle = "#4a3018"; g.fill(); g.strokeStyle = OUT; g.lineWidth = 1; g.stroke(); }
      // 차체
      roundRect(g, -r * 1.15, r * 0.05, r * 2.1, r * 0.6, r * 0.08); g.fillStyle = wood(r * 0.05, r * 0.65); g.fill(); g.strokeStyle = OUT; g.lineWidth = 1.1; g.stroke();
      // 지붕 (가죽 덮개)
      g.beginPath(); g.moveTo(-r * 1.25, r * 0.08); g.lineTo(-r * 0.15, -r * 0.85); g.lineTo(r * 1.05, r * 0.08); g.closePath();
      const rg = g.createLinearGradient(0, -r * 0.85, 0, r * 0.1); rg.addColorStop(0, hexAdj(color, 30)); rg.addColorStop(1, "#3b2614");
      g.fillStyle = rg; g.fill(); g.strokeStyle = OUT; g.lineWidth = 1.1; g.stroke();
      g.strokeStyle = "rgba(30,18,8,0.6)"; g.lineWidth = 0.8;
      for (let i = 1; i < 5; i++) { const t = i / 5; g.beginPath(); g.moveTo(-r * 1.25 + t * r * 1.1, r * 0.08 - t * r * 0.93); g.lineTo(-r * 1.25 + t * r * 1.1 + r * 1.2 * (1 - t) * 0.0 + r * 0.02, r * 0.08); g.stroke(); }
      // 망치 통나무 + 쇠머리
      roundRect(g, -r * 0.3, r * 0.15, r * 1.75, r * 0.26, r * 0.12); g.fillStyle = wood(r * 0.15, r * 0.41); g.fill(); g.strokeStyle = OUT; g.lineWidth = 0.9; g.stroke();
      g.beginPath(); g.moveTo(r * 1.3, r * 0.08); g.lineTo(r * 1.62, r * 0.28); g.lineTo(r * 1.3, r * 0.48); g.closePath();
      g.fillStyle = "#9aa1ac"; g.fill(); g.strokeStyle = OUT; g.lineWidth = 0.9; g.stroke();
      // 바퀴 (앞)
      for (const wx of [-r * 0.55, r * 0.75]) {
        g.beginPath(); g.arc(wx, r * 0.78, r * 0.3, 0, Math.PI * 2); g.fillStyle = "#7a5230"; g.fill(); g.strokeStyle = OUT; g.lineWidth = 1.1; g.stroke();
        g.strokeStyle = "#3b2614"; g.lineWidth = 1;
        for (let i = 0; i < 4; i++) { const a = i * Math.PI / 4; g.beginPath(); g.moveTo(wx + Math.cos(a) * r * 0.27, r * 0.78 + Math.sin(a) * r * 0.27); g.lineTo(wx - Math.cos(a) * r * 0.27, r * 0.78 - Math.sin(a) * r * 0.27); g.stroke(); }
        g.beginPath(); g.arc(wx, r * 0.78, r * 0.07, 0, Math.PI * 2); g.fillStyle = "#9aa1ac"; g.fill();
      }
      return;
    }

    if (kind === "M") { // 고블린
      const L = "#b4dc78", M = "#74ad3c", D = "#3d6a1e";
      g.fillStyle = "#3b2a1a"; ell(g, -r * 0.26, r * 0.84, r * 0.22, r * 0.12); g.fill(); ell(g, r * 0.3, r * 0.84, r * 0.22, r * 0.12); g.fill();
      ell(g, 0, r * 0.42, r * 0.55, r * 0.45); g.fillStyle = tunicG(-r * 0.05, r * 0.9); g.fill(); g.strokeStyle = OUT; g.lineWidth = 1.1; g.stroke();
      g.fillStyle = "#5a3a1e"; g.fillRect(-r * 0.5, r * 0.46, r * 1.0, r * 0.12);
      g.fillStyle = "#e6be5a"; g.fillRect(-r * 0.07, r * 0.45, r * 0.14, r * 0.14);
      // 몽둥이
      g.strokeStyle = "#6b4220"; g.lineWidth = r * 0.16; g.beginPath(); g.moveTo(r * 0.45, r * 0.5); g.lineTo(r * 0.92, -r * 0.1); g.stroke();
      ell(g, r * 0.96, -r * 0.18, r * 0.17, r * 0.2); g.fillStyle = "#7a4f28"; g.fill(); g.strokeStyle = OUT; g.lineWidth = 0.8; g.stroke();
      g.beginPath(); g.arc(r * 0.46, r * 0.48, r * 0.13, 0, Math.PI * 2); g.fillStyle = M; g.fill(); g.stroke();
      // 귀
      for (const sx of [-1, 1]) {
        g.beginPath(); g.moveTo(r * 0.05 + sx * r * 0.42, -r * 0.5); g.lineTo(r * 0.05 + sx * r * 1.05, -r * 0.62); g.lineTo(r * 0.05 + sx * r * 0.45, -r * 0.24); g.closePath();
        g.fillStyle = M; g.fill(); g.strokeStyle = OUT; g.lineWidth = 0.9; g.stroke();
        g.beginPath(); g.moveTo(r * 0.05 + sx * r * 0.5, -r * 0.45); g.lineTo(r * 0.05 + sx * r * 0.85, -r * 0.56); g.lineTo(r * 0.05 + sx * r * 0.5, -r * 0.32); g.closePath(); g.fillStyle = "#c58a8a"; g.fill();
      }
      // 머리
      ell(g, r * 0.05, -r * 0.36, r * 0.52, r * 0.46); g.fillStyle = skinG(r * 0.05, -r * 0.36, r * 0.5, L, M, D); g.fill(); g.strokeStyle = OUT; g.lineWidth = 1.1; g.stroke();
      // 눈
      for (const ex of [r * 0.1, r * 0.4]) {
        ell(g, ex, -r * 0.42, r * 0.12, r * 0.1); g.fillStyle = "#ffe066"; g.fill();
        g.fillStyle = "#1a0d05"; g.beginPath(); g.arc(ex + r * 0.04, -r * 0.41, r * 0.05, 0, Math.PI * 2); g.fill();
      }
      g.strokeStyle = D; g.lineWidth = r * 0.07; g.beginPath(); g.moveTo(r * 0.0, -r * 0.6); g.lineTo(r * 0.2, -r * 0.53); g.moveTo(r * 0.3, -r * 0.53); g.lineTo(r * 0.52, -r * 0.6); g.stroke();
      ell(g, r * 0.5, -r * 0.27, r * 0.1, r * 0.08); g.fillStyle = D; g.fill();
      g.strokeStyle = "#2a1205"; g.lineWidth = r * 0.06; g.beginPath(); g.moveTo(r * 0.02, -r * 0.13); g.quadraticCurveTo(r * 0.22, -r * 0.05, r * 0.42, -r * 0.14); g.stroke();
      g.fillStyle = "#fff"; g.beginPath(); g.moveTo(r * 0.12, -r * 0.11); g.lineTo(r * 0.18, -r * 0.11); g.lineTo(r * 0.15, -r * 0.03); g.closePath(); g.fill();
      return;
    }

    if (kind === "E") { // 오크 기사
      const L = "#a6b585", M = "#6f8050", D = "#3c4a28";
      // 창 (뒤)
      g.strokeStyle = "#5c3a1a"; g.lineWidth = r * 0.12; g.beginPath(); g.moveTo(-r * 0.55, r * 0.7); g.lineTo(-r * 0.2, -r * 1.35); g.stroke();
      g.fillStyle = "#d8dce2"; g.beginPath(); g.moveTo(-r * 0.15, -r * 1.65); g.lineTo(-r * 0.05, -r * 1.3); g.lineTo(-r * 0.32, -r * 1.33); g.closePath(); g.fill(); g.strokeStyle = OUT; g.lineWidth = 0.7; g.stroke();
      // 망토
      g.beginPath(); g.moveTo(-r * 0.5, -r * 0.1); g.lineTo(-r * 0.78, r * 0.85); g.lineTo(r * 0.3, r * 0.85); g.lineTo(r * 0.2, -r * 0.1); g.closePath();
      g.fillStyle = hexAdj(color, -55); g.fill(); g.strokeStyle = OUT; g.lineWidth = 0.9; g.stroke();
      // 다리/부츠
      g.fillStyle = "#4a4d55"; ell(g, -r * 0.25, r * 0.86, r * 0.22, r * 0.12); g.fill(); ell(g, r * 0.28, r * 0.86, r * 0.22, r * 0.12); g.fill();
      // 갑옷 몸통
      const ag = g.createLinearGradient(-r * 0.6, 0, r * 0.6, 0); ag.addColorStop(0, "#eef0f4"); ag.addColorStop(0.5, "#9aa1ac"); ag.addColorStop(1, "#4a505a");
      ell(g, 0, r * 0.38, r * 0.6, r * 0.5); g.fillStyle = ag; g.fill(); g.strokeStyle = OUT; g.lineWidth = 1.1; g.stroke();
      g.fillStyle = color; g.fillRect(-r * 0.14, -r * 0.05, r * 0.28, r * 0.85);
      g.strokeStyle = "rgba(255,255,255,0.4)"; g.lineWidth = 0.6; g.strokeRect(-r * 0.14, -r * 0.05, r * 0.28, r * 0.85);
      // 투구
      const hg = g.createRadialGradient(-r * 0.15, -r * 0.6, r * 0.05, 0, -r * 0.38, r * 0.55); hg.addColorStop(0, "#ffffff"); hg.addColorStop(0.4, "#a9b0bb"); hg.addColorStop(1, "#454b55");
      ell(g, r * 0.05, -r * 0.4, r * 0.5, r * 0.47); g.fillStyle = hg; g.fill(); g.strokeStyle = OUT; g.lineWidth = 1.1; g.stroke();
      // 뿔
      for (const sx of [-1, 1]) {
        g.beginPath(); g.moveTo(r * 0.05 + sx * r * 0.38, -r * 0.62); g.quadraticCurveTo(r * 0.05 + sx * r * 0.8, -r * 0.75, r * 0.05 + sx * r * 0.72, -r * 1.12); g.quadraticCurveTo(r * 0.05 + sx * r * 0.62, -r * 0.82, r * 0.05 + sx * r * 0.22, -r * 0.78); g.closePath();
        g.fillStyle = "#e9dcc0"; g.fill(); g.strokeStyle = OUT; g.lineWidth = 0.7; g.stroke();
      }
      // 얼굴 (턱 + 엄니)
      ell(g, r * 0.22, -r * 0.2, r * 0.3, r * 0.17); g.fillStyle = skinG(r * 0.22, -r * 0.2, r * 0.3, L, M, D); g.fill(); g.strokeStyle = OUT; g.lineWidth = 0.8; g.stroke();
      g.fillStyle = "#f5ecd5";
      for (const tx of [r * 0.08, r * 0.36]) { g.beginPath(); g.moveTo(tx - r * 0.05, -r * 0.14); g.lineTo(tx + r * 0.05, -r * 0.14); g.lineTo(tx, -r * 0.32); g.closePath(); g.fill(); }
      // 바이저 + 붉은 눈
      g.fillStyle = "#1a1a20"; roundRect(g, -r * 0.08, -r * 0.5, r * 0.58, r * 0.11, r * 0.04); g.fill();
      g.save(); g.shadowColor = "#ff3b3b"; g.shadowBlur = 4; g.fillStyle = "#ff5a5a";
      g.beginPath(); g.arc(r * 0.1, -r * 0.445, r * 0.045, 0, Math.PI * 2); g.arc(r * 0.34, -r * 0.445, r * 0.045, 0, Math.PI * 2); g.fill(); g.restore();
      // 방패 (앞)
      const sx = r * 0.55, sy = r * 0.32, sw = r * 0.52, sh = r * 0.78;
      g.beginPath(); g.moveTo(sx - sw / 2, sy - sh / 2); g.lineTo(sx + sw / 2, sy - sh / 2); g.lineTo(sx + sw / 2, sy); g.quadraticCurveTo(sx + sw / 2, sy + sh * 0.35, sx, sy + sh / 2); g.quadraticCurveTo(sx - sw / 2, sy + sh * 0.35, sx - sw / 2, sy); g.closePath();
      g.fillStyle = tunicG(sy - sh / 2, sy + sh / 2); g.fill();
      g.strokeStyle = "#c9ced6"; g.lineWidth = r * 0.08; g.stroke();
      g.strokeStyle = OUT; g.lineWidth = 0.6; g.stroke();
      g.strokeStyle = "rgba(255,255,255,0.85)"; g.lineWidth = r * 0.07; g.beginPath(); g.moveTo(sx - sw * 0.28, sy - sh * 0.15); g.lineTo(sx, sy + sh * 0.12); g.lineTo(sx + sw * 0.28, sy - sh * 0.15); g.stroke();
      return;
    }

    // B: 오우거 군주
    const L = "#c3cd8a", M = "#8c9a56", D = "#4b5628";
    // 망토
    g.beginPath(); g.moveTo(-r * 0.55, -r * 0.25); g.quadraticCurveTo(-r * 1.15, r * 0.5, -r * 0.95, r * 0.95); g.lineTo(r * 0.4, r * 0.95); g.lineTo(r * 0.4, -r * 0.25); g.closePath();
    const cg = g.createLinearGradient(-r, 0, r * 0.4, 0); cg.addColorStop(0, hexAdj(color, -90)); cg.addColorStop(1, hexAdj(color, -20));
    g.fillStyle = cg; g.fill(); g.strokeStyle = OUT; g.lineWidth = 1.2; g.stroke();
    g.strokeStyle = "#e6be5a"; g.lineWidth = 1; g.beginPath(); g.moveTo(-r * 0.95, r * 0.93); g.lineTo(r * 0.4, r * 0.93); g.stroke();
    // 다리
    g.fillStyle = M; g.strokeStyle = OUT; g.lineWidth = 1;
    for (const lx of [-r * 0.3, r * 0.3]) { roundRect(g, lx - r * 0.17, r * 0.45, r * 0.34, r * 0.42, r * 0.1); g.fill(); g.stroke(); }
    g.fillStyle = "#3b2a1a"; ell(g, -r * 0.3, r * 0.9, r * 0.24, r * 0.11); g.fill(); ell(g, r * 0.32, r * 0.9, r * 0.24, r * 0.11); g.fill();
    // 몸통 (배)
    ell(g, 0, r * 0.18, r * 0.72, r * 0.58); g.fillStyle = skinG(0, r * 0.18, r * 0.7, L, M, D); g.fill(); g.strokeStyle = OUT; g.lineWidth = 1.3; g.stroke();
    // 가죽 끈 + 허리띠
    g.strokeStyle = "#5a3a1e"; g.lineWidth = r * 0.11; g.beginPath(); g.moveTo(-r * 0.5, -r * 0.2); g.lineTo(r * 0.45, r * 0.45); g.stroke();
    g.fillStyle = "#6b4220"; g.fillRect(-r * 0.7, r * 0.42, r * 1.4, r * 0.16);
    g.fillStyle = "#e6be5a"; roundRect(g, -r * 0.12, r * 0.4, r * 0.24, r * 0.2, r * 0.04); g.fill();
    g.fillStyle = "#7a5a3a"; g.beginPath(); g.moveTo(-r * 0.45, r * 0.58); g.lineTo(r * 0.45, r * 0.58); g.lineTo(r * 0.25, r * 0.85); g.lineTo(-r * 0.25, r * 0.85); g.closePath(); g.fill(); g.strokeStyle = OUT; g.lineWidth = 0.8; g.stroke();
    // 어깨 갑옷
    for (const sx of [-1, 1]) {
      ell(g, sx * r * 0.55, -r * 0.18, r * 0.26, r * 0.2);
      const pg = g.createLinearGradient(0, -r * 0.38, 0, 0); pg.addColorStop(0, "#c9ced6"); pg.addColorStop(1, "#4a505a");
      g.fillStyle = pg; g.fill(); g.strokeStyle = OUT; g.lineWidth = 0.9; g.stroke();
      g.fillStyle = "#e9e4da"; g.beginPath(); g.moveTo(sx * r * 0.48, -r * 0.34); g.lineTo(sx * r * 0.56, -r * 0.6); g.lineTo(sx * r * 0.64, -r * 0.33); g.closePath(); g.fill(); g.stroke();
    }
    // 가시 곤봉 (앞 손)
    g.save(); g.translate(r * 0.72, r * 0.35); g.rotate(-0.75);
    const clubG = g.createLinearGradient(0, -r * 0.2, 0, r * 0.2); clubG.addColorStop(0, "#9a6a3a"); clubG.addColorStop(1, "#4a2e16");
    g.fillStyle = clubG; g.beginPath(); g.moveTo(0, -r * 0.08); g.lineTo(r * 0.9, -r * 0.2); g.quadraticCurveTo(r * 1.15, 0, r * 0.9, r * 0.2); g.lineTo(0, r * 0.08); g.closePath(); g.fill(); g.strokeStyle = OUT; g.lineWidth = 1; g.stroke();
    g.fillStyle = "#d8dce2";
    for (const [sx2, sy2, a] of [[0.55, -0.15, -1.6], [0.8, -0.2, -1.4], [1.0, -0.08, -0.6], [1.0, 0.1, 0.6], [0.8, 0.2, 1.4], [0.55, 0.15, 1.6]]) {
      g.save(); g.translate(r * sx2, r * sy2); g.rotate(a); g.beginPath(); g.moveTo(-r * 0.05, 0); g.lineTo(r * 0.05, 0); g.lineTo(0, -r * 0.14); g.closePath(); g.fill(); g.restore();
    }
    g.restore();
    g.beginPath(); g.arc(r * 0.68, r * 0.38, r * 0.15, 0, Math.PI * 2); g.fillStyle = M; g.fill(); g.strokeStyle = OUT; g.lineWidth = 0.9; g.stroke();
    // 머리
    ell(g, r * 0.08, -r * 0.5, r * 0.4, r * 0.36); g.fillStyle = skinG(r * 0.08, -r * 0.5, r * 0.4, L, M, D); g.fill(); g.strokeStyle = OUT; g.lineWidth = 1.2; g.stroke();
    ell(g, r * 0.12, -r * 0.3, r * 0.3, r * 0.14); g.fillStyle = M; g.fill(); g.strokeStyle = OUT; g.lineWidth = 0.8; g.stroke();
    g.fillStyle = "#f5ecd5";
    for (const tx of [-r * 0.04, r * 0.28]) { g.beginPath(); g.moveTo(tx - r * 0.05, -r * 0.27); g.lineTo(tx + r * 0.05, -r * 0.27); g.lineTo(tx, -r * 0.45); g.closePath(); g.fill(); }
    g.strokeStyle = D; g.lineWidth = r * 0.08; g.beginPath(); g.moveTo(-r * 0.12, -r * 0.66); g.lineTo(r * 0.06, -r * 0.58); g.moveTo(r * 0.16, -r * 0.58); g.lineTo(r * 0.34, -r * 0.66); g.stroke();
    g.save(); g.shadowColor = "#ff2a2a"; g.shadowBlur = 5; g.fillStyle = "#ff4d3d";
    g.beginPath(); g.arc(-r * 0.03, -r * 0.52, r * 0.055, 0, Math.PI * 2); g.arc(r * 0.24, -r * 0.52, r * 0.055, 0, Math.PI * 2); g.fill(); g.restore();
    // 왕관
    const cy = -r * 0.8, cw = r * 0.3;
    g.beginPath(); g.moveTo(r * 0.08 - cw, cy + r * 0.04); g.lineTo(r * 0.08 - cw, cy - r * 0.2); g.lineTo(r * 0.08 - cw * 0.5, cy - r * 0.08); g.lineTo(r * 0.08, cy - r * 0.28); g.lineTo(r * 0.08 + cw * 0.5, cy - r * 0.08); g.lineTo(r * 0.08 + cw, cy - r * 0.2); g.lineTo(r * 0.08 + cw, cy + r * 0.04); g.closePath();
    const crg = g.createLinearGradient(0, cy - r * 0.28, 0, cy); crg.addColorStop(0, "#fff1a8"); crg.addColorStop(1, "#b8860b");
    g.fillStyle = crg; g.fill(); g.strokeStyle = "#5c3d06"; g.lineWidth = 0.8; g.stroke();
    g.fillStyle = "#e03131"; g.beginPath(); g.arc(r * 0.08, cy - r * 0.06, r * 0.05, 0, Math.PI * 2); g.fill();
  }

  function drawEnemyHp(en) {
    const isElite = en.type === ENEMY_TYPES.ELITE;
    const r = en.radius;
    const barW = en.isBoss ? 62 : isElite ? 32 : 26;
    const barH = en.isBoss ? 6 : 4;
    const x = en.x - barW / 2;
    const y = en.y - (en.isBoss ? r * 1.35 + 10 : isElite ? r * 1.25 + 8 : r * 1.05 + 7);
    const hpPct = clamp(en.hp / en.maxHp, 0, 1);

    ctx.save();
    ctx.fillStyle = "#1c1209"; roundRect(ctx, x - 1.5, y - 1.5, barW + 3, barH + 3, 2); ctx.fill();
    const hpColor = en.isBoss ? "#c2255c" : hpPct > 0.55 ? "#5fa33a" : hpPct > 0.28 ? "#e0a526" : "#d6332a";
    const hg = ctx.createLinearGradient(0, y, 0, y + barH);
    hg.addColorStop(0, hexAdj(hpColor, 45)); hg.addColorStop(1, hpColor);
    ctx.fillStyle = hg; ctx.fillRect(x, y, barW * hpPct, barH);
    ctx.strokeStyle = en.isBoss ? "#e6be5a" : "#6b4a26"; ctx.lineWidth = en.isBoss ? 1.3 : 0.9;
    roundRect(ctx, x - 1.5, y - 1.5, barW + 3, barH + 3, 2); ctx.stroke();
    if (en.affixes && en.affixes.length) {
      en.affixes.forEach((af, i) => {
        ctx.beginPath(); ctx.arc(x - 6 - i * 7, y + barH / 2, 2.8, 0, Math.PI * 2);
        ctx.fillStyle = AFFIXES[af]?.color ?? "#fff"; ctx.fill(); ctx.strokeStyle = "#1c1209"; ctx.lineWidth = 1; ctx.stroke();
      });
    }
    if (en.champion) { ctx.strokeStyle = "#ffd43b"; ctx.lineWidth = 1.2; roundRect(ctx, x - 1.5, y - 1.5, barW + 3, barH + 3, 2); ctx.stroke(); }
    if (en.isBoss) { // 보스 명패
      ctx.fillStyle = "#e6be5a"; ctx.beginPath(); ctx.moveTo(x - 5, y + barH / 2); ctx.lineTo(x - 1, y - 2); ctx.lineTo(x - 1, y + barH + 2); ctx.closePath(); ctx.fill();
      ctx.beginPath(); ctx.moveTo(x + barW + 5, y + barH / 2); ctx.lineTo(x + barW + 1, y - 2); ctx.lineTo(x + barW + 1, y + barH + 2); ctx.closePath(); ctx.fill();
    }
    if (en.armor > 0 && (en.isBoss || isElite)) {
      ctx.font = `700 ${en.isBoss ? 9 : 8}px ${SERIF}`; ctx.textAlign = "center"; ctx.textBaseline = "bottom";
      ctx.lineWidth = 2.5; ctx.strokeStyle = "rgba(20,12,6,0.85)"; ctx.fillStyle = "#e9dcc0";
      const t = `🛡${en.armor.toFixed(1)}`;
      ctx.strokeText(t, en.x, y - 2); ctx.fillText(t, en.x, y - 2);
    }
    ctx.restore();
  }

  function drawEffects() {
    const vfx=state.vfxEnabled?VFX_INTENSITY_BASE:0;
    if (vfx>0) {
      ctx.save();
      for (const b of state.beams) {
        const prog = b.prog ?? 0;
        const fade = clamp(b.t / (b.dur * 0.35 || 0.07), 0, 1);
        const px = b.x1 + (b.x2 - b.x1) * prog;
        const py = b.y1 + (b.y2 - b.y1) * prog;
        const thick = b.thick ?? 3;
        const ang = Math.atan2(b.y2 - b.y1, b.x2 - b.x1);
        ctx.save(); ctx.globalAlpha = fade * vfx;
        ctx.lineCap = "round"; ctx.lineJoin = "round";

        if (b.type === "TESLA") {
          // 번개 마법
          ctx.globalCompositeOperation = "lighter";
          const zz = b.zigzag || [];
          const dx = px - b.x1, dy = py - b.y1, len = Math.hypot(dx, dy);
          const nx = len > 0 ? -dy / len : 0, ny = len > 0 ? dx / len : 0;
          const bolt = () => { ctx.beginPath(); ctx.moveTo(b.x1, b.y1); for (let i = 0; i < zz.length; i++) { const t = (i + 1) / (zz.length + 1); ctx.lineTo(b.x1 + dx * t + nx * zz[i], b.y1 + dy * t + ny * zz[i]); } ctx.lineTo(px, py); ctx.stroke(); };
          ctx.strokeStyle = "rgba(170,140,255,0.35)"; ctx.lineWidth = thick * 3.2; bolt();
          ctx.strokeStyle = "rgba(255,240,170,0.95)"; ctx.lineWidth = thick * 1.0; bolt();
          ctx.strokeStyle = "#ffffff"; ctx.lineWidth = 0.9; bolt();
        } else if (b.type === "MORTAR" || b.type === "CANNON") {
          // 포탄/투석: 포물선 + 연기 꼬리
          const mx = (b.x1 + b.x2) / 2;
          const my = (b.y1 + b.y2) / 2 - Math.hypot(b.x2 - b.x1, b.y2 - b.y1) * (b.type === "MORTAR" ? 0.45 : 0.25);
          const qp = (t) => ({ x: (1-t)*(1-t)*b.x1 + 2*(1-t)*t*mx + t*t*b.x2, y: (1-t)*(1-t)*b.y1 + 2*(1-t)*t*my + t*t*b.y2 });
          for (let i = 1; i <= 5; i++) {
            const t = Math.max(0, prog - i * 0.045); const q = qp(t);
            ctx.globalAlpha = fade * vfx * (0.40 - i * 0.06);
            ctx.fillStyle = "#cfc8bb"; ctx.beginPath(); ctx.arc(q.x, q.y, 2 + i * 0.9, 0, Math.PI * 2); ctx.fill();
          }
          ctx.globalAlpha = fade * vfx;
          const q = qp(prog);
          const rr = b.type === "MORTAR" ? thick * 1.2 + 2.5 : thick * 1.0 + 2;
          ctx.fillStyle = "rgba(0,0,0,0.25)"; ctx.beginPath(); ctx.ellipse(px, py + 3, rr, rr * 0.4, 0, 0, Math.PI * 2); ctx.fill();
          const bg = ctx.createRadialGradient(q.x - rr * 0.35, q.y - rr * 0.35, 0.3, q.x, q.y, rr);
          if (b.type === "MORTAR") { bg.addColorStop(0, "#d9d3c4"); bg.addColorStop(1, "#5f594d"); }
          else { bg.addColorStop(0, "#8a8f99"); bg.addColorStop(1, "#16181c"); }
          ctx.fillStyle = bg; ctx.beginPath(); ctx.arc(q.x, q.y, rr, 0, Math.PI * 2); ctx.fill();
          ctx.strokeStyle = "rgba(0,0,0,0.6)"; ctx.lineWidth = 0.7; ctx.stroke();
        } else if (b.type === "FROST") {
          // 얼음 창
          ctx.globalCompositeOperation = "lighter";
          const tx = b.x1 + (b.x2 - b.x1) * Math.max(0, prog - 0.3), ty = b.y1 + (b.y2 - b.y1) * Math.max(0, prog - 0.3);
          const grad = ctx.createLinearGradient(tx, ty, px, py);
          grad.addColorStop(0, "rgba(140,210,255,0)"); grad.addColorStop(1, "rgba(180,235,255,0.8)");
          ctx.strokeStyle = grad; ctx.lineWidth = thick * 1.4; ctx.beginPath(); ctx.moveTo(tx, ty); ctx.lineTo(px, py); ctx.stroke();
          ctx.globalCompositeOperation = "source-over";
          ctx.translate(px, py); ctx.rotate(ang);
          ctx.fillStyle = "#e3f8ff"; ctx.strokeStyle = "#4dabf7"; ctx.lineWidth = 0.8;
          ctx.beginPath(); ctx.moveTo(thick * 2.6, 0); ctx.lineTo(0, -thick * 1.0); ctx.lineTo(-thick * 1.6, 0); ctx.lineTo(0, thick * 1.0); ctx.closePath(); ctx.fill(); ctx.stroke();
        } else if (b.type === "PINBALL") {
          // 비전 구체
          ctx.globalCompositeOperation = "lighter";
          const gr = ctx.createRadialGradient(px, py, 0, px, py, thick * 3.5);
          gr.addColorStop(0, "rgba(220,255,255,0.95)"); gr.addColorStop(0.35, "rgba(80,230,255,0.7)"); gr.addColorStop(1, "rgba(80,230,255,0)");
          ctx.fillStyle = gr; ctx.beginPath(); ctx.arc(px, py, thick * 3.5, 0, Math.PI * 2); ctx.fill();
        } else if (b.type === "BERSERKER" || b.type === "EXECUTIONER") {
          // 회전하는 투척 도끼
          ctx.translate(px, py); ctx.rotate(prog * 14);
          const sz = b.type === "EXECUTIONER" ? 1.25 : 1.0;
          ctx.scale(sz, sz);
          ctx.strokeStyle = "#6b4220"; ctx.lineWidth = 1.8; ctx.beginPath(); ctx.moveTo(-6, 0); ctx.lineTo(6, 0); ctx.stroke();
          ctx.fillStyle = "#d8dce2"; ctx.beginPath(); ctx.moveTo(3, -1); ctx.quadraticCurveTo(5, -6, 9, -5); ctx.quadraticCurveTo(7.5, 0, 9, 5); ctx.quadraticCurveTo(5, 6, 3, 1); ctx.closePath(); ctx.fill();
          ctx.strokeStyle = "rgba(30,30,35,0.8)"; ctx.lineWidth = 0.6; ctx.stroke();
        } else {
          // 화살 / 석궁 볼트
          const big = b.type === "GIANTSLAYER";
          const L = big ? 20 : b.type === "SNIPER" ? 15 : 12;
          if (b.type) {
            const tx = b.x1 + (b.x2 - b.x1) * Math.max(0, prog - 0.22), ty = b.y1 + (b.y2 - b.y1) * Math.max(0, prog - 0.22);
            const sg = ctx.createLinearGradient(tx, ty, px, py);
            sg.addColorStop(0, "rgba(255,250,230,0)"); sg.addColorStop(1, "rgba(255,250,230,0.35)");
            ctx.strokeStyle = sg; ctx.lineWidth = 1.2; ctx.beginPath(); ctx.moveTo(tx, ty); ctx.lineTo(px, py); ctx.stroke();
            ctx.translate(px, py); ctx.rotate(ang);
            ctx.strokeStyle = "#8a5a2b"; ctx.lineWidth = big ? 2.4 : 1.4; ctx.beginPath(); ctx.moveTo(-L, 0); ctx.lineTo(0, 0); ctx.stroke();
            ctx.fillStyle = "#d8dce2"; ctx.beginPath(); ctx.moveTo(big ? 6 : 4, 0); ctx.lineTo(0, big ? -3 : -2); ctx.lineTo(0, big ? 3 : 2); ctx.closePath(); ctx.fill();
            ctx.strokeStyle = "rgba(30,30,35,0.7)"; ctx.lineWidth = 0.5; ctx.stroke();
            ctx.fillStyle = b.color;
            ctx.beginPath(); ctx.moveTo(-L, 0); ctx.lineTo(-L - 3, -2.6); ctx.lineTo(-L + 3, 0); ctx.lineTo(-L - 3, 2.6); ctx.closePath(); ctx.fill();
          } else {
            // 도탄 궤적
            ctx.strokeStyle = "rgba(255,245,210,0.75)"; ctx.lineWidth = 1.2;
            ctx.beginPath(); ctx.moveTo(b.x1 + (b.x2 - b.x1) * Math.max(0, prog - 0.3), b.y1 + (b.y2 - b.y1) * Math.max(0, prog - 0.3)); ctx.lineTo(px, py); ctx.stroke();
          }
        }

        // 착탄
        if (prog > 0.82) {
          const flashA = (prog - 0.82) / 0.18;
          ctx.restore(); ctx.save();
          ctx.globalAlpha = flashA * 0.6 * vfx;
          const magic = b.type === "TESLA" || b.type === "FROST" || b.type === "PINBALL";
          if (magic) { ctx.globalCompositeOperation = "lighter"; ctx.fillStyle = b.type === "FROST" ? "#a5e8ff" : b.type === "TESLA" ? "#fff3a0" : "#66f0ff"; }
          else ctx.fillStyle = (b.type === "MORTAR" || b.type === "CANNON") ? "#d9c9a8" : "#fff3d6";
          ctx.beginPath(); ctx.arc(b.x2, b.y2, thick * (2.2 + flashA * 2.2), 0, Math.PI * 2); ctx.fill();
        }
        ctx.restore();
      }
      // ── 임팩트 스타버스트 (중세 검격/충격 — 확장 없이 번쩍 후 소멸) ──
      for (const r of state.rings) {
        const a    = clamp(r.t / (r.life || 0.22), 0, 1);
        const ease = a * a;                         // 빠른 등장, 급격한 소멸
        const scale = 0.60 + 0.40 * a;             // 등장 시 약간 수축하며 사라짐
        const outerR = r.r * scale;
        const innerR = outerR * (r.innerRatio ?? 0.38);
        const spikes = r.spikes ?? 6;
        const rot    = -Math.PI / 2;               // 12시 방향 기준

        ctx.save();
        ctx.translate(r.x, r.y);
        ctx.shadowColor = r.color;

        // ① 내부 채움 (밝게 터지는 느낌)
        ctx.beginPath();
        for (let i = 0; i < spikes * 2; i++) {
          const ang = rot + (i / (spikes * 2)) * Math.PI * 2;
          const rad = i % 2 === 0 ? outerR : innerR;
          i === 0 ? ctx.moveTo(Math.cos(ang)*rad, Math.sin(ang)*rad)
                  : ctx.lineTo(Math.cos(ang)*rad, Math.sin(ang)*rad);
        }
        ctx.closePath();
        ctx.globalAlpha = ease * 0.38 * vfx;
        ctx.fillStyle = r.color;
        ctx.shadowBlur = (r.crit ? 20 : 12) * vfx;
        ctx.fill();

        // ② 아웃라인 (선명한 윤곽)
        ctx.beginPath();
        for (let i = 0; i < spikes * 2; i++) {
          const ang = rot + (i / (spikes * 2)) * Math.PI * 2;
          const rad = i % 2 === 0 ? outerR : innerR;
          i === 0 ? ctx.moveTo(Math.cos(ang)*rad, Math.sin(ang)*rad)
                  : ctx.lineTo(Math.cos(ang)*rad, Math.sin(ang)*rad);
        }
        ctx.closePath();
        ctx.strokeStyle = r.color;
        ctx.lineWidth = r.lw ?? 1.8;
        ctx.globalAlpha = ease * vfx;
        ctx.shadowBlur = (r.crit ? 14 : 8) * vfx;
        ctx.stroke();

        // ③ 중심 하이라이트 (타격 지점 빛 터짐)
        ctx.globalAlpha = ease * 0.75 * vfx;
        ctx.fillStyle = "rgba(255,255,220,0.90)";
        ctx.shadowBlur = (r.crit ? 18 : 10) * vfx;
        ctx.shadowColor = "rgba(255,255,200,0.80)";
        ctx.beginPath(); ctx.arc(0, 0, outerR * (r.crit ? 0.26 : 0.22), 0, Math.PI * 2); ctx.fill();

        ctx.restore();
      }

      // ── 퍼프 파티클: spark=true → 속도 방향 늘어난 불꽃 선 ──
      for (const p of state.puffs) {
        const a = clamp(p.t / (p.life || 0.65), 0, 1);
        ctx.save();
        ctx.globalCompositeOperation = p.spark ? "lighter" : "source-over";
        ctx.globalAlpha = a * a * 0.95 * vfx;
        ctx.fillStyle = p.color;
        ctx.strokeStyle = p.color;
        ctx.shadowColor = p.color;
        ctx.shadowBlur = 8 * vfx;
        if (p.spark) {
          // 속도 방향으로 늘어난 금속 스파크 선
          const spd = Math.hypot(p.vx, p.vy);
          const len = Math.max(4, spd * 0.055);
          ctx.lineWidth = p.r * 0.85;
          ctx.lineCap = "round";
          ctx.beginPath();
          const nx = spd > 0 ? p.vx / spd : 0, ny = spd > 0 ? p.vy / spd : 0;
          ctx.moveTo(p.x - nx * len, p.y - ny * len);
          ctx.lineTo(p.x + nx * len * 0.4, p.y + ny * len * 0.4);
          ctx.stroke();
          // 스파크 선두 밝은 점
          ctx.globalAlpha = a * 0.90 * vfx;
          ctx.shadowBlur = 14 * vfx;
          ctx.fillStyle = "rgba(255,255,200,0.90)";
          ctx.beginPath(); ctx.arc(p.x, p.y, p.r * 0.55, 0, Math.PI * 2); ctx.fill();
        } else {
          ctx.beginPath(); ctx.arc(p.x, p.y, p.r, 0, Math.PI * 2); ctx.fill();
        }
        ctx.restore();
      }

      // ── ×자 임팩트 슬래시 마크 (크릿 / 캐논 타격) ──
      for (const s of state.slashes) {
        const a = clamp(s.t / s.life, 0, 1);
        const sz = s.size * (0.40 + 0.60 * a); // 등장→빠르게 수축
        ctx.save();
        ctx.globalAlpha = a * vfx;
        ctx.strokeStyle = s.color;
        ctx.lineWidth = 2.2 + a * 1.2;
        ctx.lineCap = "round";
        ctx.shadowColor = s.color;
        ctx.shadowBlur = 14 * vfx;
        ctx.translate(s.x, s.y);
        ctx.rotate(s.rot);
        // × 두 획
        ctx.beginPath(); ctx.moveTo(-sz, -sz); ctx.lineTo(sz, sz); ctx.stroke();
        ctx.beginPath(); ctx.moveTo(sz, -sz); ctx.lineTo(-sz, sz); ctx.stroke();
        // 흰색 중심 하이라이트
        ctx.strokeStyle = "rgba(255,255,255,0.60)";
        ctx.lineWidth = 1.0;
        ctx.shadowBlur = 0;
        ctx.beginPath(); ctx.moveTo(-sz*0.35,-sz*0.35); ctx.lineTo(sz*0.35,sz*0.35); ctx.stroke();
        ctx.beginPath(); ctx.moveTo(sz*0.35,-sz*0.35); ctx.lineTo(-sz*0.35,sz*0.35); ctx.stroke();
        ctx.restore();
      }
      ctx.restore();
    }
    for (const f of state.floaters) {
      const life=f.life||0.85; const a=clamp(f.t/life,0,1); const p=clamp((life-f.t)/life,0,1);
      const popDur=0.12; const popT=clamp((life-f.t)/popDur,0,1); const popScale=1+(1-popT)*(f.crit?0.60:0.25);
      let dx=0,dy=0;
      ctx.save(); ctx.globalAlpha=a*DMG_FLOATERS_INTENSITY; ctx.translate(f.x+dx,f.y+dy); ctx.scale(popScale,popScale);
      ctx.font=`${f.crit?900:800} ${f.size}px ${SERIF}`; ctx.textAlign="center"; ctx.textBaseline="middle";
      // 크릿: 황금색 + 두꺼운 검정 아웃라인
      const outlineW = f.crit ? 4 : 2;
      ctx.lineWidth=outlineW; ctx.strokeStyle="rgba(0,0,0,0.72)"; ctx.strokeText(f.text,0,0);
      ctx.fillStyle=f.color;
      ctx.shadowColor= f.crit ? "rgba(200,150,0,0.80)" : "rgba(0,0,0,0.55)";
      ctx.shadowBlur=(f.crit?16:8)*DMG_FLOATERS_INTENSITY; ctx.fillText(f.text,0,0);
      // 크릿: 황금 글로우 두 번째 패스 (더 밝게)
      if (f.crit) {
        ctx.globalAlpha = a * 0.45 * DMG_FLOATERS_INTENSITY;
        ctx.fillStyle = "rgba(255,240,100,0.90)";
        ctx.shadowColor = "rgba(255,220,0,0.90)";
        ctx.shadowBlur = 22 * DMG_FLOATERS_INTENSITY;
        ctx.fillText(f.text,0,0);
      }
      ctx.restore();
    }
  }

  // 나무 판자 + 금테 패널
  function drawWoodPanel(x, y, w, h) {
    ctx.save();
    ctx.fillStyle = "rgba(0,0,0,0.35)"; roundRect(ctx, x + 2, y + 3, w, h, 6); ctx.fill();
    const wg = ctx.createLinearGradient(0, y, 0, y + h);
    wg.addColorStop(0, "#5a3a20"); wg.addColorStop(1, "#3a2414");
    ctx.fillStyle = wg; roundRect(ctx, x, y, w, h, 6); ctx.fill();
    ctx.save(); roundRect(ctx, x, y, w, h, 6); ctx.clip();
    ctx.strokeStyle = "rgba(25,14,6,0.35)"; ctx.lineWidth = 1;
    for (let yy = y + 9; yy < y + h; yy += 11) { ctx.beginPath(); ctx.moveTo(x, yy); ctx.bezierCurveTo(x + w * 0.3, yy - 1.5, x + w * 0.6, yy + 1.5, x + w, yy); ctx.stroke(); }
    ctx.restore();
    ctx.strokeStyle = "#c9a14a"; ctx.lineWidth = 1.5; roundRect(ctx, x + 0.75, y + 0.75, w - 1.5, h - 1.5, 6); ctx.stroke();
    ctx.strokeStyle = "rgba(20,10,4,0.8)"; ctx.lineWidth = 1; roundRect(ctx, x + 3, y + 3, w - 6, h - 6, 4); ctx.stroke();
    ctx.fillStyle = "#e6be5a";
    for (const [cx, cy] of [[x + 4, y + 4], [x + w - 4, y + 4], [x + 4, y + h - 4], [x + w - 4, y + h - 4]]) { ctx.beginPath(); ctx.arc(cx, cy, 1.6, 0, Math.PI * 2); ctx.fill(); }
    ctx.restore();
  }

  function drawHUD() {
    ctx.save();
    const plan = state.roundPhase==="RUN" ? state.currentPlan : state.nextPlan;

    ctx.fillStyle="rgba(255,255,255,0.80)"; ctx.font="700 14px ui-sans-serif, system-ui";
    ctx.textAlign="left"; ctx.textBaseline="top";
    const y0=14, x0=14;
    let hotA=0, hotC=0;
    for (const v of state.hotZones.values()) { if(v==="ASPD") hotA++; else if(v==="CRIT") hotC++; }

    const ha=state.hotAspdBonus??HOTZONE_ASPD_BONUS_BASE, hc=state.hotCritBonus??HOTZONE_CRIT_BONUS_BASE;
    const hotText=`HOT: 공속+${Math.round(ha*100)}%(${hotA}) / 치명+${Math.round(hc*100)}%p(${hotC})`;


    // HUD 정보 패널 (좌상단 — 보드 왼쪽 여백 안에 맞춤)
    const panelW = Math.max(112, state.board.gridX - 16 - 12 - 19 - 10 - x0 + 6);
    const lines = []; // [text, font, color, glow]
    const F1 = `800 13px ${SERIF}`, F2 = `700 11px ${SERIF}`, F3 = `600 10px ${SERIF}`;
    let accent = "#e6be5a";
    if (state.gameOver) {
      lines.push(["GAME OVER", F1, "#ff8a7a"]); lines.push([`Stage ${state.stage}`, F2, "rgba(243,230,196,0.8)"]);
      accent = "#ff6b6b";
    } else if (state.roundPhase==="PREP") {
      lines.push([`준비 중 · ${Math.ceil(state.prepTimer)}s`, F1, "#f6e7c1"]);
      lines.push([`다음: ${isBossRound(state.stage)?"보스전":plan&&plan.champion?"정예 대장":"일반 라운드"}`, F2, isBossRound(state.stage)?"#ff8a7a":plan&&plan.champion?"#ffd43b":"rgba(243,230,196,0.85)"]);
      if (plan) lines.push([`출격: ${plan.gates.map(gateName).join("·")}`, F3, "rgba(255,160,130,0.85)"]);
      drawPrepCountdown();
    } else if (state.wave) {
      const ww=state.wave;
      lines.push([`ROUND ${ww.stage}`, F1, "#f6e7c1"]);
      lines.push([`남은 적 ${state.enemies.length}`, F2, "rgba(243,230,196,0.85)"]);
      if (ww.boss) { lines.push([`BOSS ${ww.bossSpawned?"등장!":"대기"}`, F2, "#ff8a7a"]); accent = "#d6332a"; }
      lines.push(["__bar__", F3, ""]);
    }
    if (!state.gameOver) {
      lines.push([`HOT ⚡+${Math.round(ha*100)}% ×${hotA}`, F3, "rgba(165,216,255,0.75)"]);
      lines.push([`HOT ✦+${Math.round(hc*100)}%p ×${hotC}`, F3, "rgba(255,224,102,0.75)"]);
    }
    const lh = (f) => f === F1 ? 17 : f === F2 ? 15 : 13;
    const panelH = lines.reduce((t, l) => t + lh(l[1]), 0) + 12;
    ctx.save();
    drawWoodPanel(x0 - 6, y0 - 6, panelW, panelH);
    ctx.fillStyle = accent; roundRect(ctx, x0 - 3, y0 + 1, 2.5, panelH - 14, 1.2); ctx.fill();
    let ly = y0;
    for (const [t, f, col] of lines) {
      if (t === "__bar__") { drawWaveProgressBar(state.wave, null, null, x0 + 3, ly + 2, panelW - 16); ly += lh(f); continue; }
      ctx.font = f; ctx.fillStyle = col; ctx.textAlign = "left"; ctx.textBaseline = "top";
      let txt = t; while (txt.length > 4 && ctx.measureText(txt).width > panelW - 14) txt = txt.slice(0, -2) + "…";
      ctx.fillText(txt, x0 + 3, ly);
      ly += lh(f);
    }
    ctx.restore();

    // ✅ 코어 HP 바 (하단)
    drawCoreHpBar();

    if (!state.gameOver&&state.selectedKey) {
      const streak=state.rerollStreak.key===state.selectedKey?state.rerollStreak.count:0;
      const hk=hotKindForKey(state.selectedKey);
      const isReady=streak>=REROLL_STREAK_NEED;
      const pw = panelW, ph = hk ? 50 : 38, px = x0 - 6, py = logical.h - ph - 10;
      drawWoodPanel(px, py, pw, ph);
      ctx.save();
      ctx.font=`700 10px ${SERIF}`; ctx.textAlign="left"; ctx.textBaseline="middle";
      ctx.fillStyle="rgba(243,230,196,0.75)"; ctx.fillText("연속 리롤", px + 9, py + 11);
      ctx.textAlign="right"; ctx.font=`800 10px ${SERIF}`;
      if (isReady) { ctx.fillStyle="#ffd43b"; ctx.fillText("★ SPECIAL!", px + pw - 9, py + 11); }
      else { ctx.fillStyle = streak>0 ? "#a5d8ff" : "rgba(243,230,196,0.5)"; ctx.fillText(streak>0?`${REROLL_STREAK_NEED-streak}회 더`:`${REROLL_STREAK_NEED}회`, px + pw - 9, py + 11); }
      const segGap = 3, segW = (pw - 18 - segGap * (REROLL_STREAK_NEED - 1)) / REROLL_STREAK_NEED, segH = 8;
      for (let i=0;i<REROLL_STREAK_NEED;i++) {
        const sx = px + 9 + i * (segW + segGap), sy = py + 20;
        const filled=i<streak||isReady;
        ctx.fillStyle = "#1c1209"; roundRect(ctx, sx, sy, segW, segH, 2); ctx.fill();
        if (filled) { ctx.fillStyle = isReady ? "#ffd43b" : "#74c0fc"; roundRect(ctx, sx + 1, sy + 1, segW - 2, segH - 2, 1.5); ctx.fill(); }
        ctx.strokeStyle = "#8a6a3a"; ctx.lineWidth = 0.7; roundRect(ctx, sx, sy, segW, segH, 2); ctx.stroke();
      }
      if (hk) {
        ctx.font=`700 10px ${SERIF}`; ctx.textAlign="left"; ctx.fillStyle = hk==="ASPD" ? "#a5d8ff" : "#ffe08a";
        ctx.fillText(`HOT ${hk==="ASPD"?`공속+${Math.round(ha*100)}%`:`치명+${Math.round(hc*100)}%p`}`, px + 9, py + 39);
      }
      ctx.restore();
    }

    if (state.msg.t>0) {
      const a=clamp(state.msg.t/1.2,0,1);
      ctx.save();
      ctx.globalAlpha=a; ctx.font=`900 32px ${SERIF}`; ctx.textAlign="center"; ctx.textBaseline="middle";
      ctx.lineJoin = "round"; ctx.lineWidth = 6; ctx.strokeStyle = "rgba(40,22,8,0.9)";
      ctx.strokeText(state.msg.text,logical.w/2,62);
      const mg = ctx.createLinearGradient(0, 46, 0, 78); mg.addColorStop(0, "#fff3c4"); mg.addColorStop(1, "#d9a441");
      ctx.fillStyle = mg; ctx.fillText(state.msg.text,logical.w/2,62);
      ctx.restore();
    }

    if (!state.gameOver&&state.userPause) {
      ctx.save(); ctx.globalAlpha=0.92; ctx.textAlign="center"; ctx.textBaseline="middle"; ctx.shadowColor="rgba(0,0,0,0.65)"; ctx.shadowBlur=18;
      ctx.font=`900 40px ${SERIF}`; ctx.lineWidth=6; ctx.strokeStyle="rgba(40,22,8,0.9)"; ctx.strokeText("PAUSED",logical.w/2,logical.h/2); ctx.fillStyle="#f6e7c1"; ctx.fillText("PAUSED",logical.w/2,logical.h/2);
      ctx.shadowBlur=0; ctx.font=`700 14px ${SERIF}`; ctx.lineWidth=4; ctx.strokeText("⏸ 버튼으로 재개",logical.w/2,logical.h/2+36); ctx.fillStyle="#e6be5a"; ctx.fillText("⏸ 버튼으로 재개",logical.w/2,logical.h/2+36);
      ctx.restore();
    }

    ctx.restore();
  }

  // ✅ 웨이브 진행률 바 (화면 하단)
  function drawWaveProgressBar(ww, wt, wtInfo, barX, barY, barW) {
    const barH = 6;
    const spawned=ww.totalSpawned||0, total=ww.totalToSpawn||1;
    const killed=Math.max(0, spawned-state.enemies.length);
    const progress=clamp(killed/total, 0, 1);
    const spawnProgress=clamp(spawned/total, 0, 1);
    const col = ww.boss ? "#d6332a" : "#e6be5a";
    ctx.save();
    ctx.font = `700 9px ${SERIF}`; ctx.textAlign = "right"; ctx.textBaseline = "middle";
    const label = `${killed}/${total}`;
    const lw = ctx.measureText(label).width + 5;
    const w = barW - lw;
    ctx.fillStyle = "#1c1209"; roundRect(ctx, barX - 1, barY - 1, w + 2, barH + 2, 2); ctx.fill();
    ctx.fillStyle = "rgba(230,190,90,0.18)"; ctx.fillRect(barX, barY, w * spawnProgress, barH);
    if (progress > 0) {
      const gg = ctx.createLinearGradient(0, barY, 0, barY + barH);
      gg.addColorStop(0, hexAdj(col, 50)); gg.addColorStop(1, col);
      ctx.fillStyle = gg; ctx.fillRect(barX, barY, w * progress, barH);
    }
    ctx.strokeStyle = "#8a6a3a"; ctx.lineWidth = 0.8; roundRect(ctx, barX - 1, barY - 1, w + 2, barH + 2, 2); ctx.stroke();
    ctx.fillStyle = "rgba(243,230,196,0.85)";
    ctx.fillText(label, barX + barW, barY + barH / 2 + 0.5);
    ctx.restore();
  }

  // ✅ 성채 내구도 (우측 상단 명판)
  function drawCoreHpBar() {
    if (state.gameOver) return;
    const pw = 124, ph = 34, px = logical.w - pw - 10, py = 8;
    const hpPct = clamp(state.coreHp / (state.coreHpMax || 20), 0, 1);
    drawWoodPanel(px, py, pw, ph);
    ctx.save();
    ctx.font = `800 10px ${SERIF}`; ctx.fillStyle = "#f6e7c1"; ctx.textAlign = "left"; ctx.textBaseline = "middle";
    ctx.fillText("🏰 성채", px + 9, py + 11);
    ctx.textAlign = "right"; ctx.fillText(`${state.coreHp}/${state.coreHpMax}`, px + pw - 9, py + 11);
    const bx = px + 9, by = py + 19, bw = pw - 18, bh = 7;
    ctx.fillStyle = "#1c1209"; roundRect(ctx, bx - 1, by - 1, bw + 2, bh + 2, 2); ctx.fill();
    const col = hpPct < 0.35 ? "#d6332a" : hpPct < 0.65 ? "#e0a526" : "#5fa33a";
    const hg = ctx.createLinearGradient(0, by, 0, by + bh);
    hg.addColorStop(0, hexAdj(col, 50)); hg.addColorStop(1, col);
    ctx.fillStyle = hg; ctx.fillRect(bx, by, bw * hpPct, bh);
    ctx.strokeStyle = "#8a6a3a"; ctx.lineWidth = 0.8; roundRect(ctx, bx - 1, by - 1, bw + 2, bh + 2, 2); ctx.stroke();
    ctx.restore();
  }

  // ✅ 준비 카운트다운: 성 주변 금빛 링
  function drawPrepCountdown() {
    const c = state.board.core;
    const r = state.board.cell * 0.5;
    const prepMax = state.prepBase || 3.0;
    const progress = clamp(1 - state.prepTimer / prepMax, 0, 1);
    ctx.save();
    ctx.lineCap = "round";
    ctx.strokeStyle = "rgba(30,18,8,0.55)"; ctx.lineWidth = 4;
    ctx.beginPath(); ctx.arc(c.x, c.y, r, 0, Math.PI * 2); ctx.stroke();
    ctx.strokeStyle = "#e6be5a"; ctx.lineWidth = 2.5;
    ctx.beginPath(); ctx.arc(c.x, c.y, r, -Math.PI / 2, -Math.PI / 2 + progress * Math.PI * 2); ctx.stroke();
    const ea = -Math.PI / 2 + progress * Math.PI * 2;
    ctx.fillStyle = "#fff6d0"; ctx.beginPath(); ctx.arc(c.x + Math.cos(ea) * r, c.y + Math.sin(ea) * r, 3, 0, Math.PI * 2); ctx.fill();
    ctx.restore();
  }

  function drawSelectedRange() {
    if (!state.selectedKey) return;
    const u = state.units.get(state.selectedKey);
    if (!u || u.range <= 0) return;
    ctx.save();
    const col = rarityColor(u.itemRarity);
    if (u.isSupport) {
      // 지원 타워: 오라 범위 + 범위 내 타워 강조
      ctx.beginPath(); ctx.arc(u.x, u.y, u.range, 0, Math.PI * 2);
      ctx.strokeStyle = "rgba(177,151,252,0.55)"; ctx.lineWidth = 2;
      ctx.setLineDash([6, 4]); ctx.stroke(); ctx.setLineDash([]);
      ctx.fillStyle = "rgba(177,151,252,0.07)"; ctx.fill();
      const r2 = u.range * u.range;
      for (const [k, ou] of state.units) {
        if (k === state.selectedKey || ou.isSupport) continue;
        if ((ou.x-u.x)**2 + (ou.y-u.y)**2 <= r2) {
          ctx.beginPath(); ctx.arc(ou.x, ou.y, state.board.pxPerCell * 0.42, 0, Math.PI * 2);
          ctx.strokeStyle = "rgba(177,151,252,0.75)"; ctx.lineWidth = 2; ctx.stroke();
        }
      }
    } else {
      // 공격 타워: 사거리 원
      ctx.beginPath(); ctx.arc(u.x, u.y, u.range, 0, Math.PI * 2);
      ctx.strokeStyle = "rgba(255,220,130,0.6)"; ctx.lineWidth = 1.5;
      ctx.setLineDash([5, 3]); ctx.stroke(); ctx.setLineDash([]);
      ctx.fillStyle = "rgba(255,230,150,0.07)"; ctx.fill();
    }
    ctx.restore();
  }

  function render() {
    setLogicalTransform();
    ctx.clearRect(0,0,logical.w,logical.h);
    drawBackground(); drawGrid(); drawPath(); drawCore(); drawSelectedRange(); drawUnits(); drawHotLabels(); drawEnemies(); drawEffects(); drawHUD();
  }

  // ---------------- Help ----------------

  function buildHelpHTML() {
    const rarities=[ITEM_RARITY.NORMAL,ITEM_RARITY.MAGIC,ITEM_RARITY.RARE,ITEM_RARITY.LEGENDARY,ITEM_RARITY.UNIQUE,ITEM_RARITY.MYTHIC];
    const towerList=Object.entries(UNIT_DEFS).map(([type,def])=>`<li><b>${safeText(def.name)}</b> - ${safeText(def.desc)}</li>`).join("");
    const optionList=Object.values(OPTION_KIND).map((k)=>`<li><b>${safeText(optionKindName(k))}</b> - ${safeText(optionDescription(k))}</li>`).join("");
    const enemyList=Object.values(ENEMY_KINDS).map((k)=>`<li><b>${k.icon} ${safeText(k.name)}</b>: ${safeText(k.desc)}</li>`).join("");
    const affixList=Object.values(AFFIXES).map((a)=>`<li><b style="color:${a.color}">● ${safeText(a.name)}</b>: ${safeText(a.desc)}</li>`).join("");
    const gateList=GATES.map((g)=>`${g.name}(${g.openStage}R)`).join(" → ");
    return `
      <h3>게임 하는 법</h3>
      <ul>
        <li><b>빈 칸 클릭</b> → 타워 뽑기 (일반 티켓)</li>
        <li><b>타워 클릭</b> → 개조/각성/리롤/전설리롤</li>
        <li><b>고정 맵</b>: 적은 성문 → 골목길 → <b>성 둘레 포위로</b>를 몇 바퀴 돈 뒤 성채로 돌격합니다.</li>
        <li><b>성문 개방</b>: ${gateList}. 동문·서문은 짧은 지름길!</li>
        <li><b>PREP</b>: 성문 옆 팻말로 다음 웨이브 편성을 미리 볼 수 있습니다.</li>
        <li><b>HOT ZONE</b>: 파랑=공속, 골드=치명 (이번 스테이지)</li>
        <li><b>같은 타워 연속 리롤</b> → ${REROLL_STREAK_NEED}회 후 SPECIAL PICK!</li>
        <li><b>10라운드마다 보스전</b> - 전설 티켓 획득</li>
      </ul>
      <hr />
      <h3>⚔ 적 병종</h3>
      <ul>${enemyList}</ul>
      <h3>✦ 정예 특성 (8라운드 이후)</h3>
      <ul>${affixList}</ul>
      <p class="small">5라운드마다 <b>정예 대장</b>, 10라운드마다 <b>오우거 군주</b>가 등장합니다.</p>
      <hr />
      <h3>티켓</h3>
      <ul>
        <li><b class="r-normal">일반</b>: 타워 뽑기/리롤</li>
        <li><b class="r-magic">레어</b>: 개조 (옵션 재추첨)</li>
        <li><b class="r-legend">전설</b>: 각성 (등급 상승) / 전설리롤</li>
      </ul>
      <hr />
${buildKeyboardShortcutHelpHTML()}
      <hr />
      <h3>타워 ${Object.keys(UNIT_DEFS).length}종</h3><ul>${towerList}</ul>
      <hr />
      <h3>옵션</h3><ul>${optionList}</ul>
    `;
  }

  // ---------------- Input ----------------

  function canvasToLogical(ev) {
    const rect=canvas.getBoundingClientRect();
    return { x:((ev.clientX-rect.left)/rect.width)*logical.w, y:((ev.clientY-rect.top)/rect.height)*logical.h };
  }

  function getCellByKey(key) { return state.board.cells.find((cc)=>cellKey(cc.r,cc.c)===key)||null; }

  function updateDragHover(lx,ly) {
    if (!state.drag||!state.drag.active||!state.drag.unit) return;
    const cell=getCellAt(state.board,lx,ly);
    if (!cell||(cell.r===2&&cell.c===2)) { state.drag.hoverCell=null; state.drag.hoverValid=false; return; }
    const k=cellKey(cell.r,cell.c); const occupied=state.units.get(k);
    const ok=!occupied;
    state.drag.hoverCell=cell; state.drag.hoverValid=ok;
  }

  function cancelDrag() {
    const d=state.drag; if (!d||!d.active||!d.unit) return;
    const backCell=d.fromCell||getCellByKey(d.fromKey);
    if (backCell) { d.unit.r=backCell.r;d.unit.c=backCell.c;d.unit.x=backCell.x+backCell.w/2;d.unit.y=backCell.y+backCell.h/2; }
    if (d.fromKey) state.units.set(d.fromKey,d.unit);
    state.selectedKey=d.fromKey;
    state.drag={active:false,unit:null,fromKey:null,fromCell:null,x:0,y:0,hoverCell:null,hoverValid:false};
  }

  function finishDrag(lx,ly) {
    const d=state.drag; if (!d||!d.active||!d.unit) return;
    const cell=getCellAt(state.board,lx,ly);
    if (!cell||(cell.r===2&&cell.c===2)) { cancelDrag(); return; }
    const dropKey=cellKey(cell.r,cell.c); const target=state.units.get(dropKey);
    if (!target) {
      d.unit.r=cell.r;d.unit.c=cell.c;d.unit.x=cell.x+cell.w/2;d.unit.y=cell.y+cell.h/2;
      state.units.set(dropKey,d.unit); state.selectedKey=dropKey;
      state.drag={active:false,unit:null,fromKey:null,fromCell:null,x:0,y:0,hoverCell:null,hoverValid:false}; return;
    }
    state.msg={text:"빈 칸으로만 이동 가능",t:0.9}; cancelDrag();
  }

  canvas.addEventListener("pointerdown",(ev)=>{
    if (!helpOverlay.classList.contains("hidden")) return;
    if (isSpecialOpen()) return;
    const {x,y}=canvasToLogical(ev); const cell=getCellAt(state.board,x,y);
    if (!cell) { hideMenus(); return; }
    if (cell.r===2&&cell.c===2) { hideMenus(); return; }
    const key=cellKey(cell.r,cell.c);
    if (state.units.has(key)) {
      state.selectedKey=key; buyMenu.classList.add("hidden"); tooltip.classList.add("hidden"); state.buyCell=null;
      state.dragCandidate={pointerId:ev.pointerId,key,startX:x,startY:y,t0:perfNow()};
      try{canvas.setPointerCapture(ev.pointerId);}catch(e){} return;
    }
    state.dragCandidate=null; showBuyMenu(ev.clientX,ev.clientY,cell);
  });

  canvas.addEventListener("pointermove",(ev)=>{
    if (state.drag&&state.drag.active) { const {x,y}=canvasToLogical(ev); state.drag.x=x;state.drag.y=y; updateDragHover(x,y); return; }
    const dc=state.dragCandidate; if (!dc||dc.pointerId!==ev.pointerId) return;
    const {x,y}=canvasToLogical(ev); const dx=x-dc.startX,dy=y-dc.startY;
    const dist=Math.hypot(dx,dy); const held=(perfNow()-dc.t0)/1000;
    if (dist>8||held>0.12) {
      const u=state.units.get(dc.key); if (!u){state.dragCandidate=null;return;}
      const fromCell=getCellByKey(dc.key); state.units.delete(dc.key);
      state.drag={active:true,unit:u,fromKey:dc.key,fromCell,x,y,hoverCell:null,hoverValid:false};
      state.dragCandidate=null; state.selectedKey=null; hideMenus(); updateDragHover(x,y);
    }
  });

  canvas.addEventListener("pointerup",(ev)=>{
    if (state.drag&&state.drag.active) { const {x,y}=canvasToLogical(ev); finishDrag(x,y); try{canvas.releasePointerCapture(ev.pointerId);}catch(e){} return; }
    const dc=state.dragCandidate; if (!dc||dc.pointerId!==ev.pointerId) return;
    const key=dc.key; if (state.units.has(key)) showTooltip(ev.clientX,ev.clientY,key);
    state.dragCandidate=null; try{canvas.releasePointerCapture(ev.pointerId);}catch(e){};
  });

  canvas.addEventListener("pointercancel",(ev)=>{ if(state.drag&&state.drag.active) cancelDrag(); state.dragCandidate=null; try{canvas.releasePointerCapture(ev.pointerId);}catch(e){}; });

  document.addEventListener("pointerdown",(ev)=>{
    const t=ev.target;
    const inMenu=buyMenu.contains(t)||tooltip.contains(t)||t===canvas||helpOverlay.contains(t)||(specialOverlay&&specialOverlay.contains(t))||(gameoverOverlay&&gameoverOverlay.contains(t))||(skillOverlay&&skillOverlay.contains(t))||(shopPanel&&shopPanel.contains(t));
    if (!inMenu) hideContextMenus({ buyMenu, tooltip, state });
  });

  document.addEventListener("keydown", (ev) => {
    if (ev.defaultPrevented || ev.repeat) return;
    const active = document.activeElement;
    const typing = !!active && (active.tagName === "INPUT" || active.tagName === "TEXTAREA" || active.isContentEditable);
    if (typing) return;

    const key = String(ev.key || "").toLowerCase();
    if (key === "h") {
      if (helpOverlay.classList.contains("hidden")) openHelp(); else closeHelp();
      ev.preventDefault();
      return;
    }
    if (key === "k") {
      if (skillOverlay && skillOverlay.classList.contains("hidden")) openSkillTree(); else closeSkillTree();
      ev.preventDefault();
      return;
    }
    if (key === "f") {
      toggleVfx(state, saveBoolLS, LS_KEY_VFX, syncTopUI);
      ev.preventDefault();
      return;
    }
    if (key === "tab") {
      cycleSpeed(state, syncTopUI);
      ev.preventDefault();
      return;
    }
    if (key === " " || key === "spacebar") {
      togglePause(state, syncTopUI);
      ev.preventDefault();
      return;
    }
    if (key === "escape") {
      if (helpOverlay && !helpOverlay.classList.contains("hidden")) closeHelp();
      if (skillOverlay && !skillOverlay.classList.contains("hidden")) closeSkillTree();
      hideContextMenus({ buyMenu, tooltip, state });
    }
  });

  buyDrawBtn.addEventListener("click",()=>{ if(!state.buyCell) return; drawUnitAtCell(state.buyCell); buyMenu.classList.add("hidden"); state.buyCell=null; });
  buyCancelBtn.addEventListener("click",()=>{ buyMenu.classList.add("hidden"); state.buyCell=null; });
  modBtn.addEventListener("click",()=>modSelectedUnit());
  awakenBtn.addEventListener("click",()=>awakenSelectedUnit());
  rerollBtn.addEventListener("click",()=>rerollSelectedUnit());
  legendRerollBtn.addEventListener("click",()=>legendRerollSelectedUnit());
  if (typeRerollBtn) typeRerollBtn.addEventListener("click",()=>typeRerollSelectedUnit());
  const ttCloseBtn = document.getElementById("tt-close");
  if (ttCloseBtn) ttCloseBtn.addEventListener("click",()=>hideContextMenus({ buyMenu, tooltip, state }));
  helpBtn.addEventListener("click",()=>openHelp());
  helpClose.addEventListener("click",()=>closeHelp());
  helpOverlay.addEventListener("pointerdown",(ev)=>{ if(ev.target===helpOverlay) closeHelp(); });

  if (shopPanel) shopPanel.addEventListener("click",(ev)=>{ const btn=ev.target.closest("button[data-shopid]"); if(!btn) return; handleShopPurchase(btn.dataset.shopid,btn.dataset.cur); if(state.selectedKey&&state.units.has(state.selectedKey)) buildTooltip(state.units.get(state.selectedKey)); });

  // 타워 버프 버튼 클릭 (tooltip 패널 내 위임)
  if (tooltip) tooltip.addEventListener("click",(ev)=>{ const btn=ev.target.closest("button[data-shopid]"); if(!btn) return; handleShopPurchase(btn.dataset.shopid,btn.dataset.cur); if(state.selectedKey&&state.units.has(state.selectedKey)) buildTooltip(state.units.get(state.selectedKey)); renderShopPanel(); });

  if (skillBtn) skillBtn.addEventListener("click",()=>openSkillTree());
  if (xpBadge) xpBadge.addEventListener("click",()=>openSkillTree());
  if (gameoverSkillBtn) gameoverSkillBtn.addEventListener("click",()=>openSkillTree());
  if (skillCloseBtn) skillCloseBtn.addEventListener("click",()=>closeSkillTree());
  if (skillOverlay) skillOverlay.addEventListener("pointerdown",(ev)=>{ if(ev.target===skillOverlay) closeSkillTree(); });

  speedBtn.addEventListener("click",()=>cycleSpeed(state, syncTopUI));

  if (vfxBtn) vfxBtn.addEventListener("click",()=>toggleVfx(state, saveBoolLS, LS_KEY_VFX, syncTopUI));

  if (pauseBtn) pauseBtn.addEventListener("click",()=>togglePause(state, syncTopUI));

  // ── 모바일 탭바 이벤트 ──
  if (mobileTabShop) mobileTabShop.addEventListener("click", () => {
    if (sideUi.classList.contains("sheet-open") && sideUi.dataset.tab === "shop") closeMobileSheet();
    else openMobileSheet("shop");
  });
  if (mobileTabDps) mobileTabDps.addEventListener("click", () => {
    if (sideUi.classList.contains("sheet-open") && sideUi.dataset.tab === "dps") closeMobileSheet();
    else openMobileSheet("dps");
  });
  if (mobileTabCtrl) mobileTabCtrl.addEventListener("click", () => {
    cycleSpeed(state, syncTopUI);
  });
  if (mobileTabPause) mobileTabPause.addEventListener("click", () => {
    togglePause(state, syncTopUI);
  });
  // 내부 시트 탭 전환
  if (sheetTabShop) sheetTabShop.addEventListener("click", () => openMobileSheet("shop"));
  if (sheetTabDps)  sheetTabDps.addEventListener("click",  () => openMobileSheet("dps"));
  // 오버레이 클릭으로 닫기
  if (sheetOverlay) sheetOverlay.addEventListener("click", closeMobileSheet);
  // 화면 회전·리사이즈 시 시트 닫기 (PC로 전환 시)
  window.addEventListener("resize", () => {
    if (!isMobileUI()) closeMobileSheet();
  });

  if (restartBtn) restartBtn.addEventListener("click",()=>window.location.reload());

  applyShiftForUpcomingStage();
  syncTopUI();

  let last=performance.now();
  const FRAME_MIN_MS = 1000 / 30; // 30fps 상한 — YouTube 등 병렬 탭에 CPU 여유 제공

  function frame(now) {
    requestAnimationFrame(frame);
    if (now - last < FRAME_MIN_MS) return;
    const rawDt=Math.min(0.12,(now-last)/1000);
    last=now;
    let dt=rawDt*state.timeScale;
    const maxStep=0.02;
    while (dt>0) { const step=Math.min(maxStep,dt); update(step); dt-=step; }
    render();
  }
  requestAnimationFrame(frame);

  function roundRect(ctx2,x,y,w,h,r) {
    const rr=Math.min(r,w/2,h/2);
    ctx2.beginPath(); ctx2.moveTo(x+rr,y); ctx2.arcTo(x+w,y,x+w,y+h,rr); ctx2.arcTo(x+w,y+h,x,y+h,rr); ctx2.arcTo(x,y+h,x,y,rr); ctx2.arcTo(x,y,x+w,y,rr); ctx2.closePath();
  }

  function perfNow() { return performance.now(); }
}
