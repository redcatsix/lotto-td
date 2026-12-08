// engine.js
// Lotto TD - round-based auto play
// ✅ 웨이브 타입 시스템: 매 스테이지 다양한 적 조합/특수 웨이브

import { createEconomyState } from "../systems/economy.js";
import { ENEMY_TYPES, WAVE_TYPE, WAVE_TYPE_INFO, rollWaveType, makeEnemy, pickEnemyTypeForWave } from "../entities/enemies.js";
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
  NODE_POSITIONS, TREE_BOUNDS,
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

  return { gridSize, gap, cell, gridX, gridY, gridW: gridWReal, cells, path, pxPerCell, core };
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

    // ✅ 웨이브 타입 관련 state
    currentWaveType: WAVE_TYPE.NORMAL,
    nextWaveType: WAVE_TYPE.NORMAL,
    waveTypeAnim: 0,   // 웨이브 타입 예고 배너 타이머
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

  // ✅ 웨이브 타입 UI 업데이트
  function updateWaveTypeUI() {
    if (!waveTypeIndicator) return;

    const wt = state.roundPhase === "PREP" ? state.nextWaveType : state.currentWaveType;
    const info = WAVE_TYPE_INFO[wt] || WAVE_TYPE_INFO[WAVE_TYPE.NORMAL];
    const isBoss = isBossRound(state.stage);

    if (isBoss) {
      waveTypeIndicator.style.display = "flex";
      waveTypeIndicator.style.borderColor = "rgba(177,151,252,0.60)";
      waveTypeIndicator.style.background = "rgba(177,151,252,0.08)";
      if (waveTypeName) { waveTypeName.textContent = "⚡ 보스전"; waveTypeName.style.color = "#b197fc"; }
      if (waveTypeDesc) waveTypeDesc.textContent = "강력한 보스가 등장합니다!";
    } else if (wt === WAVE_TYPE.NORMAL) {
      waveTypeIndicator.style.display = "none";
    } else {
      waveTypeIndicator.style.display = "flex";
      waveTypeIndicator.style.borderColor = `${info.color}66`;
      waveTypeIndicator.style.background = `${info.color}12`;
      if (waveTypeName) { waveTypeName.textContent = `${getWaveTypeIcon(wt)} ${info.name} 웨이브`; waveTypeName.style.color = info.color; }
      if (waveTypeDesc) waveTypeDesc.textContent = state.roundPhase === "PREP" ? `예고: ${info.desc}` : info.desc;
    }
  }

  function getWaveTypeIcon(wt) {
    switch (wt) {
      case WAVE_TYPE.SWARM:          return "🐛";
      case WAVE_TYPE.ARMORED:        return "🛡️";
      case WAVE_TYPE.RUSH:           return "💨";
      case WAVE_TYPE.SIEGE:          return "🏰";
      case WAVE_TYPE.ELITE_VANGUARD: return "⚔️";
      case WAVE_TYPE.SPLIT:          return "↔️";
      case WAVE_TYPE.PHANTOM:        return "👻";
      default: return "•";
    }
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

  function applyShiftForUpcomingStage() {
    const dir = pickNextShiftDir();
    const a = state.pathAnchor;
    const v = dirVec(dir);
    const nr = clampInt(a.r0 + v.y, 0, 2);
    const nc = clampInt(a.c0 + v.x, 0, 2);
    if (dir === state.shiftDir) state.shiftRepeat += 1; else state.shiftRepeat = 0;
    state.shiftDir = dir;
    const prev = { ...state.board.path };
    state.pathAnchor = { r0: nr, c0: nc };
    const next = pathRectFromAnchor(state.board, nr, nc);
    state.board.path = next;
    state.pathShiftAnim = { from: { x: prev.x, y: prev.y }, to: { x: next.x, y: next.y }, t: 0, dur: 0.22 };
    rollHotZones(dir);
    state.specialBoosts.clear();

    // ✅ 다음 웨이브 타입 미리 결정 (보스 라운드 제외)
    const boss = isBossRound(state.stage);
    state.nextWaveType = rollWaveType(state.stage, boss);
  }

  function rollHotZones(dir) {
    state.hotZones.clear();
    const b = state.board;
    const thresh = b.pxPerCell * 0.78;
    const dv = dirVec(dir);
    const pcx = b.path.x + b.path.w / 2;
    const pcy = b.path.y + b.path.h / 2;
    const candidates = [];
    for (const cell of b.cells) {
      if (cell.r === 2 && cell.c === 2) continue;
      const cx = cell.x + cell.w / 2, cy = cell.y + cell.h / 2;
      const d = distToRectPerimeter(cx, cy, b.path);
      if (d > thresh) continue;
      const closeness = 1 - clamp(d / thresh, 0, 1);
      const nx = (cx - pcx) / b.gridW, ny = (cy - pcy) / b.gridW;
      const dot = nx * dv.x + ny * dv.y;
      const forward = Math.max(0, dot);
      candidates.push({ key: cellKey(cell.r, cell.c), w: Math.max(0.08, 0.20 + 1.25 * closeness + 1.55 * forward), forward });
    }
    if (candidates.length === 0) {
      for (const cell of b.cells) {
        if (cell.r === 2 && cell.c === 2) continue;
        candidates.push({ key: cellKey(cell.r, cell.c), w: 1, forward: 0 });
      }
    }
    const frontPool = candidates.filter((c) => c.forward > 0.03);
    const backPool = candidates.filter((c) => c.forward <= 0.03);
    const chosen = [];
    const hzCount = Math.max(2, state.hotZoneCount ?? HOTZONE_COUNT_BASE);
    const frontCount = Math.min(4, hzCount);
    function pickOne(pool) {
      if (!pool || pool.length === 0) return null;
      const items = pool.map((p) => p.key);
      const weights = pool.map((p) => p.w);
      const pick = pickWeighted(items, weights);
      const idx = pool.findIndex((p) => p.key === pick);
      if (idx >= 0) pool.splice(idx, 1);
      return pick;
    }
    const fp = frontPool.slice(), bp = backPool.slice();
    while (chosen.length < frontCount && fp.length > 0) { const k = pickOne(fp); if (!k) break; chosen.push(k); }
    const restPool = candidates.filter((c) => !chosen.includes(c.key)).slice();
    while (chosen.length < hzCount && restPool.length > 0) { const k = pickOne(restPool); if (!k) break; chosen.push(k); }
    for (const k of chosen) { state.hotZones.set(k, Math.random() < 0.60 ? "ASPD" : "CRIT"); }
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
      lines.push(`공속: ${aps.toFixed(2)}/s (쿨: ${unit.cooldown.toFixed(2)}s)`);
      lines.push(`사거리: ${fmtCells(unit.rangeCells)}`);
      lines.push(`관통: ${Number(unit.penetration||0).toFixed(1)}`);
      lines.push(`우선: ${targetPriorityName(unit.targetPriority)}`);
      lines.push(`치명: ${(unit.critChance*100).toFixed(1)}% / x${unit.critMult.toFixed(2)}`);
    }
    if (!unit.isSupport) {
      if (unit.multiShots > 0) lines.push(`멀티샷: +${unit.multiShots}`);
      if (unit.ricochet > 0) lines.push(`연쇄: +${unit.ricochet} (감쇠: ${(unit.ricochetFactor*100).toFixed(0)}%)`);
      if (unit.blastRadiusCells > 0) lines.push(`폭발: ${fmtCells(unit.blastRadiusCells)} / 스플래시 ${(unit.splashMul*100).toFixed(0)}%`);
      if (unit.slowDuration > 0) lines.push(`둔화: ${unit.slowDuration.toFixed(1)}s / x${unit.slowFactor.toFixed(2)}`);
      if (unit.executeBonus > 0) lines.push(`처형: +${Math.round(unit.executeBonus*100)}%`);
      if (unit.pressureDmg > 0) lines.push(`압박: 최대 +${Math.round(unit.pressureDmg*100)}%`);
      if (unit.maxHpPctDmg > 0) lines.push(`최대체력 비례: +${fmtPct01(unit.maxHpPctDmg)}`);
      if (unit.igniteChance > 0) lines.push(`🔥 점화: ${Math.round(unit.igniteChance*100)}% / 틱 ${Math.round(unit.igniteDmgRatio*100)}%`);
      if (unit.curseDmgMul > 0) lines.push(`💀 저주: ${Math.round(unit.curseChance*100)}% / +${Math.round(unit.curseDmgMul*100)}% 증폭`);
      if (unit.doubleStrikeChance > 0) lines.push(`⚡ 연격: ${Math.round(unit.doubleStrikeChance*100)}%`);
      if (unit.pierce > 0) lines.push(`🎯 관통: +${unit.pierce}`);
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

  // Node visual radius by rarity
  function poeNodeRadius(rarity) {
    switch (rarity) {
      case "legendary": return 20;
      case "epic":      return 17;
      case "rare":      return 14;
      case "uncommon":  return 11;
      default:          return 9;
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
      const r  = poeNodeRadius(nd.rarity) + 10;
      const d2 = (wx - pos.x) ** 2 + (wy - pos.y) ** 2;
      if (d2 < r * r && d2 < bestD2) { bestD2 = d2; best = nd; }
    }
    return best;
  }

  function drawPoeTree() {
    if (!poeCanvas || !poeCtx) return;
    const c   = poeCtx;
    const dpr = window.devicePixelRatio || 1;
    const W   = poeCanvas.width;
    const H   = poeCanvas.height;

    c.clearRect(0, 0, W, H);
    c.fillStyle = "#060a14";
    c.fillRect(0, 0, W, H);

    c.save();
    c.scale(dpr, dpr);
    c.translate(poeOffX, poeOffY);
    c.scale(poeScale, poeScale);

    const treeCol = TREE_COLORS[poeActiveTree] ?? "#fff";
    const nodes   = getTreeNodes(poeActiveTree);

    // ── Connections (parent → child) ───────────────────────────────────
    for (const nd of nodes) {
      if (!nd.parent) continue;
      const pPos = NODE_POSITIONS.get(nd.parent);
      const cPos = NODE_POSITIONS.get(nd.id);
      if (!pPos || !cPos) continue;
      const parentLv = getLevel(meta, nd.parent);
      const childLv  = getLevel(meta, nd.id);
      const lit = parentLv > 0 && childLv > 0;
      const avail = parentLv > 0 && childLv === 0;
      c.beginPath();
      c.moveTo(pPos.x, pPos.y);
      c.lineTo(cPos.x, cPos.y);
      c.strokeStyle = lit   ? treeCol + "80"
                    : avail ? treeCol + "30"
                    : "rgba(255,255,255,0.08)";
      c.lineWidth = lit ? 2 : 1;
      c.stroke();
    }

    // ── Nodes ──────────────────────────────────────────────────────────
    for (const nd of nodes) {
      const pos  = NODE_POSITIONS.get(nd.id);
      if (!pos) continue;
      const { x, y } = pos;
      const lv    = getLevel(meta, nd.id);
      const r     = poeNodeRadius(nd.rarity);
      const col   = RARITY_COLOR[nd.rarity] ?? "#fff";
      const chk   = canLevelUp(meta, nd.id);
      const avail = chk.ok;
      const hover = poeHoverNode?.id === nd.id;
      const sel   = poeSelNode?.id === nd.id;
      const isRoot= !nd.parent;

      // glow
      if (lv > 0 || hover || sel) {
        const gr = c.createRadialGradient(x, y, r * 0.4, x, y, r + 12);
        gr.addColorStop(0, col + (sel ? "66" : lv > 0 ? "44" : "22"));
        gr.addColorStop(1, "transparent");
        c.beginPath();
        c.arc(x, y, r + 12, 0, Math.PI * 2);
        c.fillStyle = gr;
        c.fill();
      }

      // Legendary: diamond  |  others: circle
      if (nd.rarity === "legendary") {
        c.save();
        c.translate(x, y);
        c.rotate(Math.PI / 4);
        const s = r * 1.3;
        c.beginPath();
        c.rect(-s, -s, s * 2, s * 2);
        c.fillStyle = lv > 0 ? col + "cc" : avail ? col + "22" : "rgba(12,18,34,0.96)";
        c.fill();
        c.strokeStyle = lv > 0 ? col : avail ? col + "aa" : "rgba(255,255,255,0.22)";
        c.lineWidth = sel ? 3 : 2;
        c.stroke();
        c.restore();
      } else {
        c.beginPath();
        c.arc(x, y, r, 0, Math.PI * 2);
        c.fillStyle = lv > 0 ? col + "cc" : avail ? col + "25" : "rgba(10,16,30,0.95)";
        c.fill();
        // rarity ring
        c.strokeStyle = lv > 0 ? col : avail ? col + "99" : "rgba(255,255,255,0.18)";
        c.lineWidth = sel ? 3 : (nd.rarity === "epic" ? 2.5 : 1.8);
        c.stroke();
      }

      // level indicator inside node
      if (lv > 0) {
        c.save();
        const fs = Math.max(7, r * 0.70);
        c.font = `bold ${fs}px sans-serif`;
        c.textAlign = "center";
        c.textBaseline = "middle";
        c.fillStyle = lv >= nd.maxLevel ? "#ffd43b" : "rgba(0,0,0,0.85)";
        c.fillText(lv, x, y);
        c.restore();
      } else {
        // glyph when not yet purchased
        c.save();
        c.font = `${Math.max(8, r * 0.82)}px sans-serif`;
        c.textAlign = "center";
        c.textBaseline = "middle";
        c.fillStyle = avail ? col + "cc" : "rgba(255,255,255,0.20)";
        c.fillText(nd.glyph, x, y);
        c.restore();
      }

      // max-level crown glow
      if (lv >= nd.maxLevel) {
        c.beginPath();
        c.arc(x, y, r + 3, 0, Math.PI * 2);
        c.strokeStyle = "#ffd43b";
        c.lineWidth = 1.5;
        c.setLineDash([3, 3]);
        c.stroke();
        c.setLineDash([]);
      }

      // selected ring
      if (sel) {
        c.beginPath();
        c.arc(x, y, r + 6, 0, Math.PI * 2);
        c.strokeStyle = "rgba(255,255,255,0.75)";
        c.lineWidth = 2;
        c.setLineDash([4, 3]);
        c.stroke();
        c.setLineDash([]);
      }
    }

    c.restore();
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
    const pct = ["DMG_PCT","BOSS_DMG_PCT","ELITE_DMG_PCT","PRESSURE_DMG_PCT",
                 "EXECUTE_DMG_PCT","HOT_ASPD_ADD","HOT_CRIT_ADD","CD_REDUCE_PCT",
                 "MULTI_HIT_CHANCE","RARITY_UP_ADD","REROLL_REFUND_CHANCE",
                 "BOSS_EXTRA_LEGEND_CHANCE","MYTHIC_JACKPOT_CHANCE"];
    const kindLabel = {
      DMG_PCT:"공격력",BOSS_DMG_PCT:"보스피해",ELITE_DMG_PCT:"엘리트피해",
      PRESSURE_DMG_PCT:"압박피해",EXECUTE_DMG_PCT:"처형피해",
      HOT_ASPD_ADD:"HOT공속",HOT_CRIT_ADD:"HOT치명",CD_REDUCE_PCT:"쿨다운감소",
      MULTI_HIT_CHANCE:"다중공격",CRIT_CHANCE_ADD:"치명확률",CRIT_MULT_ADD:"치명배율",
      PEN_ADD:"관통",CORE_HP_ADD:"코어HP",START_COMMON_ADD:"일반티켓",
      START_RARE_ADD:"레어티켓",RARITY_UP_ADD:"등급업",REROLL_REFUND_CHANCE:"환급확률",
      BOSS_EXTRA_LEGEND_CHANCE:"보스전설",MYTHIC_JACKPOT_CHANCE:"신화잭팟",
    }[eff.kind] || eff.kind;
    const val = eff.value * (lv || 1);
    const fmt = pct.includes(eff.kind) ? `${(val*100).toFixed(2)}%` : `+${val.toFixed(2)}`;
    return `${kindLabel} ${fmt}`;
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
        <span class="snp-glyph" style="color:${col}">${nd.glyph}</span>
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
    poeScale = Math.min(rect.width / bounds.w, rect.height / bounds.h) * 0.90;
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
    poeCanvas.addEventListener("pointerdown", (ev) => {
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

  function waveParamsForStage(stage, waveType) {
    const boss = isBossRound(stage);
    if (boss) {
      return {
        pages: 2,
        pageSize: 6 + Math.floor((stage-1)/20),
        spawnEvery: 0.28,
        pageGap: 1.00,
        bossDelay: 1.6,
      };
    }

    // ✅ 웨이브 타입별 파라미터 조정
    const basePageSize = 6 + Math.floor((stage-1)/10);
    let pages = 3, pageSize = basePageSize, spawnEvery = 0.30, pageGap = 0.90;

    switch (waveType) {
      case WAVE_TYPE.SWARM:
        // 대군: 적 수 +50%, 빠른 스폰
        pages = 4;
        pageSize = Math.round(basePageSize * 1.5);
        spawnEvery = 0.20;
        pageGap = 0.70;
        break;
      case WAVE_TYPE.SIEGE:
        // 공성: 느린 스폰, 페이지 적음
        pages = 2;
        pageSize = Math.round(basePageSize * 0.75);
        spawnEvery = 0.50;
        pageGap = 1.30;
        break;
      case WAVE_TYPE.RUSH:
        // 돌격: 모두 한 번에 러시
        pages = 2;
        pageSize = Math.round(basePageSize * 1.2);
        spawnEvery = 0.18;
        pageGap = 0.55;
        break;
      case WAVE_TYPE.SPLIT:
        // 분리: 짧은 갭으로 2그룹
        pages = 4;
        pageSize = Math.round(basePageSize * 0.8);
        spawnEvery = 0.25;
        pageGap = 0.45;
        break;
      case WAVE_TYPE.PHANTOM:
        // 유령: 초고속 스폰
        pages = 3;
        pageSize = Math.round(basePageSize * 1.3);
        spawnEvery = 0.14;
        pageGap = 0.60;
        break;
    }

    return { pages, pageSize, spawnEvery, pageGap, bossDelay: 0 };
  }

  function startStage(stage) {
    const boss = isBossRound(stage);

    // ✅ 웨이브 타입 적용
    const wt = state.nextWaveType ?? WAVE_TYPE.NORMAL;
    state.currentWaveType = wt;

    const p = waveParamsForStage(stage, wt);

    if (!state.stageStats || state.stageStats.stage !== stage) state.stageStats = makeStageStats(stage);
    state.stageStats.dmg.clear(); state.stageStats.kills.clear(); state.stageStats.crits.clear();

    state.wave = {
      stage, boss,
      waveType: wt,
      pages: p.pages, pageSize: p.pageSize, spawnEvery: p.spawnEvery, pageGap: p.pageGap, bossDelay: p.bossDelay,
      elapsed: 0, next: 0, page: 0, spawnedInPage: 0, doneSpawning: false, bossSpawned: false,
      totalSpawned: 0, totalToSpawn: p.pages * p.pageSize + (boss ? 1 : 0),
    };

    state.roundPhase = "RUN";

    // ✅ 웨이브 타입 예고 메시지
    const winfo = WAVE_TYPE_INFO[wt];
    if (boss) {
      state.msg = { text: `BOSS ROUND ${stage}`, t: 1.4 };
    } else if (wt !== WAVE_TYPE.NORMAL && winfo) {
      state.msg = { text: `${winfo.name.toUpperCase()} WAVE! ${stage}`, t: 1.4 };
      // 웨이브 시작 시 화면 흔들기 (특수 웨이브 강조)
    } else {
      state.msg = { text: `ROUND ${stage}`, t: 1.4 };
    }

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

  function spawnEnemy(type, waveType) {
    const wt = waveType || state.currentWaveType || WAVE_TYPE.NORMAL;
    const en = makeEnemy(type, state.board.path, state.stage, {}, wt);
    decorateEnemyVisual(en);
    const ehm = state.metaMods?.enemyHpMul ?? 1;
    if (ehm !== 1) { en.maxHp = Math.max(1, Math.round(en.maxHp * ehm)); en.hp = en.maxHp; }
    en.dist = -Math.random() * 22;
    const p = pointOnRect(state.board.path, en.dist);
    en.x = p.x; en.y = p.y;
    state.enemies.push(en);
  }

  function spawnBoss() {
    const boss = makeEnemy(ENEMY_TYPES.BOSS, state.board.path, state.stage);
    decorateEnemyVisual(boss);
    boss.dist = 0;
    const p = pointOnRect(state.board.path, boss.dist);
    boss.x = p.x; boss.y = p.y;
    boss.maxLaps = 3; boss.coreDmg = 10;
    const ehm = state.metaMods?.enemyHpMul ?? 1;
    if (ehm !== 1) { boss.maxHp = Math.max(1, Math.round(boss.maxHp * ehm)); boss.hp = boss.maxHp; }
    state.enemies.push(boss);
  }

  function confirmHighRarityReroll(actionName, unit, extraCostText="") {
    const isHigh = rarityRank(unit.itemRarity) >= rarityRank(ITEM_RARITY.LEGENDARY);
    if (!isHigh) return true;
    return window.confirm(`${rarityName(unit.itemRarity)} ${unit.name}\n\n정말 ${actionName} 하시겠습니까?${extraCostText?`\n${extraCostText}`:""}\n(되돌릴 수 없음)`);
  }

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
    const P = rectPerimeter(state.board.path);
    return en.laps + clamp(en.dist/P, 0, 1) + (en.rushing?10:0);
  }

  function pressureProgress(en) {
    if (en.rushing) return 1;
    const P = rectPerimeter(state.board.path);
    return clamp((en.laps + clamp(en.dist/P,0,1)) / Math.max(1,en.maxLaps||1), 0, 1);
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
    const P=rectPerimeter(state.board.path);
    for (const en of state.enemies) {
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
      const spd=en.speed*slowMul;
      if (en.pendingCoreHit) { en.hitFlash=Math.max(0,en.hitFlash-dt*6); continue; }
      if (!en.rushing) {
        en.dist+=spd*dt;
        if (en.dist>=P) { en.dist-=P; en.laps+=1; if(en.laps>=en.maxLaps) en.rushing=true; }
        const p=pointOnRect(state.board.path,en.dist);
        en.x=p.x; en.y=p.y;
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
    while (!w.doneSpawning && w.elapsed>=w.next) {
      if (w.page<w.pages) {
        // ✅ 웨이브 타입에 맞는 적 타입 선택
        const et = pickEnemyTypeForWave(w.waveType||WAVE_TYPE.NORMAL, w.stage, w.page, w.spawnedInPage);
        spawnEnemy(et, w.waveType);
        w.spawnedInPage++; w.totalSpawned++;
        if (w.spawnedInPage>=w.pageSize) {
          w.page++; w.spawnedInPage=0;
          if (w.page<w.pages) w.next=w.elapsed+w.pageGap;
          else { if(w.boss) w.next=w.elapsed+w.bossDelay; else w.doneSpawning=true; }
        } else { w.next=w.elapsed+w.spawnEvery; }
      } else {
        if (w.boss&&!w.bossSpawned) { spawnBoss(); w.bossSpawned=true; w.totalSpawned++; }
        w.doneSpawning=true;
      }
    }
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
    if (state.pathShiftAnim) { state.pathShiftAnim.t+=dt; if(state.pathShiftAnim.t>=state.pathShiftAnim.dur) state.pathShiftAnim=null; }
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

  // ── 오프스크린 레이어 캐시 (정적 배경/보드/스프라이트) ──
  function renderScale() { return canvas.width / logical.w; }
  function makeLayer(w, h) {
    const c = document.createElement("canvas");
    c.width = Math.max(1, Math.ceil(w)); c.height = Math.max(1, Math.ceil(h));
    return c;
  }
  let _bgLayer = null, _boardLayer = null;
  const _spriteCache = new Map();
  function invalidateRenderCaches() { _bgLayer = null; _boardLayer = null; _spriteCache.clear(); }
  // 결정적 난수 (배경 별 위치 고정)
  function seededRand(seed) { let t = seed >>> 0; return () => { t += 0x6D2B79F5; let r = Math.imul(t ^ (t >>> 15), 1 | t); r ^= r + Math.imul(r ^ (r >>> 7), 61 | r); return ((r ^ (r >>> 14)) >>> 0) / 4294967296; }; }
  // 크기별 스프라이트 캐시: draw(g)는 원점 중심 논리 좌표로 그림
  function getSprite(key, half, draw) {
    const s = renderScale();
    const k = `${key}|${s.toFixed(3)}`;
    let sp = _spriteCache.get(k);
    if (sp) return sp;
    if (_spriteCache.size > 400) _spriteCache.clear();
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

  function buildBgLayer() {
    const s = renderScale();
    const c = makeLayer(canvas.width, canvas.height); const g = c.getContext("2d");
    g.setTransform(s, 0, 0, s, 0, 0);
    const W = logical.w, H = logical.h;
    // 심우주 베이스
    const base = g.createLinearGradient(0, 0, 0, H);
    base.addColorStop(0, "#0a0f26"); base.addColorStop(0.55, "#080b1d"); base.addColorStop(1, "#05070f");
    g.fillStyle = base; g.fillRect(0, 0, W, H);
    // 성운
    const neb = [
      [W * 0.18, H * 0.22, W * 0.42, "rgba(80,60,200,0.20)"],
      [W * 0.86, H * 0.30, W * 0.38, "rgba(20,140,200,0.16)"],
      [W * 0.70, H * 0.92, W * 0.45, "rgba(170,50,160,0.13)"],
      [W * 0.10, H * 0.88, W * 0.30, "rgba(30,170,140,0.10)"],
    ];
    for (const [x, y, r, col] of neb) {
      const rg = g.createRadialGradient(x, y, 0, x, y, r);
      rg.addColorStop(0, col); rg.addColorStop(1, "rgba(0,0,0,0)");
      g.fillStyle = rg; g.fillRect(0, 0, W, H);
    }
    // 별
    const rnd = seededRand(1337);
    for (let i = 0; i < 160; i++) {
      const x = rnd() * W, y = rnd() * H, r = rnd() < 0.92 ? 0.4 + rnd() * 0.7 : 1.1 + rnd() * 0.8;
      g.globalAlpha = 0.25 + rnd() * 0.55;
      g.fillStyle = rnd() < 0.7 ? "#dfe8ff" : (rnd() < 0.5 ? "#a5d8ff" : "#d0bfff");
      g.beginPath(); g.arc(x, y, r, 0, Math.PI * 2); g.fill();
      if (r > 1.2) { // 밝은 별 십자 광채
        g.globalAlpha *= 0.35; g.fillRect(x - r * 3, y - 0.3, r * 6, 0.6); g.fillRect(x - 0.3, y - r * 3, 0.6, r * 6);
      }
    }
    g.globalAlpha = 1;
    // 원근 바닥 그리드 (하단, 은은하게)
    g.save();
    g.strokeStyle = "rgba(120,140,255,0.06)"; g.lineWidth = 1;
    const hz = H * 0.55;
    for (let i = -12; i <= 12; i++) { g.beginPath(); g.moveTo(W / 2 + i * 18, hz); g.lineTo(W / 2 + i * 120, H); g.stroke(); }
    for (let k = 0; k < 9; k++) { const t = k / 8; const y = hz + (H - hz) * t * t; g.beginPath(); g.moveTo(0, y); g.lineTo(W, y); g.stroke(); }
    g.restore();
    // 비넷
    const vg = g.createRadialGradient(W / 2, H / 2, W * 0.28, W / 2, H / 2, W * 0.75);
    vg.addColorStop(0, "rgba(0,0,0,0)"); vg.addColorStop(1, "rgba(0,0,0,0.55)");
    g.fillStyle = vg; g.fillRect(0, 0, W, H);
    return c;
  }

  function buildBoardLayer() {
    const s = renderScale();
    const c = makeLayer(canvas.width, canvas.height); const g = c.getContext("2d");
    g.setTransform(s, 0, 0, s, 0, 0);
    const b = state.board;
    const fx = b.gridX - 16, fy = b.gridY - 16, fw = b.gridW + 32, fh = b.gridW + 32;

    // 보드 패널 (드롭 섀도 + 어두운 유리판)
    g.save();
    g.shadowColor = "rgba(0,0,0,0.75)"; g.shadowBlur = 28 * s; g.shadowOffsetY = 10 * s;
    const pg = g.createLinearGradient(0, fy, 0, fy + fh);
    pg.addColorStop(0, "rgba(22,28,56,0.92)"); pg.addColorStop(1, "rgba(10,13,28,0.96)");
    g.fillStyle = pg; roundRect(g, fx, fy, fw, fh, 22); g.fill();
    g.restore();
    // 테두리 (시안→보라 그라데이션)
    const bg2 = g.createLinearGradient(fx, fy, fx + fw, fy + fh);
    bg2.addColorStop(0, "rgba(116,192,252,0.55)"); bg2.addColorStop(0.5, "rgba(140,120,255,0.22)"); bg2.addColorStop(1, "rgba(204,93,232,0.55)");
    g.strokeStyle = bg2; g.lineWidth = 2; roundRect(g, fx, fy, fw, fh, 22); g.stroke();
    g.strokeStyle = "rgba(255,255,255,0.06)"; g.lineWidth = 1; roundRect(g, fx + 5, fy + 5, fw - 10, fh - 10, 18); g.stroke();
    // 코너 브래킷
    g.save(); g.lineWidth = 3; g.lineCap = "round";
    const L = 26, o = 3;
    const corners = [[fx - o, fy - o, 1, 1, "#74c0fc"], [fx + fw + o, fy - o, -1, 1, "#9775fa"], [fx - o, fy + fh + o, 1, -1, "#9775fa"], [fx + fw + o, fy + fh + o, -1, -1, "#cc5de8"]];
    for (const [x, y, dx, dy, col] of corners) {
      g.strokeStyle = col; g.shadowColor = col; g.shadowBlur = 10 * s;
      g.beginPath(); g.moveTo(x + dx * L, y); g.lineTo(x + dx * 10, y); g.quadraticCurveTo(x, y, x, y + dy * 10); g.lineTo(x, y + dy * L); g.stroke();
    }
    g.restore();

    // 타일
    for (const cell of b.cells) {
      const isCore = cell.r === 2 && cell.c === 2;
      const { x, y, w, h } = cell;
      const rr = 13;
      // 두께(립)
      g.fillStyle = "rgba(0,0,0,0.55)"; roundRect(g, x, y + 4, w, h, rr); g.fill();
      g.fillStyle = isCore ? "#2a1430" : "#0e1222"; roundRect(g, x, y + 2, w, h, rr); g.fill();
      // 윗면
      const tg = g.createLinearGradient(x, y, x, y + h);
      if (isCore) { tg.addColorStop(0, "#3a1d47"); tg.addColorStop(1, "#1f1030"); }
      else { tg.addColorStop(0, "#252d4d"); tg.addColorStop(1, "#171c33"); }
      g.fillStyle = tg; roundRect(g, x, y, w, h, rr); g.fill();
      // 대각 광택
      const sh = g.createLinearGradient(x, y, x + w * 0.7, y + h * 0.7);
      sh.addColorStop(0, "rgba(255,255,255,0.07)"); sh.addColorStop(0.5, "rgba(255,255,255,0.0)");
      g.fillStyle = sh; roundRect(g, x, y, w, h, rr); g.fill();
      // 상단 하이라이트 엣지
      const eg = g.createLinearGradient(0, y, 0, y + h);
      eg.addColorStop(0, "rgba(255,255,255,0.22)"); eg.addColorStop(0.25, "rgba(255,255,255,0.05)"); eg.addColorStop(1, "rgba(0,0,0,0.25)");
      g.strokeStyle = eg; g.lineWidth = 1.2; roundRect(g, x + 0.6, y + 0.6, w - 1.2, h - 1.2, rr - 0.6); g.stroke();
      // 중앙 소켓 (타워 자리)
      const cx = x + w / 2, cy = y + h / 2, sr = w * 0.34;
      if (!isCore) {
        const sg = g.createRadialGradient(cx, cy - sr * 0.2, sr * 0.2, cx, cy, sr);
        sg.addColorStop(0, "rgba(0,0,0,0.10)"); sg.addColorStop(1, "rgba(0,0,0,0.32)");
        g.fillStyle = sg; g.beginPath(); g.arc(cx, cy, sr, 0, Math.PI * 2); g.fill();
        g.strokeStyle = "rgba(255,255,255,0.07)"; g.lineWidth = 1;
        g.beginPath(); g.arc(cx, cy, sr, Math.PI * 0.15, Math.PI * 0.85); g.stroke();
        g.strokeStyle = "rgba(0,0,0,0.35)";
        g.beginPath(); g.arc(cx, cy, sr, Math.PI * 1.15, Math.PI * 1.85); g.stroke();
        // 리벳 4개
        g.fillStyle = "rgba(255,255,255,0.10)";
        for (const [ox, oy] of [[9, 9], [w - 9, 9], [9, h - 9], [w - 9, h - 9]]) { g.beginPath(); g.arc(x + ox, y + oy, 1.6, 0, Math.PI * 2); g.fill(); }
      } else {
        // 코어 타일: 각인 링
        g.strokeStyle = "rgba(230,120,255,0.18)"; g.lineWidth = 1;
        g.beginPath(); g.arc(cx, cy, w * 0.42, 0, Math.PI * 2); g.stroke();
        g.setLineDash([2, 5]);
        g.beginPath(); g.arc(cx, cy, w * 0.36, 0, Math.PI * 2); g.stroke();
        g.setLineDash([]);
      }
    }
    return c;
  }

  function drawBackground() {
    if (!_bgLayer || _bgLayer.width !== canvas.width || _bgLayer.height !== canvas.height) _bgLayer = buildBgLayer();
    ctx.save();
    ctx.drawImage(_bgLayer, 0, 0, logical.w, logical.h);
    // 앰비언트 파티클 (반짝이는 먼지)
    const now = perfNow() / 1000;
    ctx.globalCompositeOperation = "lighter";
    for (const p of state.bgParticles) {
      const pulse = 0.5 + 0.5 * Math.sin(p.pulse + now * p.pulseSpeed);
      ctx.globalAlpha = p.a * (0.4 + 0.6 * pulse);
      ctx.fillStyle = p.color;
      ctx.beginPath(); ctx.arc(p.x, p.y, p.r * (0.7 + 0.3 * pulse), 0, Math.PI * 2); ctx.fill();
    }
    ctx.restore();
  }

  function drawGrid() {
    const b=state.board;
    if (!_boardLayer || _boardLayer.width !== canvas.width || _boardLayer.height !== canvas.height) _boardLayer = buildBoardLayer();
    ctx.drawImage(_boardLayer, 0, 0, logical.w, logical.h);

    for (const cell of b.cells) {
      const key = cellKey(cell.r, cell.c);
      const hk = hotKindForKey(key);
      if (!hk) continue;
      const pulse = 0.55 + 0.45 * Math.sin(perfNow() / 220 + (cell.r * 7 + cell.c));
      const isAspd = hk === "ASPD";
      const hotRgb = isAspd ? "116,192,252" : "255,212,59";
      const { x, y, w, h } = cell;
      ctx.save();
      // 에너지 필드 (가장자리에서 안쪽으로 번지는 빛)
      const fg = ctx.createRadialGradient(x + w / 2, y + h / 2, w * 0.18, x + w / 2, y + h / 2, w * 0.72);
      fg.addColorStop(0, `rgba(${hotRgb},0.02)`);
      fg.addColorStop(1, `rgba(${hotRgb},${0.20 + 0.12 * pulse})`);
      ctx.fillStyle = fg; roundRect(ctx, x, y, w, h, 13); ctx.fill();
      // 바깥 글로우 + 테두리 (shadowBlur 없이 2겹 스트로크)
      ctx.globalCompositeOperation = "lighter";
      ctx.lineWidth = 5; ctx.strokeStyle = `rgba(${hotRgb},${0.06 + 0.06 * pulse})`;
      roundRect(ctx, x - 1, y - 1, w + 2, h + 2, 14); ctx.stroke();
      ctx.lineWidth = 1.6; ctx.strokeStyle = `rgba(${hotRgb},${0.45 + 0.30 * pulse})`;
      roundRect(ctx, x + 1, y + 1, w - 2, h - 2, 12); ctx.stroke();
      // 코너 마커
      ctx.lineWidth = 2.4; ctx.lineCap = "round"; ctx.strokeStyle = `rgba(${hotRgb},0.95)`;
      const m = 14, q = 5;
      ctx.beginPath();
      ctx.moveTo(x + q, y + q + m); ctx.lineTo(x + q, y + q); ctx.lineTo(x + q + m, y + q);
      ctx.moveTo(x + w - q - m, y + q); ctx.lineTo(x + w - q, y + q); ctx.lineTo(x + w - q, y + q + m);
      ctx.moveTo(x + q, y + h - q - m); ctx.lineTo(x + q, y + h - q); ctx.lineTo(x + q + m, y + h - q);
      ctx.moveTo(x + w - q - m, y + h - q); ctx.lineTo(x + w - q, y + h - q); ctx.lineTo(x + w - q, y + h - q - m);
      ctx.stroke();
      ctx.globalCompositeOperation = "source-over";
      ctx.restore();
    }

    if (state.drag&&state.drag.active&&state.drag.hoverCell) {
      const hc=state.drag.hoverCell; const ok=!!state.drag.hoverValid;
      ctx.save(); ctx.lineWidth=3;
      ctx.strokeStyle=ok?"rgba(99,230,190,0.55)":"rgba(255,107,107,0.45)";
      ctx.fillStyle=ok?"rgba(99,230,190,0.10)":"rgba(255,107,107,0.08)";
      roundRect(ctx,hc.x+2,hc.y+2,hc.w-4,hc.h-4,12); ctx.fill(); ctx.stroke(); ctx.restore();
    }
  }

  function drawPath() {
    const base=state.board.path;
    let px=base.x, py=base.y;
    if (state.pathShiftAnim) {
      const t=clamp(state.pathShiftAnim.t/state.pathShiftAnim.dur,0,1);
      const ease=t*t*(3-2*t);
      px=lerp(state.pathShiftAnim.from.x,state.pathShiftAnim.to.x,ease);
      py=lerp(state.pathShiftAnim.from.y,state.pathShiftAnim.to.y,ease);
    }
    const p={x:px,y:py,w:base.w,h:base.h};

    // ✅ 웨이브 타입별 경로 색상
    const wt = state.roundPhase==="RUN" ? state.currentWaveType : state.nextWaveType;
    const wtInfo = WAVE_TYPE_INFO[wt];
    const laneRgb = (wtInfo && wt !== WAVE_TYPE.NORMAL) ? hexToRgbStr(wtInfo.color) : "102,217,255";
    const now = perfNow() / 1000;
    const R = 26, half = 10;

    ctx.save();
    ctx.lineJoin = "round";
    // ① 함몰된 레인 (어두운 홈)
    ctx.lineWidth = half * 2 + 4; ctx.strokeStyle = "rgba(0,0,0,0.55)";
    roundRect(ctx, p.x, p.y + 2, p.w, p.h, R); ctx.stroke();
    ctx.lineWidth = half * 2; ctx.strokeStyle = "rgba(8,12,28,0.94)";
    roundRect(ctx, p.x, p.y, p.w, p.h, R); ctx.stroke();
    ctx.lineWidth = half * 2 - 6; ctx.strokeStyle = `rgba(${laneRgb},0.07)`;
    roundRect(ctx, p.x, p.y, p.w, p.h, R); ctx.stroke();

    ctx.globalCompositeOperation = "lighter";
    // ② 양쪽 네온 엣지 (넓은 저알파 + 얇은 고알파 = 블룸)
    const edges = [[p.x - half, p.y - half, p.w + half * 2, p.h + half * 2, R + half], [p.x + half, p.y + half, p.w - half * 2, p.h - half * 2, R - half]];
    for (const [ex, ey, ew, eh, er] of edges) {
      ctx.lineWidth = 6; ctx.strokeStyle = `rgba(${laneRgb},0.10)`; roundRect(ctx, ex, ey, ew, eh, er); ctx.stroke();
      ctx.lineWidth = 1.4; ctx.strokeStyle = `rgba(${laneRgb},0.70)`; roundRect(ctx, ex, ey, ew, eh, er); ctx.stroke();
    }
    // ③ 흐르는 에너지 대시 (적 진행 방향)
    ctx.setLineDash([14, 30]); ctx.lineDashOffset = -now * 70; ctx.lineCap = "round";
    ctx.lineWidth = 6; ctx.strokeStyle = `rgba(${laneRgb},0.14)`; roundRect(ctx, p.x, p.y, p.w, p.h, R); ctx.stroke();
    ctx.lineWidth = 2.2; ctx.strokeStyle = `rgba(${laneRgb},0.55)`; roundRect(ctx, p.x, p.y, p.w, p.h, R); ctx.stroke();
    ctx.setLineDash([]); ctx.lineDashOffset = 0;

    // ④ 스폰 포탈 (경로 시작점 = 좌상단)
    const sp = pointOnRect(p, 0);
    const run = state.roundPhase === "RUN";
    const pr = 15 + (run ? 2 * Math.sin(now * 6) : 0);
    const pgr = ctx.createRadialGradient(sp.x, sp.y, 0, sp.x, sp.y, pr * 1.8);
    pgr.addColorStop(0, `rgba(${laneRgb},${run ? 0.55 : 0.30})`); pgr.addColorStop(1, `rgba(${laneRgb},0)`);
    ctx.fillStyle = pgr; ctx.beginPath(); ctx.arc(sp.x, sp.y, pr * 1.8, 0, Math.PI * 2); ctx.fill();
    ctx.lineWidth = 2;
    for (let i = 0; i < 3; i++) {
      const a0 = now * (run ? 3.2 : 1.4) * (i % 2 ? -1 : 1) + i * 2.1;
      ctx.strokeStyle = `rgba(${laneRgb},${0.75 - i * 0.18})`;
      ctx.beginPath(); ctx.arc(sp.x, sp.y, pr * (0.55 + i * 0.22), a0, a0 + Math.PI * 1.2); ctx.stroke();
    }
    ctx.globalCompositeOperation = "source-over";
    ctx.fillStyle = "rgba(4,6,16,0.9)"; ctx.beginPath(); ctx.arc(sp.x, sp.y, pr * 0.38, 0, Math.PI * 2); ctx.fill();
    ctx.restore();
  }

  function hexToRgbStr(hex) {
    const h = String(hex || "").replace("#", "");
    const n = parseInt(h.length === 3 ? h.split("").map(c => c + c).join("") : h.slice(0, 6), 16);
    if (!Number.isFinite(n)) return "102,217,255";
    return `${(n >> 16) & 255},${(n >> 8) & 255},${n & 255}`;
  }

  function drawCore() {
    const c = state.board.core;
    const now = perfNow() / 1000;
    const hpPct = clamp(state.coreHp / (state.coreHpMax || 20), 0, 1);
    const danger = hpPct < 0.30;
    const pulse = 0.5 + 0.5 * Math.sin(now * (danger ? 6.5 : 2.6));
    const coreColor = danger ? "#ff6b6b" : hpPct < 0.60 ? "#ffd43b" : "#63e6be";
    const rgb = danger ? "255,107,107" : hpPct < 0.60 ? "255,212,59" : "99,230,190";
    const r = c.r;

    ctx.save();
    ctx.translate(c.x, c.y);

    // 바닥 광원
    ctx.globalCompositeOperation = "lighter";
    const fl = ctx.createRadialGradient(0, r * 0.4, 0, 0, r * 0.4, r * 2.6);
    fl.addColorStop(0, `rgba(${rgb},${0.30 + 0.12 * pulse})`); fl.addColorStop(1, `rgba(${rgb},0)`);
    ctx.fillStyle = fl; ctx.beginPath(); ctx.arc(0, r * 0.4, r * 2.6, 0, Math.PI * 2); ctx.fill();

    // 확산 링
    for (let i = 0; i < 3; i++) {
      const t = ((now * (danger ? 0.9 : 0.45)) + i / 3) % 1;
      ctx.globalAlpha = (1 - t) * (danger ? 0.45 : 0.25);
      ctx.strokeStyle = coreColor; ctx.lineWidth = 1.5;
      ctx.beginPath(); ctx.ellipse(0, r * 0.9, r * (1.0 + t * 1.6), r * (0.38 + t * 0.6), 0, 0, Math.PI * 2); ctx.stroke();
    }
    ctx.globalAlpha = 1;

    // 룬 링 (회전, 정·역방향)
    ctx.save(); ctx.rotate(now * 0.5);
    ctx.strokeStyle = `rgba(${rgb},0.55)`; ctx.lineWidth = 1.4; ctx.setLineDash([3, 6]);
    ctx.beginPath(); ctx.arc(0, 0, r * 1.95, 0, Math.PI * 2); ctx.stroke();
    ctx.setLineDash([]);
    for (let i = 0; i < 6; i++) {
      const a = i * Math.PI / 3;
      ctx.fillStyle = `rgba(${rgb},0.85)`;
      ctx.beginPath(); ctx.arc(Math.cos(a) * r * 1.95, Math.sin(a) * r * 1.95, 2, 0, Math.PI * 2); ctx.fill();
    }
    ctx.restore();
    ctx.save(); ctx.rotate(-now * 0.8);
    ctx.strokeStyle = `rgba(${rgb},0.35)`; ctx.lineWidth = 2;
    for (let i = 0; i < 3; i++) { const a = i * Math.PI * 2 / 3; ctx.beginPath(); ctx.arc(0, 0, r * 1.6, a, a + 1.2); ctx.stroke(); }
    ctx.restore();
    ctx.globalCompositeOperation = "source-over";

    // 육각 받침대
    const hexPath = (rad, oy = 0) => { ctx.beginPath(); for (let i = 0; i < 6; i++) { const a = Math.PI / 6 + i * Math.PI / 3; const px = Math.cos(a) * rad, py = Math.sin(a) * rad * 0.55 + oy; i ? ctx.lineTo(px, py) : ctx.moveTo(px, py); } ctx.closePath(); };
    hexPath(r * 1.35, r * 1.02); ctx.fillStyle = "#0b0d1c"; ctx.fill();
    hexPath(r * 1.35, r * 0.88);
    const pg = ctx.createLinearGradient(0, r * 0.2, 0, r * 1.6);
    pg.addColorStop(0, "#3b3f66"); pg.addColorStop(1, "#1a1c35");
    ctx.fillStyle = pg; ctx.fill();
    ctx.strokeStyle = `rgba(${rgb},0.65)`; ctx.lineWidth = 1.2; ctx.stroke();

    // 부유 크리스탈 (팔면체)
    const bob = Math.sin(now * 2.2) * r * 0.10;
    const jitter = danger ? (Math.random() - 0.5) * 1.2 : 0;
    ctx.translate(jitter, -r * 0.15 + bob);
    const top = -r * 1.25, bot = r * 0.95, w = r * 0.78, mid = -r * 0.05;
    ctx.save();
    ctx.shadowColor = coreColor; ctx.shadowBlur = 18 + 10 * pulse;
    ctx.fillStyle = coreColor;
    ctx.beginPath(); ctx.moveTo(0, top); ctx.lineTo(w, mid); ctx.lineTo(0, bot); ctx.lineTo(-w, mid); ctx.closePath(); ctx.fill();
    ctx.restore();
    // 면 셰이딩
    const facet = (pts, fill) => { ctx.beginPath(); ctx.moveTo(pts[0][0], pts[0][1]); for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i][0], pts[i][1]); ctx.closePath(); ctx.fillStyle = fill; ctx.fill(); };
    const cx0 = w * 0.18;
    facet([[0, top], [-w, mid], [cx0, mid]], "rgba(255,255,255,0.55)");
    facet([[0, top], [cx0, mid], [w, mid]], "rgba(255,255,255,0.12)");
    facet([[-w, mid], [0, bot], [cx0, mid]], "rgba(0,0,0,0.10)");
    facet([[cx0, mid], [0, bot], [w, mid]], "rgba(0,0,0,0.38)");
    ctx.strokeStyle = "rgba(255,255,255,0.75)"; ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(0, top); ctx.lineTo(w, mid); ctx.lineTo(0, bot); ctx.lineTo(-w, mid); ctx.closePath(); ctx.stroke();
    ctx.strokeStyle = "rgba(255,255,255,0.35)";
    ctx.beginPath(); ctx.moveTo(-w, mid); ctx.lineTo(cx0, mid); ctx.lineTo(w, mid); ctx.moveTo(0, top); ctx.lineTo(cx0, mid); ctx.lineTo(0, bot); ctx.stroke();
    // 반짝임
    const tw = 0.5 + 0.5 * Math.sin(now * 3.1);
    ctx.globalCompositeOperation = "lighter";
    ctx.fillStyle = `rgba(255,255,255,${0.5 + 0.5 * tw})`;
    const sx = -w * 0.35, sy = top * 0.45, ss = 2 + 3 * tw;
    ctx.beginPath(); ctx.moveTo(sx, sy - ss * 2); ctx.lineTo(sx + ss * 0.4, sy); ctx.lineTo(sx, sy + ss * 2); ctx.lineTo(sx - ss * 0.4, sy); ctx.closePath(); ctx.fill();
    ctx.beginPath(); ctx.moveTo(sx - ss * 2, sy); ctx.lineTo(sx, sy + ss * 0.4); ctx.lineTo(sx + ss * 2, sy); ctx.lineTo(sx, sy - ss * 0.4); ctx.closePath(); ctx.fill();
    ctx.globalCompositeOperation = "source-over";
    ctx.restore();

    // HP 숫자 (받침대 앞 배지)
    ctx.save();
    const bx = c.x, by = c.y + r * 1.75;
    const txt = String(state.coreHp);
    ctx.font = "900 13px ui-sans-serif, system-ui";
    const bw = Math.max(26, ctx.measureText(txt).width + 14);
    ctx.fillStyle = "rgba(6,8,20,0.88)"; roundRect(ctx, bx - bw / 2, by - 9, bw, 18, 9); ctx.fill();
    ctx.strokeStyle = `rgba(${rgb},0.85)`; ctx.lineWidth = 1.2; roundRect(ctx, bx - bw / 2, by - 9, bw, 18, 9); ctx.stroke();
    ctx.fillStyle = "#fff"; ctx.textAlign = "center"; ctx.textBaseline = "middle";
    ctx.fillText(txt, bx, by + 0.5);
    ctx.restore();
  }

  // HOT ZONE 라벨 칩 (타워 위에 보이도록 유닛 다음에 그림)
  function drawHotLabels() {
    const ha = state.hotAspdBonus ?? HOTZONE_ASPD_BONUS_BASE;
    const hc = state.hotCritBonus ?? HOTZONE_CRIT_BONUS_BASE;
    ctx.save();
    ctx.font = "800 9px ui-sans-serif, system-ui"; ctx.textAlign = "left"; ctx.textBaseline = "middle";
    for (const cell of state.board.cells) {
      const hk = hotKindForKey(cellKey(cell.r, cell.c));
      if (!hk) continue;
      const isAspd = hk === "ASPD";
      const hotRgb = isAspd ? "116,192,252" : "255,212,59";
      const label = isAspd ? `⚡+${Math.round(ha * 100)}%` : `✦+${Math.round(hc * 100)}%p`;
      const tw = ctx.measureText(label).width + 8;
      const x = cell.x + 3, y = cell.y + 3;
      ctx.fillStyle = "rgba(6,10,24,0.85)"; roundRect(ctx, x, y, tw, 13, 6.5); ctx.fill();
      ctx.strokeStyle = `rgba(${hotRgb},0.7)`; ctx.lineWidth = 1; roundRect(ctx, x, y, tw, 13, 6.5); ctx.stroke();
      ctx.fillStyle = `rgb(${hotRgb})`; ctx.fillText(label, x + 4, y + 7);
    }
    ctx.restore();
  }

  function drawUnits() {
    for (const [key, u] of state.units) drawUnit(u, key===state.selectedKey);
    if (state.drag&&state.drag.active&&state.drag.unit) drawUnitGhost(state.drag.unit,state.drag.x,state.drag.y);
  }

  function drawUnit(u, selected) {
    const col    = rarityColor(u.itemRarity);
    const cell   = state.board.cell;
    const baseR  = cell * 0.36;  // drawTurret 기지 반지름
    const topOff = cell * 0.05;  // drawTurret translate(0, -topOff)
    const key    = cellKey(u.r, u.c);
    const hk     = hotKindForKey(key);
    const hotMul = hotMulForKey(key);

    ctx.save(); ctx.translate(snap(u.x), snap(u.y));
    const kick = u.kick || 0;
    const kickScale = 1 + kick * 0.22;

    // 선택: 사거리 원 + 원형 선택 링 (kick 전)
    if (selected) {
      const auraRangeMul = u.auraOn ? (u.auraRangeMul ?? 1.0) : 1.0;
      const rangePx = (u.rangeCells || 0) * state.board.pxPerCell * auraRangeMul;
      if (rangePx > 4) {
        ctx.save(); ctx.globalAlpha = 1;
        ctx.beginPath(); ctx.arc(0, 0, rangePx, 0, Math.PI * 2);
        ctx.fillStyle = "rgba(99,230,190,0.12)"; ctx.fill();
        ctx.lineWidth = 2; ctx.strokeStyle = "rgba(99,230,190,0.26)"; ctx.stroke();
        ctx.restore();
      }
      ctx.save();
      ctx.strokeStyle = "rgba(255,255,255,0.70)";
      ctx.lineWidth = 2.5;
      ctx.shadowColor = "rgba(255,255,255,0.85)";
      ctx.shadowBlur = 16;
      ctx.beginPath(); ctx.arc(0, -topOff, baseR * 1.38, 0, Math.PI * 2); ctx.stroke();
      ctx.restore();
    }

    if (kickScale !== 1) ctx.scale(kickScale, kickScale);

    // 오라 링 (지원 타워)
    if (u.auraOn) {
      ctx.save();
      ctx.globalCompositeOperation = "lighter";
      ctx.rotate(perfNow() / 1400);
      ctx.strokeStyle = "rgba(99,230,190,0.16)"; ctx.lineWidth = 5;
      ctx.beginPath(); ctx.arc(0, 0, cell * 0.46, 0, Math.PI * 2); ctx.stroke();
      ctx.strokeStyle = "rgba(99,230,190,0.55)"; ctx.lineWidth = 1.5; ctx.setLineDash([6, 8]);
      ctx.beginPath(); ctx.arc(0, 0, cell * 0.46, 0, Math.PI * 2); ctx.stroke();
      ctx.restore();
    }

    // ✦ 포탑 본체
    drawTurret(u, col);

    // HOT ZONE 배지 (하단 다이아 핍)
    if (hk) {
      const pulse = 0.55 + 0.45 * Math.sin(perfNow() / 210 + (u.r * 3 + u.c));
      ctx.save();
      const pip = (px, col) => { ctx.fillStyle = col; ctx.beginPath(); ctx.moveTo(px, cell * 0.33); ctx.lineTo(px + 4, cell * 0.37); ctx.lineTo(px, cell * 0.41); ctx.lineTo(px - 4, cell * 0.37); ctx.closePath(); ctx.fill(); };
      ctx.shadowColor = hk === "ASPD" ? "#74c0fc" : "#ffd43b"; ctx.shadowBlur = 6 * pulse;
      pip(hotMul > 1 ? -5 : 0, hk === "ASPD" ? "#a5d8ff" : "#ffe066");
      if (hotMul > 1) pip(5, "rgba(255,255,255,0.9)");
      ctx.restore();
    }


    // 리로드/과열 바 (포탑 위)
    const barW = cell * 0.62, barH = 5, bx = -barW / 2, by = -baseR - topOff - 10;
    if (u.reloadT > 0 && u.reloadTime > 0) {
      const p = clamp(1 - u.reloadT / u.reloadTime, 0, 1);
      ctx.save(); ctx.globalAlpha = 0.95;
      ctx.fillStyle = "rgba(0,0,0,0.55)"; roundRect(ctx, bx, by, barW, barH, 2); ctx.fill();
      ctx.fillStyle = "rgba(99,230,190,0.75)"; roundRect(ctx, bx, by, barW * p, barH, 2); ctx.fill(); ctx.restore();
    } else if (u.overheatT > 0 && u.overheatCool > 0) {
      const p = clamp(1 - u.overheatT / u.overheatCool, 0, 1);
      ctx.save(); ctx.globalAlpha = 0.95;
      ctx.fillStyle = "rgba(0,0,0,0.55)"; roundRect(ctx, bx, by, barW, barH, 2); ctx.fill();
      ctx.fillStyle = "rgba(255,170,120,0.70)"; roundRect(ctx, bx, by, barW * p, barH, 2); ctx.fill(); ctx.restore();
    }
    ctx.restore();
  }

  function drawUnitGhost(u, x, y) {
    const col = rarityColor(u.itemRarity);
    const rangePx = (u.rangeCells || 0) * state.board.pxPerCell;
    ctx.save();
    ctx.globalAlpha = 0.52;
    ctx.translate(snap(x), snap(y));
    if (rangePx > 4) {
      ctx.beginPath(); ctx.arc(0, 0, rangePx, 0, Math.PI * 2);
      ctx.fillStyle = "rgba(99,230,190,0.10)"; ctx.fill();
      ctx.lineWidth = 2; ctx.strokeStyle = "rgba(99,230,190,0.22)"; ctx.stroke();
    }
    drawTurret(u, col);
    ctx.restore();
  }

  // ── 중세 판타지 타워 (워크래프트3 휴먼 스타일) ──────────────
  // hex 밝기 조절 헬퍼
  function hexAdj(hex, amt) {
    const n = parseInt(hex.replace("#",""), 16);
    const r = clamp(((n>>16)&0xff)+amt, 0, 255);
    const g = clamp(((n>>8)&0xff)+amt, 0, 255);
    const b = clamp((n&0xff)+amt, 0, 255);
    return `rgb(${r},${g},${b})`;
  }

  function drawTurret(u, accent) {
    const cell = state.board.cell;
    const rrank = rarityRank(u.itemRarity);
    const sizeBoost = [1.0, 1.06, 1.12, 1.18, 1.24, 1.30][rrank] ?? 1.0;
    const R = cell * 0.235 * sizeBoost;  // 타워 외곽 반지름
    const now = perfNow() / 1000;

    // 타입별: 돌 기조색, 액센트 컬러, 상단 장식 종류
    const TCFG = {
      SNIPER:      { stone: "#364428", acc: "#74b816", cap: "arrow"   },
      SHOTGUN:     { stone: "#442828", acc: "#f03e3e", cap: "scatter" },
      FROST:       { stone: "#1e2e4c", acc: "#74c0fc", cap: "ice"     },
      TESLA:       { stone: "#2e2c00", acc: "#f59f00", cap: "bolt"    },
      MORTAR:      { stone: "#2c1244", acc: "#cc5de8", cap: "bowl"    },
      BARRAGE:     { stone: "#3c2c00", acc: "#ffa94d", cap: "volley"  },
      CANNON:      { stone: "#3a2000", acc: "#fd7e14", cap: "cannon"  },
      GATLING:     { stone: "#3a2200", acc: "#ff9240", cap: "spin"    },
      BERSERKER:   { stone: "#3a0000", acc: "#ff4444", cap: "blades"  },
      EXECUTIONER: { stone: "#280808", acc: "#c92a2a", cap: "scythe"  },
      GIANTSLAYER: { stone: "#301c00", acc: "#ffd43b", cap: "hammer"  },
      PINBALL:     { stone: "#002c38", acc: "#22b8cf", cap: "orb"     },
      RADAR:       { stone: "#180038", acc: "#b197fc", cap: "eye"     },
    };
    const cfg = TCFG[u.type] ?? { stone: "#2a3040", acc: accent, cap: "orb" };

    ctx.save();

    // ① 받침대 (정적 → 스프라이트 캐시)
    const rcol = rarityColor(u.itemRarity);
    const ped = getSprite(`ped|${rrank}|${cell}`, cell * 0.5, (g, sc) => drawPedestal(g, sc, cell, rrank, rcol));
    blitSprite(ped, 0, 0);

    // ① 바닥 마법진 (레어리티 구분 — 타워 아래에 그려짐)
    // mc = 셀 절반 - 여백 → 마법진이 절대로 인접 칸에 침범하지 않음
    if (rrank >= 1) {
      const rc = rarityColor(u.itemRarity);
      const mc = cell * 0.44; // 최대 허용 반지름 (셀 절반=48px 보다 작음)
      ctx.save();
      ctx.shadowColor = rc;

      // 공통: 기본 링 (베이스)
      const basePulse = 0.55 + 0.45 * Math.sin(now * 1.8);
      const r0 = mc * 0.62; // 기본 링 반지름
      ctx.strokeStyle = rc; ctx.lineWidth = 2.0;
      ctx.globalAlpha = ([0,0.40,0.52,0.60,0.66,0.74][rrank] ?? 0.40) * (rrank === 1 ? basePulse : 1);
      ctx.shadowBlur = [0,10,13,15,17,20][rrank] ?? 10;
      ctx.beginPath(); ctx.arc(0, 0, r0, 0, Math.PI*2); ctx.stroke();
      ctx.globalAlpha = 1; ctx.shadowBlur = 0;

      if (rrank >= 2) {
        // RARE: 회전 틱마크 16개 + 외부 점선 링
        const r1 = mc * 0.80;
        const tickRot = now * 0.55;
        ctx.save(); ctx.rotate(tickRot);
        ctx.strokeStyle = rc; ctx.lineWidth = 1.4;
        ctx.shadowColor = rc; ctx.shadowBlur = 7;
        ctx.globalAlpha = 0.48;
        for (let i = 0; i < 16; i++) {
          const a = (i / 16) * Math.PI * 2;
          const ri = r0 * (i % 2 === 0 ? 1.0 : 1.06);
          ctx.beginPath();
          ctx.moveTo(Math.cos(a)*ri, Math.sin(a)*ri);
          ctx.lineTo(Math.cos(a)*(ri + mc*0.09), Math.sin(a)*(ri + mc*0.09));
          ctx.stroke();
        }
        ctx.restore();
        ctx.globalAlpha = 0.36;
        ctx.lineWidth = 1.1; ctx.shadowBlur = 5;
        ctx.setLineDash([4, 5]);
        ctx.beginPath(); ctx.arc(0, 0, r1, 0, Math.PI*2); ctx.stroke();
        ctx.setLineDash([]);
        ctx.globalAlpha = 1; ctx.shadowBlur = 0;
      }

      if (rrank >= 3) {
        // LEGENDARY: 6각 별 (헥사그램)
        const r2 = mc * 0.78;
        const starRot = now * 0.42;
        ctx.save(); ctx.rotate(starRot);
        ctx.strokeStyle = rc; ctx.lineWidth = 1.6;
        ctx.shadowColor = rc; ctx.shadowBlur = 12;
        ctx.globalAlpha = 0.62;
        ctx.beginPath();
        for (let i = 0; i < 12; i++) {
          const a = (i / 12) * Math.PI * 2;
          const rad = i % 2 === 0 ? r2 : r2 * 0.52;
          i === 0 ? ctx.moveTo(Math.cos(a)*rad, Math.sin(a)*rad)
                  : ctx.lineTo(Math.cos(a)*rad, Math.sin(a)*rad);
        }
        ctx.closePath(); ctx.stroke();
        ctx.restore();
        ctx.globalAlpha = 1; ctx.shadowBlur = 0;
      }

      if (rrank >= 4) {
        // UNIQUE: 역방향 팔각형 + 보조 링
        const r3 = mc * 0.92;
        const octRot = -now * 0.60;
        ctx.save(); ctx.rotate(octRot);
        ctx.strokeStyle = rc; ctx.lineWidth = 1.4;
        ctx.shadowColor = rc; ctx.shadowBlur = 14;
        ctx.globalAlpha = 0.55;
        ctx.beginPath();
        for (let i = 0; i < 8; i++) {
          const a = (i / 8) * Math.PI * 2;
          i === 0 ? ctx.moveTo(Math.cos(a)*r3, Math.sin(a)*r3)
                  : ctx.lineTo(Math.cos(a)*r3, Math.sin(a)*r3);
        }
        ctx.closePath(); ctx.stroke();
        ctx.restore();
        ctx.strokeStyle = rc; ctx.lineWidth = 1.6;
        ctx.globalAlpha = 0.40; ctx.shadowBlur = 8;
        ctx.beginPath(); ctx.arc(0, 0, r3, 0, Math.PI*2); ctx.stroke();
        ctx.globalAlpha = 1; ctx.shadowBlur = 0;
      }

      if (rrank >= 5) {
        // MYTHIC: 12각 별 + 펄싱 최외곽 오라 (셀 경계 내)
        const mythPulse = 0.55 + 0.45 * Math.sin(now * 2.8);
        const r4 = mc * 0.78;
        const mRot = now * 0.80;
        ctx.save(); ctx.rotate(mRot);
        ctx.strokeStyle = rc; ctx.lineWidth = 1.8;
        ctx.shadowColor = rc; ctx.shadowBlur = 16;
        ctx.globalAlpha = 0.70;
        ctx.beginPath();
        for (let i = 0; i < 24; i++) {
          const a = (i / 24) * Math.PI * 2;
          const rad = i % 2 === 0 ? r4 : r4 * 0.60;
          i === 0 ? ctx.moveTo(Math.cos(a)*rad, Math.sin(a)*rad)
                  : ctx.lineTo(Math.cos(a)*rad, Math.sin(a)*rad);
        }
        ctx.closePath(); ctx.stroke();
        ctx.restore();
        // 펄싱 오라 (mc가 최대치 — 셀 딱 맞음)
        ctx.strokeStyle = rc;
        ctx.globalAlpha = 0.28 + 0.26 * mythPulse;
        ctx.lineWidth = 3.0; ctx.shadowBlur = 22;
        ctx.beginPath(); ctx.arc(0, 0, mc, 0, Math.PI*2); ctx.stroke();
        ctx.globalAlpha = 1; ctx.shadowBlur = 0;
      }

      ctx.restore();
    }

    // ②~⑤ 타워 몸체 (정적 → 스프라이트 캐시)
    const iR = R * 0.55;
    const body = getSprite(`tw|${u.type}|${cfg.stone}|${cfg.acc}|${R.toFixed(2)}`, R * 1.6, (g, sc) => drawTurretBody(g, sc, cfg, R));
    blitSprite(body, 0, 0);

    // ⑦ 상단 장식 (타입별, aimAngle 회전)
    ctx.save();
    ctx.rotate(u.aimAngle || 0);
    drawTowerCap(cfg.cap, cfg.acc, iR, now);
    ctx.restore();

    ctx.restore();
  }

  // 타워 받침대: 팔각 금속 플레이트 + 레어리티 보석
  function drawPedestal(g, sc, cell, rrank, rcol) {
    const P = cell * 0.385;
    const oct = (rad, oy = 0) => { g.beginPath(); for (let i = 0; i < 8; i++) { const a = Math.PI / 8 + i * Math.PI / 4; const x = Math.cos(a) * rad, y = Math.sin(a) * rad + oy; i ? g.lineTo(x, y) : g.moveTo(x, y); } g.closePath(); };
    // 그림자 + 두께
    g.save(); g.shadowColor = "rgba(0,0,0,0.7)"; g.shadowBlur = 10 * sc; g.shadowOffsetY = 4 * sc;
    oct(P, 3); g.fillStyle = "#070912"; g.fill(); g.restore();
    // 윗면
    oct(P);
    const pg = g.createLinearGradient(0, -P, 0, P);
    pg.addColorStop(0, "#3a4266"); pg.addColorStop(0.5, "#262c47"); pg.addColorStop(1, "#171b30");
    g.fillStyle = pg; g.fill();
    // 베벨 테두리
    const eg = g.createLinearGradient(0, -P, 0, P);
    eg.addColorStop(0, "rgba(255,255,255,0.35)"); eg.addColorStop(0.5, "rgba(255,255,255,0.06)"); eg.addColorStop(1, "rgba(0,0,0,0.45)");
    g.strokeStyle = eg; g.lineWidth = 1.5; oct(P - 0.75); g.stroke();
    // 안쪽 홈
    g.strokeStyle = "rgba(0,0,0,0.35)"; g.lineWidth = 1; oct(P * 0.80); g.stroke();
    g.strokeStyle = "rgba(255,255,255,0.06)"; oct(P * 0.80 + 1); g.stroke();
    // 레어리티 보석 (대각 4곳) + 노멀은 볼트
    const gemCount = rrank >= 1 ? 4 : 0;
    for (let i = 0; i < 4; i++) {
      const a = Math.PI / 4 + i * Math.PI / 2;
      const x = Math.cos(a) * P * 0.90, y = Math.sin(a) * P * 0.90;
      if (gemCount) {
        g.save(); g.shadowColor = rcol; g.shadowBlur = (6 + rrank * 2) * sc;
        g.fillStyle = rcol; g.beginPath(); g.moveTo(x, y - 3.2); g.lineTo(x + 2.6, y); g.lineTo(x, y + 3.2); g.lineTo(x - 2.6, y); g.closePath(); g.fill();
        g.restore();
        g.fillStyle = "rgba(255,255,255,0.8)"; g.beginPath(); g.arc(x - 0.6, y - 1, 0.8, 0, Math.PI * 2); g.fill();
      } else {
        g.fillStyle = "rgba(0,0,0,0.45)"; g.beginPath(); g.arc(x, y + 0.5, 1.8, 0, Math.PI * 2); g.fill();
        g.fillStyle = "rgba(200,210,235,0.35)"; g.beginPath(); g.arc(x, y, 1.6, 0, Math.PI * 2); g.fill();
      }
    }
  }

  // 타워 몸체 (돌 기단 + 컬러 테두리 + 성가퀴 + 내부)
  function drawTurretBody(g, sc, cfg, R) {
    // ② 외벽 베이스 (어두운 외곽)
    g.fillStyle = hexAdj(cfg.stone, -45);
    g.shadowColor = cfg.acc; g.shadowBlur = 11 * sc;
    g.beginPath(); g.arc(0, 0, R, 0, Math.PI*2); g.fill();
    g.shadowBlur = 0;

    // 돌 표면 셀-쉐이드
    const sg = g.createRadialGradient(-R*0.28, -R*0.30, 0, R*0.10, R*0.10, R*1.85);
    sg.addColorStop(0,    hexAdj(cfg.stone,  60));
    sg.addColorStop(0.45, cfg.stone);
    sg.addColorStop(1,    hexAdj(cfg.stone, -55));
    g.fillStyle = sg;
    g.beginPath(); g.arc(0, 0, R, 0, Math.PI*2); g.fill();

    // 돌 줄눈 (원형 라인)
    g.strokeStyle = "rgba(0,0,0,0.28)"; g.lineWidth = 1.2;
    g.beginPath(); g.arc(0, 0, R*0.70, 0, Math.PI*2); g.stroke();
    g.strokeStyle = "rgba(0,0,0,0.18)"; g.lineWidth = 0.8;
    g.beginPath(); g.arc(0, 0, R*0.42, 0, Math.PI*2); g.stroke();

    // ③ 외벽 컬러 테두리
    g.strokeStyle = cfg.acc; g.lineWidth = 2.4;
    g.shadowColor = cfg.acc; g.shadowBlur = 10 * sc;
    g.beginPath(); g.arc(0, 0, R, 0, Math.PI*2); g.stroke();
    g.shadowBlur = 0;

    // ④ 성가퀴 (crenellations — 8개 흉벽 돌출)
    const cN = 8;
    const cW = R * 0.19, cH = R * 0.18;
    for (let i = 0; i < cN; i++) {
      const ang = (i / cN) * Math.PI * 2 - Math.PI / 8;
      g.save();
      g.rotate(ang);
      // 흉벽 블록
      g.fillStyle = hexAdj(cfg.stone, 30);
      g.shadowColor = cfg.acc; g.shadowBlur = 3 * sc;
      roundRect(g, R - cH * 0.5, -cW * 0.5, cH, cW, cW * 0.25); g.fill();
      // 흉벽 윗면 하이라이트
      g.fillStyle = hexAdj(cfg.stone, 65);
      g.shadowBlur = 0;
      roundRect(g, R - cH * 0.5, -cW * 0.5, cH * 0.28, cW, cW * 0.22); g.fill();
      // 흉벽 테두리
      g.strokeStyle = "rgba(0,0,0,0.35)"; g.lineWidth = 0.8;
      roundRect(g, R - cH * 0.5, -cW * 0.5, cH, cW, cW * 0.25); g.stroke();
      g.restore();
    }
    g.shadowBlur = 0;

    // ⑤ 내부 바닥 (타워 내부 — 어두운 원)
    const iR = R * 0.55;
    const ig = g.createRadialGradient(-iR*0.15, -iR*0.18, 0, 0, 0, iR);
    ig.addColorStop(0, hexAdj(cfg.stone, -20));
    ig.addColorStop(1, hexAdj(cfg.stone, -60));
    g.fillStyle = ig;
    g.beginPath(); g.arc(0, 0, iR, 0, Math.PI*2); g.fill();
    // 내부 링 장식
    g.strokeStyle = "rgba(255,255,255,0.09)"; g.lineWidth = 1;
    g.beginPath(); g.arc(0, 0, iR*0.65, 0, Math.PI*2); g.stroke();

    const ig2 = g.createRadialGradient(-iR * 0.3, -iR * 0.3, 0, 0, 0, iR);
    ig2.addColorStop(0, "rgba(255,255,255,0.10)"); ig2.addColorStop(1, "rgba(255,255,255,0)");
    g.fillStyle = ig2; g.beginPath(); g.arc(0, 0, iR, 0, Math.PI * 2); g.fill();
    // 상단 스펙큘러 하이라이트
    g.strokeStyle = "rgba(255,255,255,0.35)"; g.lineWidth = 1.2;
    g.beginPath(); g.arc(0, 0, R - 1.5, Math.PI * 1.08, Math.PI * 1.62); g.stroke();
  }

  // 타워 상단 타입별 장식 렌더링
  function drawTowerCap(type, color, r, now) {
    ctx.shadowColor = color; ctx.shadowBlur = 12;
    ctx.fillStyle = color;
    ctx.strokeStyle = color;
    ctx.lineCap = "round"; ctx.lineJoin = "round";

    switch (type) {
      case "arrow": {
        // 저격탑: 조준 화살표
        ctx.lineWidth = r * 0.20;
        ctx.beginPath(); ctx.moveTo(-r*0.28, 0); ctx.lineTo(r*0.46, 0); ctx.stroke();
        ctx.lineWidth = r * 0.18;
        ctx.beginPath(); ctx.moveTo(r*0.46, 0); ctx.lineTo(r*0.16, -r*0.30); ctx.stroke();
        ctx.beginPath(); ctx.moveTo(r*0.46, 0); ctx.lineTo(r*0.16, r*0.30); ctx.stroke();
        // 화살 꽁지 깃
        ctx.lineWidth = r * 0.10;
        ctx.beginPath(); ctx.moveTo(-r*0.20, 0); ctx.lineTo(-r*0.38, -r*0.18); ctx.stroke();
        ctx.beginPath(); ctx.moveTo(-r*0.20, 0); ctx.lineTo(-r*0.38, r*0.18); ctx.stroke();
        break;
      }
      case "scatter": {
        // 산탄탑: 3개 방사 화살
        for (const ang of [-0.40, 0, 0.40]) {
          ctx.save(); ctx.rotate(ang);
          ctx.lineWidth = r * 0.16;
          ctx.beginPath(); ctx.moveTo(r*0.04, 0); ctx.lineTo(r*0.52, 0); ctx.stroke();
          ctx.lineWidth = r * 0.12;
          ctx.beginPath(); ctx.moveTo(r*0.52, 0); ctx.lineTo(r*0.30, -r*0.22); ctx.stroke();
          ctx.beginPath(); ctx.moveTo(r*0.52, 0); ctx.lineTo(r*0.30, r*0.22); ctx.stroke();
          ctx.restore();
        }
        break;
      }
      case "ice": {
        // 프로스트탑: 6각 눈송이
        for (let i = 0; i < 6; i++) {
          ctx.save(); ctx.rotate((i / 6) * Math.PI * 2);
          ctx.lineWidth = r * 0.15;
          ctx.beginPath(); ctx.moveTo(0, 0); ctx.lineTo(r*0.50, 0); ctx.stroke();
          ctx.lineWidth = r * 0.10;
          ctx.beginPath(); ctx.moveTo(r*0.26, 0); ctx.lineTo(r*0.42, -r*0.18); ctx.stroke();
          ctx.beginPath(); ctx.moveTo(r*0.26, 0); ctx.lineTo(r*0.42, r*0.18); ctx.stroke();
          ctx.restore();
        }
        // 중심 보석
        ctx.shadowBlur = 18;
        ctx.beginPath(); ctx.arc(0, 0, r*0.18, 0, Math.PI*2); ctx.fill();
        ctx.fillStyle = "rgba(255,255,255,0.80)";
        ctx.shadowBlur = 0;
        ctx.beginPath(); ctx.arc(-r*0.05, -r*0.05, r*0.07, 0, Math.PI*2); ctx.fill();
        break;
      }
      case "bolt": {
        // 테슬라탑: 번개 볼트
        ctx.lineWidth = r * 0.16;
        ctx.beginPath();
        ctx.moveTo(-r*0.08, -r*0.46);
        ctx.lineTo(r*0.18,  -r*0.04);
        ctx.lineTo(-r*0.02, -r*0.04);
        ctx.lineTo(r*0.10,   r*0.46);
        ctx.lineTo(-r*0.20,  r*0.02);
        ctx.lineTo(r*0.00,   r*0.02);
        ctx.closePath();
        ctx.stroke();
        ctx.globalAlpha = 0.45; ctx.fill(); ctx.globalAlpha = 1;
        break;
      }
      case "bowl": {
        // 모르타르탑: 박격포 그릇
        ctx.lineWidth = r * 0.22; ctx.lineCap = "butt";
        ctx.beginPath(); ctx.arc(0, r*0.08, r*0.34, Math.PI, 0, false); ctx.stroke();
        ctx.lineWidth = r * 0.18; ctx.lineCap = "round";
        ctx.beginPath(); ctx.moveTo(-r*0.38, r*0.08); ctx.lineTo(r*0.38, r*0.08); ctx.stroke();
        // 포탄
        ctx.shadowBlur = 14;
        ctx.beginPath(); ctx.arc(0, -r*0.26, r*0.16, 0, Math.PI*2); ctx.fill();
        break;
      }
      case "volley": {
        // 바라지탑: 4방향 화살 (일제사격)
        for (let i = 0; i < 4; i++) {
          const a = -0.60 + i * 0.42;
          ctx.save(); ctx.rotate(a - Math.PI/2);
          ctx.lineWidth = r * 0.13;
          ctx.beginPath(); ctx.moveTo(0, 0); ctx.lineTo(r*0.50, 0); ctx.stroke();
          ctx.lineWidth = r * 0.10;
          ctx.beginPath(); ctx.moveTo(r*0.50, 0); ctx.lineTo(r*0.30, -r*0.20); ctx.stroke();
          ctx.beginPath(); ctx.moveTo(r*0.50, 0); ctx.lineTo(r*0.30, r*0.20); ctx.stroke();
          ctx.restore();
        }
        break;
      }
      case "cannon": {
        // 캐논탑: 두꺼운 포신
        ctx.lineWidth = r * 0.40; ctx.lineCap = "round";
        ctx.beginPath(); ctx.moveTo(-r*0.16, 0); ctx.lineTo(r*0.44, 0); ctx.stroke();
        // 포구 링 (밝은)
        ctx.lineWidth = r * 0.13; ctx.strokeStyle = hexAdj(color.startsWith("rgb") ? "#fd7e14" : color, 60);
        ctx.lineCap = "butt";
        ctx.beginPath(); ctx.arc(r*0.44, 0, r*0.22, 0, Math.PI*2); ctx.stroke();
        // 밴드 장식
        ctx.strokeStyle = "rgba(0,0,0,0.28)"; ctx.lineWidth = r*0.10;
        for (const t of [0.08, 0.28, 0.52]) {
          const xx = -r*0.16 + (r*0.60)*t;
          ctx.beginPath(); ctx.moveTo(xx, -r*0.20); ctx.lineTo(xx, r*0.20); ctx.stroke();
        }
        break;
      }
      case "spin": {
        // 개틀링탑: 회전 3포신 + 중심 허브
        const spinAng = now * 5.0;
        for (let i = 0; i < 3; i++) {
          ctx.save(); ctx.rotate(spinAng + (i / 3) * Math.PI * 2);
          ctx.lineWidth = r * 0.18;
          ctx.beginPath(); ctx.moveTo(0, 0); ctx.lineTo(r*0.50, 0); ctx.stroke();
          ctx.restore();
        }
        ctx.shadowBlur = 16;
        ctx.beginPath(); ctx.arc(0, 0, r*0.18, 0, Math.PI*2); ctx.fill();
        ctx.fillStyle = "rgba(255,255,255,0.80)";
        ctx.shadowBlur = 0;
        ctx.beginPath(); ctx.arc(0, 0, r*0.07, 0, Math.PI*2); ctx.fill();
        break;
      }
      case "blades": {
        // 광전사탑: 교차 검 X
        for (const a of [-Math.PI/4, Math.PI/4]) {
          ctx.save(); ctx.rotate(a);
          ctx.lineWidth = r * 0.18;
          ctx.beginPath(); ctx.moveTo(-r*0.48, 0); ctx.lineTo(r*0.48, 0); ctx.stroke();
          // 검날 끝 뾰족
          ctx.beginPath();
          ctx.moveTo(r*0.48, 0); ctx.lineTo(r*0.38, -r*0.14); ctx.lineTo(r*0.60, 0); ctx.lineTo(r*0.38, r*0.14);
          ctx.closePath(); ctx.fill();
          ctx.restore();
        }
        break;
      }
      case "scythe": {
        // 처형자탑: 낫 (큰 곡선)
        ctx.lineWidth = r * 0.16;
        ctx.beginPath(); ctx.moveTo(-r*0.10, r*0.44); ctx.lineTo(-r*0.10, -r*0.38); ctx.stroke(); // 자루
        ctx.lineWidth = r * 0.20;
        ctx.beginPath(); ctx.arc(-r*0.10, -r*0.08, r*0.36, -Math.PI*0.85, -Math.PI*0.10); ctx.stroke(); // 날
        // 날 끝
        ctx.shadowBlur = 18;
        ctx.beginPath(); ctx.arc(r*0.25, -r*0.38, r*0.10, 0, Math.PI*2); ctx.fill();
        break;
      }
      case "hammer": {
        // 자이언트슬레이어탑: 전쟁 해머
        ctx.lineWidth = r * 0.18;
        ctx.beginPath(); ctx.moveTo(-r*0.08, r*0.38); ctx.lineTo(r*0.08, -r*0.28); ctx.stroke(); // 자루
        // 해머 헤드
        ctx.shadowBlur = 16;
        roundRect(ctx, r*0.00, -r*0.50, r*0.40, r*0.24, r*0.06); ctx.fill();
        // 헤드 하이라이트
        ctx.fillStyle = "rgba(255,255,255,0.30)";
        ctx.shadowBlur = 0;
        roundRect(ctx, r*0.00, -r*0.50, r*0.40, r*0.08, r*0.04); ctx.fill();
        break;
      }
      case "orb": {
        // 핀볼탑: 빛나는 마법 구체
        const pulse = 0.80 + 0.20 * Math.sin(now * 3.0);
        const og = ctx.createRadialGradient(-r*0.12, -r*0.14, 0, 0, 0, r*0.42*pulse);
        og.addColorStop(0, "rgba(255,255,255,0.95)");
        og.addColorStop(0.38, color);
        og.addColorStop(1, "rgba(0,0,0,0.05)");
        ctx.fillStyle = og;
        ctx.shadowBlur = 16 * pulse;
        ctx.beginPath(); ctx.arc(0, 0, r*0.42*pulse, 0, Math.PI*2); ctx.fill();
        ctx.fillStyle = "rgba(255,255,255,0.55)";
        ctx.shadowBlur = 0;
        ctx.beginPath(); ctx.arc(-r*0.11, -r*0.13, r*0.10, 0, Math.PI*2); ctx.fill();
        break;
      }
      case "eye": {
        // 레이더탑: 수정구슬 + 감지 파장
        // 외곽 링
        ctx.lineWidth = r * 0.15;
        ctx.beginPath(); ctx.arc(0, 0, r*0.38, 0, Math.PI*2); ctx.stroke();
        // 구슬
        const eg = ctx.createRadialGradient(-r*0.10, -r*0.10, 0, 0, 0, r*0.24);
        eg.addColorStop(0, "rgba(255,255,255,0.90)");
        eg.addColorStop(0.5, color);
        eg.addColorStop(1, "rgba(0,0,0,0.20)");
        ctx.fillStyle = eg; ctx.shadowBlur = 18;
        ctx.beginPath(); ctx.arc(0, 0, r*0.24, 0, Math.PI*2); ctx.fill();
        // 회전 스캔선 3개
        ctx.strokeStyle = color; ctx.lineWidth = r*0.08; ctx.globalAlpha = 0.60;
        ctx.shadowBlur = 6;
        for (let i = 0; i < 3; i++) {
          const a = now * 2.0 + (i / 3) * Math.PI * 2;
          ctx.beginPath();
          ctx.moveTo(r*0.30*Math.cos(a), r*0.30*Math.sin(a));
          ctx.lineTo(r*0.58*Math.cos(a), r*0.58*Math.sin(a));
          ctx.stroke();
        }
        ctx.globalAlpha = 1;
        break;
      }
      default: {
        ctx.shadowBlur = 14;
        ctx.beginPath(); ctx.arc(0, 0, r*0.36, 0, Math.PI*2); ctx.fill();
      }
    }
    ctx.shadowBlur = 0;
    ctx.lineCap = "butt";
  }

  function drawEnemies() { for (const en of state.enemies) drawEnemy(en); }

  function drawEnemy(en) {
    const flash = en.hitFlash;
    const isElite = en.type === ENEMY_TYPES.ELITE;
    const isBoss = en.isBoss;
    const r = en.radius;
    const now = perfNow() / 1000;
    const animSeed = en.animSeed ?? 0;

    ctx.save();
    ctx.translate(snap(en.x), snap(en.y));

    // ── 보스: 외곽 회전 장식 링 ──
    if (isBoss) {
      const angle = now * 0.9 + animSeed;
      ctx.save();
      ctx.rotate(angle);
      ctx.strokeStyle = "rgba(255,212,59,0.40)";
      ctx.lineWidth = 2.5;
      ctx.shadowColor = "rgba(255,212,59,0.60)";
      ctx.shadowBlur = 10;
      ctx.setLineDash([6, 8]);
      ctx.beginPath(); ctx.arc(0, 0, r * 1.68, 0, Math.PI * 2); ctx.stroke();
      ctx.setLineDash([]);
      ctx.restore();
      // 역방향 링
      ctx.save();
      ctx.rotate(-angle * 0.55);
      ctx.strokeStyle = "rgba(177,151,252,0.28)";
      ctx.lineWidth = 1.5;
      ctx.shadowBlur = 0;
      ctx.setLineDash([4, 10]);
      ctx.beginPath(); ctx.arc(0, 0, r * 2.05, 0, Math.PI * 2); ctx.stroke();
      ctx.setLineDash([]);
      ctx.restore();
    }

    // ── 엘리트: 육각 장갑 실드 ──
    if (isElite && !isBoss && en.armor > 0) {
      const armorAlpha = clamp(0.25 + en.armor * 0.05, 0.25, 0.65);
      ctx.save(); ctx.rotate(now * 0.6 + animSeed);
      ctx.strokeStyle = `rgba(190,205,225,${armorAlpha})`; ctx.lineWidth = 1.6;
      ctx.beginPath();
      for (let i = 0; i < 6; i++) { const a = i * Math.PI / 3; const x = Math.cos(a) * r * 1.55, y = Math.sin(a) * r * 1.55; i ? ctx.lineTo(x, y) : ctx.moveTo(x, y); }
      ctx.closePath(); ctx.stroke();
      ctx.restore();
    }

    // ── 지면 그림자 + 통통 튀는 움직임 ──
    const hopSpd = isBoss ? 3.2 : isElite ? 6.5 : 9.0;
    const hop = Math.abs(Math.sin(now * hopSpd + animSeed));
    const lift = hop * r * (isBoss ? 0.10 : 0.22);
    ctx.fillStyle = "rgba(0,0,0,0.42)";
    ctx.beginPath(); ctx.ellipse(0, r * 0.82, r * (0.95 - hop * 0.15), r * (0.32 - hop * 0.06), 0, 0, Math.PI * 2); ctx.fill();
    const squash = 1 - hop;
    const sx = 1 + squash * 0.10, sy = 1 - squash * 0.10;
    const pulse = isBoss ? 0.94 + 0.06 * Math.sin(now * 3.5 + animSeed) : 1.0;

    const kind = isBoss ? "B" : isElite ? "E" : "M";
    const sp = getSprite(`en|${kind}|${en.color}|${r}`, r * 2.3, (g, sc) => drawEnemyBody(g, sc, kind, r, en.color));
    blitSprite(sp, 0, -lift, sx * pulse, sy * pulse);

    // ── 피격 플래시 ──
    if (flash > 0 && state.vfxEnabled) {
      ctx.globalCompositeOperation = "lighter";
      ctx.globalAlpha = clamp(flash * 2.4, 0, 0.75);
      ctx.fillStyle = "#ffffff";
      ctx.beginPath(); ctx.ellipse(0, -lift, r * 0.95 * sx, r * 0.95 * sy, 0, 0, Math.PI * 2); ctx.fill();
      ctx.globalAlpha = 1; ctx.globalCompositeOperation = "source-over";
    }

    ctx.restore();
    drawEnemyHp(en);
  }

  // 적 본체 스프라이트 (M: 슬라임, E: 장갑 가시몬, B: 뿔 달린 군주)
  function drawEnemyBody(g, sc, kind, r, color) {
    const rgb = hexToRgbStr(color);
    const blob = (rad) => {
      g.beginPath();
      g.moveTo(-rad, rad * 0.15);
      g.bezierCurveTo(-rad, -rad * 1.05, rad, -rad * 1.05, rad, rad * 0.15);
      g.bezierCurveTo(rad, rad * 0.85, -rad, rad * 0.85, -rad, rad * 0.15);
      g.closePath();
    };
    const shade = (rad) => {
      const gr = g.createRadialGradient(-rad * 0.35, -rad * 0.45, rad * 0.05, 0, 0, rad * 1.15);
      gr.addColorStop(0, "rgba(255,255,255,0.85)");
      gr.addColorStop(0.22, color);
      gr.addColorStop(0.75, color);
      gr.addColorStop(1, `rgba(${rgb.split(",").map(v => Math.round(v * 0.35)).join(",")},1)`);
      return gr;
    };
    const eye = (x, y, er, pupilCol = "#0b0d18") => {
      g.fillStyle = "#fff"; g.beginPath(); g.ellipse(x, y, er, er * 1.15, 0, 0, Math.PI * 2); g.fill();
      g.fillStyle = pupilCol; g.beginPath(); g.arc(x + er * 0.15, y + er * 0.2, er * 0.58, 0, Math.PI * 2); g.fill();
      g.fillStyle = "rgba(255,255,255,0.95)"; g.beginPath(); g.arc(x - er * 0.15, y - er * 0.2, er * 0.25, 0, Math.PI * 2); g.fill();
    };

    if (kind === "M") {
      g.save(); g.shadowColor = color; g.shadowBlur = 10 * sc;
      blob(r); g.fillStyle = shade(r); g.fill(); g.restore();
      g.strokeStyle = "rgba(0,0,0,0.55)"; g.lineWidth = 1.6; blob(r); g.stroke();
      // 젤리 광택
      g.fillStyle = "rgba(255,255,255,0.55)";
      g.beginPath(); g.ellipse(-r * 0.42, -r * 0.48, r * 0.22, r * 0.12, -0.6, 0, Math.PI * 2); g.fill();
      eye(-r * 0.30, -r * 0.05, r * 0.22); eye(r * 0.30, -r * 0.05, r * 0.22);
      // 입
      g.strokeStyle = "rgba(0,0,0,0.6)"; g.lineWidth = 1.2; g.lineCap = "round";
      g.beginPath(); g.arc(0, r * 0.22, r * 0.18, 0.2, Math.PI - 0.2); g.stroke();
      return;
    }

    if (kind === "E") {
      // 가시 (금속)
      const spikes = 8;
      g.save(); g.shadowColor = color; g.shadowBlur = 12 * sc;
      g.fillStyle = "#c9d1e0";
      g.beginPath();
      for (let i = 0; i < spikes * 2; i++) {
        const a = -Math.PI / 2 + i * Math.PI / spikes;
        const rad = i % 2 === 0 ? r * 1.32 : r * 0.88;
        const x = Math.cos(a) * rad, y = Math.sin(a) * rad;
        i ? g.lineTo(x, y) : g.moveTo(x, y);
      }
      g.closePath(); g.fill(); g.restore();
      g.strokeStyle = "rgba(0,0,0,0.5)"; g.lineWidth = 1; g.stroke();
      // 본체
      g.fillStyle = shade(r); g.beginPath(); g.arc(0, 0, r, 0, Math.PI * 2); g.fill();
      g.strokeStyle = "rgba(0,0,0,0.6)"; g.lineWidth = 1.6; g.stroke();
      // 투구 바이저 + 빛나는 눈 슬릿
      g.fillStyle = "rgba(20,22,36,0.92)";
      roundRect(g, -r * 0.72, -r * 0.30, r * 1.44, r * 0.46, r * 0.2); g.fill();
      g.save(); g.shadowColor = "#ff4d4d"; g.shadowBlur = 8 * sc;
      g.fillStyle = "#ff6b6b";
      roundRect(g, -r * 0.52, -r * 0.12, r * 0.34, r * 0.12, r * 0.06); g.fill();
      roundRect(g, r * 0.18, -r * 0.12, r * 0.34, r * 0.12, r * 0.06); g.fill();
      g.restore();
      g.fillStyle = "rgba(255,255,255,0.45)";
      g.beginPath(); g.ellipse(-r * 0.35, -r * 0.62, r * 0.25, r * 0.10, -0.4, 0, Math.PI * 2); g.fill();
      return;
    }

    // B: 보스
    // 뿔
    const horn = (dir) => {
      g.beginPath();
      g.moveTo(dir * r * 0.45, -r * 0.70);
      g.quadraticCurveTo(dir * r * 1.25, -r * 1.05, dir * r * 1.05, -r * 1.75);
      g.quadraticCurveTo(dir * r * 0.95, -r * 1.15, dir * r * 0.15, -r * 0.92);
      g.closePath();
      const hg = g.createLinearGradient(0, -r * 0.7, 0, -r * 1.75);
      hg.addColorStop(0, "#5c4a33"); hg.addColorStop(1, "#f1e3c6");
      g.fillStyle = hg; g.fill();
      g.strokeStyle = "rgba(0,0,0,0.55)"; g.lineWidth = 1.2; g.stroke();
    };
    horn(-1); horn(1);
    g.save(); g.shadowColor = color; g.shadowBlur = 20 * sc;
    blob(r * 1.02); g.fillStyle = shade(r * 1.02); g.fill(); g.restore();
    g.strokeStyle = "rgba(0,0,0,0.6)"; g.lineWidth = 2; blob(r * 1.02); g.stroke();
    // 문양
    g.strokeStyle = `rgba(255,255,255,0.18)`; g.lineWidth = 1.5;
    g.beginPath(); g.arc(0, r * 0.05, r * 0.72, Math.PI * 0.15, Math.PI * 0.85); g.stroke();
    // 눈 3개 (황금)
    const geye = (x, y, er) => {
      g.save(); g.shadowColor = "#ffd43b"; g.shadowBlur = 8 * sc;
      g.fillStyle = "#ffd43b"; g.beginPath(); g.ellipse(x, y, er, er * 0.8, 0, 0, Math.PI * 2); g.fill(); g.restore();
      g.fillStyle = "#1a0f00"; g.beginPath(); g.ellipse(x, y, er * 0.25, er * 0.7, 0, 0, Math.PI * 2); g.fill();
    };
    geye(-r * 0.34, -r * 0.12, r * 0.17); geye(r * 0.34, -r * 0.12, r * 0.17); geye(0, -r * 0.42, r * 0.12);
    // 이빨
    g.fillStyle = "rgba(15,8,25,0.9)";
    g.beginPath(); g.ellipse(0, r * 0.32, r * 0.42, r * 0.16, 0, 0, Math.PI * 2); g.fill();
    g.fillStyle = "#f8f0e0";
    for (let i = -2; i <= 2; i++) { const x = i * r * 0.15; g.beginPath(); g.moveTo(x - r * 0.06, r * 0.20); g.lineTo(x + r * 0.06, r * 0.20); g.lineTo(x, r * 0.32); g.closePath(); g.fill(); }
    // 왕관
    g.save(); g.shadowColor = "rgba(255,212,59,0.8)"; g.shadowBlur = 8 * sc;
    g.fillStyle = "#ffd43b"; g.strokeStyle = "#b8860b"; g.lineWidth = 1;
    g.beginPath();
    const cy = -r * 0.86, cw = r * 0.42;
    g.moveTo(-cw, cy); g.lineTo(-cw, cy - r * 0.28); g.lineTo(-cw * 0.5, cy - r * 0.14); g.lineTo(0, cy - r * 0.40); g.lineTo(cw * 0.5, cy - r * 0.14); g.lineTo(cw, cy - r * 0.28); g.lineTo(cw, cy);
    g.closePath(); g.fill(); g.stroke(); g.restore();
    g.fillStyle = "#ff6b6b"; g.beginPath(); g.arc(0, cy - r * 0.12, r * 0.06, 0, Math.PI * 2); g.fill();
  }

  function drawEnemyHp(en) {
    const barW = en.isBoss ? 70 : en.type === ENEMY_TYPES.ELITE ? 48 : 38;
    const barH = en.isBoss ? 8 : 6;
    const x = en.x - barW / 2;
    const y = en.y - (en.isBoss ? en.radius * 1.9 + 8 : en.radius + 16);
    const hpPct = clamp(en.hp / en.maxHp, 0, 1);

    ctx.save();
    // 배경
    ctx.fillStyle = "rgba(0,0,0,0.50)";
    roundRect(ctx, x - 1, y - 1, barW + 2, barH + 2, 5); ctx.fill();
    // HP 그라데이션 (체력에 따라 색 변화)
    const hpColor = hpPct > 0.55 ? (en.isBoss ? "#b197fc" : "#63e6be")
                  : hpPct > 0.28 ? "#ffd43b" : "#ff6b6b";
    if (hpPct < 0.28) { ctx.shadowColor = "#ff6b6b"; ctx.shadowBlur = 6; }
    ctx.fillStyle = hpColor;
    roundRect(ctx, x, y, barW * hpPct, barH, 4); ctx.fill();
    ctx.shadowBlur = 0;
    // 광택 (상단 하이라이트)
    if (hpPct > 0) { ctx.fillStyle = "rgba(255,255,255,0.28)"; roundRect(ctx, x + 1, y + 0.5, Math.max(0, barW * hpPct - 2), barH * 0.38, 2); ctx.fill(); }
    // 테두리
    ctx.strokeStyle = "rgba(0,0,0,0.6)"; ctx.lineWidth = 1;
    roundRect(ctx, x - 0.5, y - 0.5, barW + 1, barH + 1, 4); ctx.stroke();
    // 보스 장갑 표시
    if (en.isBoss && en.armor > 0) {
      ctx.fillStyle = "rgba(255,255,255,0.55)"; ctx.font = "700 9px ui-sans-serif";
      ctx.textAlign = "center"; ctx.textBaseline = "bottom";
      ctx.fillText(`🛡️${en.armor.toFixed(1)}`, en.x, y - 2);
    } else if (en.type === ENEMY_TYPES.ELITE && en.armor > 0) {
      ctx.fillStyle = "rgba(180,190,200,0.75)"; ctx.font = "700 8px ui-sans-serif";
      ctx.textAlign = "center"; ctx.textBaseline = "bottom";
      ctx.fillText(`🛡️${en.armor.toFixed(1)}`, en.x, y - 2);
    }
    ctx.restore();
  }

  function drawEffects() {
    const vfx=state.vfxEnabled?VFX_INTENSITY_BASE:0;
    if (vfx>0) {
      ctx.save();
      ctx.globalCompositeOperation = "lighter"; // 가산 합성 → 발광감
      for (const b of state.beams) {
        const prog = b.prog ?? 0;
        const fade = clamp(b.t / (b.dur * 0.35 || 0.07), 0, 1);
        const px = b.x1 + (b.x2 - b.x1) * prog;
        const py = b.y1 + (b.y2 - b.y1) * prog;
        const thick = b.thick ?? 3;
        ctx.save(); ctx.globalAlpha = fade * vfx;

        if (b.type === "TESLA") {
          // 테슬라: 지그재그 라이트닝 (x1,y1 → 현재 위치)
          const zz = b.zigzag || [];
          const segCount = zz.length;
          const dx = px - b.x1, dy = py - b.y1;
          const len = Math.hypot(dx, dy);
          const nx = len > 0 ? -dy / len : 0, ny = len > 0 ? dx / len : 0;
          ctx.strokeStyle = b.color; ctx.lineWidth = thick * 1.2;
          ctx.shadowColor = b.color; ctx.shadowBlur = 16 * vfx;
          ctx.lineCap = "round"; ctx.lineJoin = "round";
          ctx.beginPath(); ctx.moveTo(b.x1, b.y1);
          for (let i = 0; i < segCount; i++) {
            const t = (i + 1) / (segCount + 1);
            ctx.lineTo(b.x1 + dx * t + nx * zz[i], b.y1 + dy * t + ny * zz[i]);
          }
          ctx.lineTo(px, py); ctx.stroke();
          ctx.strokeStyle = "rgba(255,255,180,0.70)"; ctx.lineWidth = 1.2; ctx.shadowBlur = 0;
          ctx.beginPath(); ctx.moveTo(b.x1, b.y1);
          for (let i = 0; i < segCount; i++) {
            const t = (i + 1) / (segCount + 1);
            ctx.lineTo(b.x1 + dx * t + nx * zz[i], b.y1 + dy * t + ny * zz[i]);
          }
          ctx.lineTo(px, py); ctx.stroke();
          // 전기 점
          ctx.fillStyle = "#fff"; ctx.shadowColor = b.color; ctx.shadowBlur = 14 * vfx;
          ctx.beginPath(); ctx.arc(px, py, thick * 1.1, 0, Math.PI * 2); ctx.fill();
        } else if (b.type === "MORTAR" || b.type === "CANNON") {
          // 포탄: 포물선 궤적 + 탄두 점
          const mx = (b.x1 + b.x2) / 2;
          const my = (b.y1 + b.y2) / 2 - Math.hypot(b.x2 - b.x1, b.y2 - b.y1) * 0.38;
          // 궤적 잔상 (이미 지나간 구간)
          const trailEnd = Math.max(0, prog - 0.18);
          if (trailEnd > 0) {
            ctx.strokeStyle = b.color; ctx.lineWidth = thick * 0.7;
            ctx.shadowColor = b.color; ctx.shadowBlur = 8 * vfx;
            ctx.globalAlpha = fade * 0.45 * vfx;
            ctx.beginPath();
            const steps = 10;
            for (let i = 0; i <= steps; i++) {
              const t = trailEnd * i / steps;
              const bx = (1-t)*(1-t)*b.x1 + 2*(1-t)*t*mx + t*t*b.x2;
              const by = (1-t)*(1-t)*b.y1 + 2*(1-t)*t*my + t*t*b.y2;
              i === 0 ? ctx.moveTo(bx, by) : ctx.lineTo(bx, by);
            }
            ctx.stroke();
            ctx.globalAlpha = fade * vfx;
          }
          // 탄두 원
          ctx.fillStyle = b.color; ctx.shadowColor = b.color; ctx.shadowBlur = 14 * vfx;
          ctx.beginPath(); ctx.arc(px, py, thick * 1.4, 0, Math.PI * 2); ctx.fill();
          ctx.fillStyle = "rgba(255,255,255,0.80)";
          ctx.shadowBlur = 0;
          ctx.beginPath(); ctx.arc(px - thick * 0.35, py - thick * 0.35, thick * 0.55, 0, Math.PI * 2); ctx.fill();
        } else if (b.type === "FROST") {
          // 프로스트: 그라디언트 얼음 빔 + 크리스탈 점
          const trailLen = Math.max(0.05, prog);
          const tx = b.x1 + (b.x2 - b.x1) * Math.max(0, prog - 0.30);
          const ty = b.y1 + (b.y2 - b.y1) * Math.max(0, prog - 0.30);
          const grad = ctx.createLinearGradient(tx, ty, px, py);
          grad.addColorStop(0, "rgba(116,192,252,0)");
          grad.addColorStop(1, b.color);
          ctx.strokeStyle = grad; ctx.lineWidth = thick;
          ctx.shadowColor = b.color; ctx.shadowBlur = 12 * vfx;
          ctx.beginPath(); ctx.moveTo(tx, ty); ctx.lineTo(px, py); ctx.stroke();
          // 크리스탈 끝점
          ctx.save(); ctx.translate(px, py);
          const ang = Math.atan2(b.y2 - b.y1, b.x2 - b.x1);
          ctx.rotate(ang);
          ctx.fillStyle = "#c5f6fa"; ctx.shadowColor = "#74c0fc"; ctx.shadowBlur = 16 * vfx;
          ctx.beginPath();
          ctx.moveTo(thick * 1.6, 0); ctx.lineTo(0, -thick * 0.9); ctx.lineTo(-thick * 0.5, 0); ctx.lineTo(0, thick * 0.9);
          ctx.closePath(); ctx.fill();
          ctx.restore();
        } else {
          // 기본: 그라디언트 궤적 + 빛나는 탄두
          const tx = b.x1 + (b.x2 - b.x1) * Math.max(0, prog - 0.25);
          const ty = b.y1 + (b.y2 - b.y1) * Math.max(0, prog - 0.25);
          const grad = ctx.createLinearGradient(tx, ty, px, py);
          grad.addColorStop(0, "rgba(0,0,0,0)");
          grad.addColorStop(1, b.color);
          ctx.strokeStyle = grad; ctx.lineWidth = thick;
          ctx.shadowColor = b.color; ctx.shadowBlur = 12 * vfx;
          ctx.beginPath(); ctx.moveTo(tx, ty); ctx.lineTo(px, py); ctx.stroke();
          // 탄두 점
          ctx.fillStyle = b.color; ctx.shadowColor = b.color; ctx.shadowBlur = 18 * vfx;
          ctx.beginPath(); ctx.arc(px, py, thick * 1.2, 0, Math.PI * 2); ctx.fill();
          ctx.fillStyle = "rgba(255,255,255,0.90)"; ctx.shadowBlur = 0;
          ctx.beginPath(); ctx.arc(px, py, thick * 0.52, 0, Math.PI * 2); ctx.fill();
        }

        // 착탄 플래시 (prog > 0.82)
        if (prog > 0.82) {
          const flashA = (prog - 0.82) / 0.18;
          ctx.globalAlpha = flashA * 0.75 * vfx;
          ctx.fillStyle = b.color; ctx.shadowColor = b.color; ctx.shadowBlur = 24 * vfx;
          ctx.beginPath(); ctx.arc(b.x2, b.y2, thick * (2.8 + flashA * 2.2), 0, Math.PI * 2); ctx.fill();
          ctx.shadowBlur = 0;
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
      ctx.font=`${f.crit?900:800} ${f.size}px ui-sans-serif, system-ui`; ctx.textAlign="center"; ctx.textBaseline="middle";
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

  function drawHUD() {
    ctx.save();
    const wt = state.roundPhase==="RUN" ? state.currentWaveType : state.nextWaveType;
    const wtInfo = WAVE_TYPE_INFO[wt];

    ctx.fillStyle="rgba(255,255,255,0.80)"; ctx.font="700 14px ui-sans-serif, system-ui";
    ctx.textAlign="left"; ctx.textBaseline="top";
    const y0=14, x0=14;
    let hotA=0, hotC=0;
    for (const v of state.hotZones.values()) { if(v==="ASPD") hotA++; else if(v==="CRIT") hotC++; }
    const shiftText=`SHIFT ${dirArrow(state.shiftDir)}`;
    const ha=state.hotAspdBonus??HOTZONE_ASPD_BONUS_BASE, hc=state.hotCritBonus??HOTZONE_CRIT_BONUS_BASE;
    const hotText=`HOT: 공속+${Math.round(ha*100)}%(${hotA}) / 치명+${Math.round(hc*100)}%p(${hotC})`;

    // ✅ 웨이브 타입 라벨 HUD에 표시
    const waveLabel = (wt!==WAVE_TYPE.NORMAL&&wtInfo) ? ` ·  ${getWaveTypeIcon(wt)} ${wtInfo.name}` : "";

    // HUD 정보 패널 (좌상단 — 보드 왼쪽 여백 안에 맞춤)
    const panelW = Math.max(120, state.board.gridX - 16 - 20 - x0 + 6);
    const lines = []; // [text, font, color, glow]
    const F1 = "800 13px ui-sans-serif, system-ui", F2 = "700 11px ui-sans-serif, system-ui", F3 = "600 10px ui-sans-serif, system-ui";
    let accent = "#63e6be";
    if (state.gameOver) {
      lines.push(["GAME OVER", F1, "#ff6b6b"]); lines.push([`Stage ${state.stage}`, F2, "rgba(255,255,255,0.75)"]);
      accent = "#ff6b6b";
    } else if (state.roundPhase==="PREP") {
      lines.push([`준비 중 · ${Math.ceil(state.prepTimer)}s`, F1, "#fff"]);
      lines.push([`다음: ${isBossRound(state.stage)?"보스전":"일반 라운드"}`, F2, isBossRound(state.stage)?"#ff8787":"rgba(255,255,255,0.80)"]);
      if (wt!==WAVE_TYPE.NORMAL&&wtInfo) lines.push([`${getWaveTypeIcon(wt)} ${wtInfo.name}`, F2, wtInfo.color]);
      drawPrepCountdown();
    } else if (state.wave) {
      const ww=state.wave;
      const pageText=ww.page<ww.pages?`${ww.page+1}/${ww.pages}`:`${ww.pages}/${ww.pages}`;
      const typed = wt!==WAVE_TYPE.NORMAL&&wtInfo;
      if (typed) accent = wtInfo.color;
      lines.push([`WAVE ${pageText}`, F1, typed ? wtInfo.color : "#fff"]);
      if (typed) lines.push([`${getWaveTypeIcon(wt)} ${wtInfo.name}`, F2, wtInfo.color]);
      lines.push([`남은 적 ${state.enemies.length}`, F2, "rgba(255,255,255,0.80)"]);
      if (ww.boss) { lines.push([`BOSS ${ww.bossSpawned?"등장!":"대기"}`, F2, "#ff8787"]); accent = "#ff6b6b"; }
      drawWaveProgressBar(ww, wt, wtInfo);
    }
    if (!state.gameOver) {
      lines.push([shiftText, F3, "rgba(255,255,255,0.55)"]);
      lines.push([`HOT ⚡+${Math.round(ha*100)}% ×${hotA}`, F3, "rgba(165,216,255,0.75)"]);
      lines.push([`HOT ✦+${Math.round(hc*100)}%p ×${hotC}`, F3, "rgba(255,224,102,0.75)"]);
    }
    const lh = (f) => f === F1 ? 17 : f === F2 ? 15 : 13;
    const panelH = lines.reduce((t, l) => t + lh(l[1]), 0) + 12;
    ctx.save();
    ctx.fillStyle = "rgba(8,12,28,0.78)"; roundRect(ctx, x0 - 6, y0 - 6, panelW, panelH, 10); ctx.fill();
    ctx.strokeStyle = "rgba(255,255,255,0.09)"; ctx.lineWidth = 1; roundRect(ctx, x0 - 6, y0 - 6, panelW, panelH, 10); ctx.stroke();
    ctx.fillStyle = accent; roundRect(ctx, x0 - 6, y0 + 2, 3, panelH - 16, 1.5); ctx.fill();
    let ly = y0;
    for (const [t, f, col] of lines) {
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
      const barY=logical.h-46; const segW=18; const segH=10; const segGap=3;
      const totalBarW=REROLL_STREAK_NEED*(segW+segGap)-segGap;
      ctx.save();
      // 배경 패널
      ctx.fillStyle="rgba(0,0,0,0.32)";
      roundRect(ctx, x0-5, barY-18, totalBarW+110, 34, 6); ctx.fill();
      // 라벨
      ctx.font="700 10px ui-sans-serif, system-ui"; ctx.textAlign="left"; ctx.textBaseline="middle";
      ctx.fillStyle="rgba(255,255,255,0.55)";
      ctx.fillText("연속 리롤", x0, barY-9);
      // 세그먼트 바
      for (let i=0;i<REROLL_STREAK_NEED;i++) {
        const sx=x0+i*(segW+segGap);
        const filled=i<streak||isReady;
        ctx.fillStyle=isReady?"#ffd43b":(filled?"#74c0fc":"rgba(255,255,255,0.14)");
        if (isReady) { ctx.shadowColor="#ffd43b"; ctx.shadowBlur=8; }
        roundRect(ctx, sx, barY, segW, segH, 3); ctx.fill();
        ctx.shadowBlur=0;
      }
      // 상태 텍스트
      ctx.font="800 11px ui-sans-serif, system-ui"; ctx.textBaseline="middle";
      if (isReady) {
        ctx.fillStyle="#ffd43b"; ctx.shadowColor="#ffd43b"; ctx.shadowBlur=10;
        ctx.fillText("★ SPECIAL!", x0+totalBarW+6, barY+segH/2);
        ctx.shadowBlur=0;
      } else if (streak>0) {
        ctx.fillStyle="rgba(116,192,252,0.88)";
        ctx.fillText(`→ ${REROLL_STREAK_NEED-streak}회 더`, x0+totalBarW+6, barY+segH/2);
      } else {
        ctx.fillStyle="rgba(255,255,255,0.40)";
        ctx.fillText(`→ ${REROLL_STREAK_NEED}회`, x0+totalBarW+6, barY+segH/2);
      }
      // HOT ZONE 정보
      if (hk) {
        ctx.font="700 10px ui-sans-serif, system-ui"; ctx.fillStyle="rgba(255,212,59,0.88)";
        ctx.fillText(`🔥 HOT: ${hk==="ASPD"?`공속+${Math.round(ha*100)}%`:`치명+${Math.round(hc*100)}%p`}`, x0, barY-9+18+segH+2);
      }
      ctx.restore();
    }

    if (state.msg.t>0) {
      const a=clamp(state.msg.t/1.2,0,1);
      ctx.globalAlpha=a; ctx.font="900 34px ui-sans-serif, system-ui"; ctx.textAlign="center"; ctx.textBaseline="middle";
      ctx.fillStyle="rgba(255,255,255,0.90)"; ctx.shadowColor="rgba(0,0,0,0.55)"; ctx.shadowBlur=18;
      ctx.fillText(state.msg.text,logical.w/2,60);
    }

    if (!state.gameOver&&state.userPause) {
      ctx.save(); ctx.globalAlpha=0.92; ctx.textAlign="center"; ctx.textBaseline="middle"; ctx.shadowColor="rgba(0,0,0,0.65)"; ctx.shadowBlur=18;
      ctx.font="950 42px ui-sans-serif, system-ui"; ctx.fillStyle="rgba(255,255,255,0.86)"; ctx.fillText("PAUSED",logical.w/2,logical.h/2);
      ctx.shadowBlur=0; ctx.font="700 14px ui-sans-serif, system-ui"; ctx.fillStyle="rgba(255,255,255,0.70)"; ctx.fillText("⏸ 버튼으로 재개",logical.w/2,logical.h/2+36);
      ctx.restore();
    }

    ctx.restore();
  }

  // ✅ 웨이브 진행률 바 (화면 하단)
  function drawWaveProgressBar(ww, wt, wtInfo) {
    const barW=logical.w*0.42, barH=5, barX=(logical.w-barW)/2, barY=logical.h-11;
    const spawned=ww.totalSpawned||0, total=ww.totalToSpawn||1;
    const killed=Math.max(0, spawned-state.enemies.length);
    const progress=clamp(killed/total, 0, 1);
    const spawnProgress=clamp(spawned/total, 0, 1);
    const rgb = (wt!==WAVE_TYPE.NORMAL&&wtInfo) ? hexToRgbStr(wtInfo.color) : "99,230,190";

    ctx.save();
    ctx.fillStyle="rgba(0,0,0,0.55)"; roundRect(ctx, barX-1, barY-1, barW+2, barH+2, 3.5); ctx.fill();
    ctx.fillStyle=`rgba(${rgb},0.18)`; roundRect(ctx, barX, barY, barW*spawnProgress, barH, 2.5); ctx.fill();
    if (progress > 0) {
      const gg = ctx.createLinearGradient(barX, 0, barX + barW, 0);
      gg.addColorStop(0, `rgba(${rgb},0.55)`); gg.addColorStop(1, `rgba(${rgb},1)`);
      ctx.fillStyle=gg; roundRect(ctx, barX, barY, Math.max(barH, barW*progress), barH, 2.5); ctx.fill();
      ctx.globalCompositeOperation = "lighter";
      ctx.fillStyle = "rgba(255,255,255,0.8)"; ctx.beginPath(); ctx.arc(barX + barW * progress, barY + barH / 2, 3, 0, Math.PI * 2); ctx.fill();
      ctx.globalCompositeOperation = "source-over";
    }
    ctx.fillStyle="rgba(255,255,255,0.75)"; ctx.font="700 10px ui-sans-serif, system-ui";
    ctx.textAlign="left"; ctx.textBaseline="middle";
    ctx.fillText(`${killed}/${total}`, barX + barW + 8, barY + barH / 2 + 0.5);
    ctx.restore();
  }

  // ✅ 코어 HP 바 (우측 상단)
  function drawCoreHpBar() {
    if (state.gameOver) return;
    const barW=120, barH=10, barX=logical.w-barW-14, barY=14;
    const hpPct=clamp(state.coreHp/(state.coreHpMax||20), 0, 1);
    const low=hpPct<0.35;

    ctx.save();
    // 배경
    ctx.fillStyle="rgba(0,0,0,0.45)";
    roundRect(ctx, barX, barY, barW, barH, 5); ctx.fill();
    // HP 바 (위험하면 빨강, 안전하면 초록)
    const hpColor = low ? "rgba(255,107,107,0.90)" : hpPct<0.65 ? "rgba(255,212,59,0.85)" : "rgba(99,230,190,0.85)";
    if (low) { ctx.shadowColor="rgba(255,107,107,0.50)"; ctx.shadowBlur=8; }
    ctx.fillStyle=hpColor;
    roundRect(ctx, barX, barY, barW*hpPct, barH, 5); ctx.fill();
    ctx.shadowBlur=0;
    // 테두리
    ctx.strokeStyle="rgba(255,255,255,0.18)"; ctx.lineWidth=1;
    roundRect(ctx, barX, barY, barW, barH, 5); ctx.stroke();
    // 텍스트
    ctx.fillStyle="rgba(255,255,255,0.90)"; ctx.font="800 10px ui-sans-serif, system-ui";
    ctx.textAlign="center"; ctx.textBaseline="middle";
    ctx.fillText(`HP ${state.coreHp}/${state.coreHpMax}`, barX+barW/2, barY+barH/2+1);
    ctx.restore();
  }

  // ✅ 준비 카운트다운 원형 게이지
  function drawPrepCountdown() {
    const c = state.board.core;
    const r = c.r * 2.3;
    const prepMax = state.prepBase || 3.0;
    const progress = clamp(1 - state.prepTimer / prepMax, 0, 1);
    ctx.save();
    ctx.lineCap = "round";
    ctx.strokeStyle = "rgba(255,255,255,0.10)"; ctx.lineWidth = 3;
    ctx.beginPath(); ctx.arc(c.x, c.y, r, 0, Math.PI * 2); ctx.stroke();
    ctx.globalCompositeOperation = "lighter";
    ctx.strokeStyle = "rgba(99,230,190,0.25)"; ctx.lineWidth = 7;
    ctx.beginPath(); ctx.arc(c.x, c.y, r, -Math.PI / 2, -Math.PI / 2 + progress * Math.PI * 2); ctx.stroke();
    ctx.strokeStyle = "rgba(150,255,220,0.95)"; ctx.lineWidth = 2.5;
    ctx.beginPath(); ctx.arc(c.x, c.y, r, -Math.PI / 2, -Math.PI / 2 + progress * Math.PI * 2); ctx.stroke();
    const ea = -Math.PI / 2 + progress * Math.PI * 2;
    ctx.fillStyle = "#fff"; ctx.beginPath(); ctx.arc(c.x + Math.cos(ea) * r, c.y + Math.sin(ea) * r, 3, 0, Math.PI * 2); ctx.fill();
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
      ctx.strokeStyle = col + "88"; ctx.lineWidth = 1.5;
      ctx.setLineDash([5, 3]); ctx.stroke(); ctx.setLineDash([]);
      ctx.fillStyle = col + "0F"; ctx.fill();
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
    const waveTypeList=Object.values(WAVE_TYPE).filter(t=>t!==WAVE_TYPE.NORMAL).map((t)=>{
      const info=WAVE_TYPE_INFO[t]; return `<li><b style="color:${info.color}">${getWaveTypeIcon(t)} ${info.name}</b>: ${info.desc}</li>`;
    }).join("");
    return `
      <h3>게임 하는 법</h3>
      <ul>
        <li><b>빈 칸 클릭</b> → 타워 뽑기 (일반 티켓)</li>
        <li><b>타워 클릭</b> → 개조/각성/리롤/전설리롤</li>
        <li><b>매 스테이지 PREP</b>: 레일이 1칸 SHIFT됩니다.</li>
        <li><b>HOT ZONE</b>: 파랑=공속, 골드=치명 (이번 스테이지)</li>
        <li><b>같은 타워 연속 리롤</b> → ${REROLL_STREAK_NEED}회 후 SPECIAL PICK!</li>
        <li><b>10라운드마다 보스전</b> - 전설 티켓 획득</li>
      </ul>
      <hr />
      <h3>🌊 웨이브 타입 (5라운드 이후 등장)</h3>
      <ul>${waveTypeList}</ul>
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
