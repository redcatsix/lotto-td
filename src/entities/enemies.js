// enemies.js
// - 적 병종(KIND) + 정예 특성(AFFIX) + 부대(SQUAD) 기반 웨이브 편성
// - 고정 맵: 성문(북/남/동/서)에서 출발 → 골목길 → 성 둘레 포위로를 N바퀴 → 성채 돌격
// - type(MINION/ELITE/BOSS)은 타겟팅/스킬(엘리트·보스 피해) 호환용으로 유지

export const ENEMY_TYPES = {
  MINION: "MINION",
  ELITE: "ELITE",
  BOSS: "BOSS",
};

// ─── 병종 ─────────────────────────────────────────────────────────────
// hp: 1스테이지 기준 체력, spd: px/s, laps: 성 둘레 포위로 회전 수, armorA: 6스테이지마다 오르는 장갑
export const ENEMY_KINDS = {
  GOBLIN:   { name: "고블린",      type: "MINION", hp: 90,   spd: 100, r: 12, laps: 4, core: 1,  armor: 0,   armorA: 0.35, color: "#a8432f", icon: "🗡", desc: "떼로 몰려오는 기본 보병." },
  WOLF:     { name: "늑대 기수",   type: "MINION", hp: 62,   spd: 158, r: 13, laps: 3, core: 1,  armor: 0,   armorA: 0.2,  color: "#5c4a8a", icon: "🐺", desc: "매우 빠르지만 허약하다." },
  KNIGHT:   { name: "오크 기사",   type: "ELITE",  hp: 165,  spd: 86,  r: 14, laps: 3, core: 2,  armor: 1.2, armorA: 0.55, color: "#c9971c", icon: "🛡", desc: "두꺼운 갑옷의 정예병." },
  SHAMAN:   { name: "고블린 주술사", type: "ELITE", hp: 120, spd: 92,  r: 12, laps: 3, core: 1,  armor: 0.3, armorA: 0.3,  color: "#2f8f6f", icon: "🔮", desc: "주변 아군을 주기적으로 치유한다. 먼저 잡아라!" },
  RAM:      { name: "공성 망치",   type: "ELITE",  hp: 560,  spd: 50,  r: 17, laps: 2, core: 5,  armor: 2.5, armorA: 0.8,  color: "#7a4f28", icon: "🪵", desc: "느리고 단단하다. 부서지면 고블린 3마리가 튀어나온다." },
  TREASURE: { name: "보물 고블린", type: "MINION", hp: 240,  spd: 124, r: 12, laps: 1, core: 0,  armor: 0.5, armorA: 0.3,  color: "#d4a72c", icon: "💰", desc: "성을 한 바퀴 돌고 도망친다. 잡으면 티켓 보너스!" },
  OGRE:     { name: "오우거 군주", type: "BOSS",   hp: 1740, spd: 78,  r: 22, laps: 3, core: 10, armor: 3.5, armorA: 0.85, color: "#8e3b46", icon: "👑", desc: "10스테이지마다 등장하는 보스." },
};

// ─── 정예 특성 ────────────────────────────────────────────────────────
export const AFFIXES = {
  SWIFT:  { name: "신속", color: "#ffd43b", desc: "이동속도 +35%" },
  REGEN:  { name: "재생", color: "#69db7c", desc: "초당 최대체력 3% 회복" },
  SPLIT:  { name: "분열", color: "#cc5de8", desc: "죽으면 졸개 2마리로 분열" },
  IRON:   { name: "철갑", color: "#ced4da", desc: "장갑 대폭 증가" },
  FRENZY: { name: "광폭", color: "#ff6b6b", desc: "체력 50% 이하에서 이동속도 +70%" },
};
const AFFIX_KEYS = Object.keys(AFFIXES);

// ─── 성문 (고정 맵) ───────────────────────────────────────────────────
export const GATES = [
  { id: "N", name: "북문", openStage: 1 },
  { id: "S", name: "남문", openStage: 6 },
  { id: "E", name: "동문", openStage: 16 },
  { id: "W", name: "서문", openStage: 26 },
];
export function openGatesForStage(stage) {
  return GATES.filter((g) => stage >= g.openStage).map((g) => g.id);
}
export function isBossStage(stage) { return stage % 10 === 0; }

// ─── 스케일 ───────────────────────────────────────────────────────────
function hpScale(round) {
  const r = Math.max(1, round);
  if (r <= 15) return Math.pow(1.12, r - 1);
  return Math.pow(1.12, 14) * Math.pow(1.09, r - 15);
}
function armorStep(round) { return Math.floor((Math.max(1, round) - 1) / 6); }

function uid() { return Math.random().toString(16).slice(2) + Date.now().toString(16); }

/**
 * 적 생성. opts: { affixes: [], champion: bool }
 */
export function makeEnemy(kindKey, round, opts = {}) {
  const k = ENEMY_KINDS[kindKey] || ENEMY_KINDS.GOBLIN;
  const a = armorStep(round);
  const affixes = opts.affixes ? [...opts.affixes] : [];
  const champion = !!opts.champion;

  let maxHp = k.hp * hpScale(round);
  let armor = k.armor + a * k.armorA;
  let speed = k.spd;
  let radius = k.r;
  let coreDmg = k.core;

  if (affixes.includes("IRON"))  { armor = armor * 1.6 + 2 + a * 0.5; maxHp *= 1.1; }
  if (affixes.includes("SWIFT")) speed *= 1.35;
  if (champion) { maxHp *= 3.2; radius = Math.round(radius * 1.3); coreDmg = Math.max(coreDmg, 4); armor += 1; }

  maxHp = Math.max(1, Math.round(maxHp));
  armor = Math.round(Math.max(0, armor) * 10) / 10;

  return {
    id: uid(),
    kind: kindKey,
    type: ENEMY_TYPES[k.type],
    isBoss: k.type === "BOSS",
    champion,
    affixes,
    name: champion ? `${k.name} 대장` : k.name,

    x: 0, y: 0,
    gate: "N",
    dist: 0,            // 골목길 진행 거리
    ringTravel: 0,      // 포위로 진행 거리
    phase: "route",     // route → ring → (rush)
    laps: 0,
    maxLaps: k.laps,
    rushing: false,
    prog: 0,

    hp: maxHp, maxHp, speed, baseSpeed: speed,
    coreDmg, radius,
    color: k.color,
    armor,

    slows: [],
    ignite: null,
    curseMul: 1.0,
    curseT: 0,
    healT: 1.2 + Math.random() * 0.6,

    hitFlash: 0,
    ricochetPopupCd: 0,
  };
}

// ─── 웨이브 편성 ──────────────────────────────────────────────────────
function ri(a, b) { return a + Math.floor(Math.random() * (b - a + 1)); }
function pickW(items, weights) {
  let t = 0; for (const w of weights) t += w;
  let r = Math.random() * t;
  for (let i = 0; i < items.length; i++) { r -= weights[i]; if (r <= 0) return items[i]; }
  return items[items.length - 1];
}

function rollAffixes(kindKey, stage) {
  const k = ENEMY_KINDS[kindKey];
  if (!k || k.type === "BOSS" || kindKey === "TREASURE") return [];
  const elite = k.type === "ELITE";
  const p1 = elite ? (stage >= 8 ? Math.min(0.65, (stage - 7) * 0.035) : 0)
                   : (stage >= 14 ? Math.min(0.30, (stage - 13) * 0.02) : 0);
  const p2 = elite && stage >= 20 ? Math.min(0.40, (stage - 19) * 0.03) : 0;
  const out = [];
  if (Math.random() < p1) out.push(AFFIX_KEYS[Math.floor(Math.random() * AFFIX_KEYS.length)]);
  if (out.length && Math.random() < p2) {
    const rest = AFFIX_KEYS.filter((x) => !out.includes(x));
    out.push(rest[Math.floor(Math.random() * rest.length)]);
  }
  return out;
}

// 부대 템플릿: build(stage) → 병종 배열(앞→뒤 순서)
const SQUADS = {
  GOBLIN_PACK: {
    name: "고블린 무리", icon: "🗡", min: 1, w: 3, spacing: 0.34,
    build: (s, budget) => Array(Math.max(3, Math.min(10, 4 + Math.floor(s / 7), Math.floor(budget)))).fill("GOBLIN"),
  },
  WOLF_PACK: {
    name: "늑대 기수대", icon: "🐺", min: 3, w: 2, spacing: 0.24, short: true,
    build: (s) => Array(Math.min(7, 3 + Math.floor(s / 12))).fill("WOLF"),
  },
  KNIGHTS: {
    name: "오크 기사단", icon: "🛡", min: 6, w: 2, spacing: 0.5,
    build: (s) => ["GOBLIN", "GOBLIN", ...Array(Math.min(5, 2 + Math.floor(s / 18))).fill("KNIGHT")],
  },
  SHAMAN_BAND: {
    name: "주술사 행렬", icon: "🔮", min: 5, w: 1.5, spacing: 0.32,
    build: () => ["GOBLIN", "GOBLIN", "GOBLIN", "SHAMAN", "GOBLIN", "GOBLIN"],
  },
  WARBAND: {
    name: "혼성 약탈대", icon: "⚔", min: 12, w: 1.5, spacing: 0.3,
    build: () => ["WOLF", "WOLF", "GOBLIN", "GOBLIN", "KNIGHT", "GOBLIN"],
  },
  RAM_CREW: {
    name: "공성 망치", icon: "🪵", min: 10, w: 1, spacing: 0.7,
    build: () => ["GOBLIN", "GOBLIN", "RAM", "KNIGHT"],
  },
};
const UNIT_COST = { GOBLIN: 1, WOLF: 1.4, KNIGHT: 3.2, SHAMAN: 4, RAM: 9, TREASURE: 0, OGRE: 0 };
const squadCost = (units) => units.reduce((t, k) => t + (UNIT_COST[k] ?? 1), 0);

/**
 * 스테이지 웨이브 계획.
 * 반환: { stage, boss, gates:[id], squads:[{key,name,icon,gate,units:[{kind,affixes,champion}],spacing}], treasure, champion }
 */
export function buildWavePlan(stage) {
  const boss = isBossStage(stage);
  const gates = openGatesForStage(stage);
  let budget = (15 + stage * 1.35) * (boss ? 0.6 : 1);
  const squads = [];

  const eligible = Object.entries(SQUADS).filter(([, t]) => stage >= t.min);
  let guard = 0;
  while (budget >= 3 && guard++ < 40) {
    const fit = eligible.filter(([, t]) => squadCost(t.build(stage, budget)) <= budget + 1.5);
    if (!fit.length) break;
    const [key, t] = pickW(fit, fit.map(([, x]) => x.w));
    const units = t.build(stage, budget);
    budget -= squadCost(units);
    squads.push({ key, name: t.name, icon: t.icon, spacing: t.spacing, short: !!t.short,
      units: units.map((k) => ({ kind: k, affixes: rollAffixes(k, stage), champion: false })) });
  }
  if (!squads.length) squads.push({ key: "GOBLIN_PACK", name: SQUADS.GOBLIN_PACK.name, icon: "🗡", spacing: 0.34, units: Array(4).fill(0).map(() => ({ kind: "GOBLIN", affixes: [], champion: false })) });

  // 5의 배수(보스 제외): 정예 대장
  let champion = false;
  if (!boss && stage % 5 === 0) {
    champion = true;
    const aff = AFFIX_KEYS.slice().sort(() => Math.random() - 0.5).slice(0, 2);
    squads.push({ key: "CHAMPION", name: "정예 대장", icon: "⭐", spacing: 0.45,
      units: [{ kind: "GOBLIN", affixes: [] }, { kind: "GOBLIN", affixes: [] }, { kind: "KNIGHT", affixes: aff, champion: true }, { kind: "GOBLIN", affixes: [] }] });
  }
  // 보스
  if (boss) {
    squads.push({ key: "BOSS", name: "오우거 군주", icon: "👑", spacing: 0.7, boss: true,
      units: [{ kind: "KNIGHT", affixes: rollAffixes("KNIGHT", stage) }, { kind: "OGRE", affixes: [] }, { kind: "SHAMAN", affixes: [] }, { kind: "KNIGHT", affixes: rollAffixes("KNIGHT", stage) }] });
  }
  // 보물 고블린
  let treasure = false;
  if (!boss && stage >= 3 && Math.random() < 0.22) {
    treasure = true;
    squads.splice(ri(0, squads.length), 0, { key: "TREASURE", name: "보물 고블린", icon: "💰", spacing: 0.3, units: [{ kind: "TREASURE", affixes: [] }] });
  }

  // 성문 배정: 늑대는 지름길(동/서문) 선호, 나머지는 균등 분배
  const load = Object.fromEntries(gates.map((g) => [g, 0]));
  for (const sq of squads) {
    let pool = gates;
    if (sq.short) { const sh = gates.filter((g) => g === "E" || g === "W"); if (sh.length) pool = sh; }
    if (sq.boss) pool = gates.filter((g) => g === "N" || g === "S");
    const g = pool.slice().sort((a, b) => load[a] - load[b] || Math.random() - 0.5)[0] ?? "N";
    sq.gate = g;
    load[g] += squadCost(sq.units.map((u) => u.kind)) + 2;
  }

  return { stage, boss, gates, squads, treasure, champion };
}

// 미리보기 요약: { gateId: [[icon, count], ...] }
export function summarizePlan(plan) {
  const out = {};
  for (const sq of plan.squads) {
    const m = (out[sq.gate] ||= new Map());
    for (const u of sq.units) {
      const k = ENEMY_KINDS[u.kind]; if (!k) continue;
      const ic = u.champion ? "⭐" : k.icon;
      m.set(ic, (m.get(ic) || 0) + 1);
    }
  }
  const res = {};
  for (const [g, m] of Object.entries(out)) res[g] = [...m.entries()];
  return res;
}
