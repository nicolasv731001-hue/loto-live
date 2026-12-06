'use strict';
/**
 * LOTO LIVE — UN SEUL FICHIER (serveur + toutes les pages), sans dépendance (Node >= 18)
 * Lancer : node server.js
 * - API REST + Server-Sent Events (temps réel, compatible Render)
 * - 2 modes : "online" (joueurs connectés, cartons numériques) et "reel" (cartons papier)
 * - Sauvegarde automatique (fichier local, ou Upstash Redis si les variables UPSTASH_* sont définies).
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');

const PORT = process.env.PORT || 3000;
const DATA_FILE = process.env.DATA_FILE || path.join(__dirname, 'loto-data.json');
const UP_URL = (process.env.UPSTASH_REDIS_REST_URL || '').replace(/\/$/, '');
const UP_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN || '';
const SIGNUP_CODE = process.env.SIGNUP_CODE || ''; // si défini : code exigé pour créer un compte animateur

const AVATARS = ['🦊', '🐼', '🐯', '🦁', '🐸', '🐵', '🐧', '🦄', '🐙', '🦉', '🐢', '🐶',
  '🐱', '🐰', '🐨', '🦖', '🐝', '🦋', '🐬', '🦈', '🐳', '🦜', '🐲', '👽',
  '🤖', '👻', '🎃', '🧙', '🧛', '🥷', '🤠', '😎',
  '🦒', '🐘', '🦓', '🐊', '🦀', '🐞', '🦔', '🦦', '🐻', '🐷', '🐮', '🐔', '🦆', '🦅', '🐺', '🦝',
  '🍀', '⭐', '🔥', '🌈', '🍕', '🎸', '⚽', '🚀', '🎲', '👑', '🥳', '🤩'];
const PHASES = { 'QUINE': 1, 'DOUBLE QUINE': 2, 'CARTON PLEIN': 3 };
const MAX_GAMES = 300;
const MAX_PLAYERS = 300;
const CODE_CHARS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

const games = new Map();
const accounts = new Map(); // nom -> compte animateur
const sessions = new Map(); // jeton -> { user, at }
const loginFails = new Map();

/* ---------- utilitaires ---------- */
const rand = (n) => crypto.randomBytes(n).toString('hex');
function safeEq(a, b) {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}
function shuffle(a) {
  for (let i = a.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}
function makeCode() {
  for (;;) {
    let c = '';
    for (let i = 0; i < 5; i++) c += CODE_CHARS[crypto.randomInt(CODE_CHARS.length)];
    if (!games.has(c)) return c;
  }
}
function send(res, status, obj) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}
function readBody(req, max = 20000) {
  return new Promise((resolve, reject) => {
    let d = '';
    req.on('data', (c) => { d += c; if (d.length > max) { reject(new Error('too_big')); req.destroy(); } });
    req.on('end', () => { try { resolve(d ? JSON.parse(d) : {}); } catch (e) { reject(e); } });
    req.on('error', reject);
  });
}

/* ---------- cartons (3 lignes x 5 numéros, comme les cartons papier) ---------- */
function newCarton() {
  const nums = shuffle(Array.from({ length: 90 }, (_, i) => i + 1)).slice(0, 15);
  return [0, 5, 10].map((s) => nums.slice(s, s + 5).sort((a, b) => a - b));
}
function uniqueCarton(g) {
  for (;;) {
    const c = newCarton();
    const sig = c.flat().sort((a, b) => a - b).join('-');
    if (!g.sigs.has(sig)) { g.sigs.add(sig); return c; }
  }
}
// Cartons d'un joueur = cartons choisis par lui (plan.custom) + cartons tirés au sort (plan.random)
function buildCartons(g, p, keepRandom) {
  if (!(keepRandom && p.rand.length === p.plan.random)) {
    p.rand = Array.from({ length: p.plan.random }, () => uniqueCarton(g));
  }
  p.cartons = [...p.plan.custom, ...p.rand];
  p.waiting = false;
}
// Carton choisi par le joueur : 3 lignes de 5 numéros, 15 numéros différents entre 1 et 90
function validCarton(c) {
  if (!Array.isArray(c) || c.length !== 3) return null;
  const all = [], rows = [];
  for (const r of c) {
    if (!Array.isArray(r) || r.length !== 5) return null;
    const rr = r.map(Number);
    if (rr.some((n) => !Number.isInteger(n) || n < 1 || n > 90)) return null;
    all.push(...rr);
    rows.push(rr.sort((a, b) => a - b));
  }
  return new Set(all).size === 15 ? rows : null;
}
// Carton papier numéroté : même carton pour (série, numéro) — identique dans cartons.html et common.js
function cartonFromSeed(serie, n) {
  let s = 0x811c9dc5; const str = String(serie) + ':' + n;
  for (let i = 0; i < str.length; i++) { s ^= str.charCodeAt(i); s = Math.imul(s, 16777619) >>> 0; }
  const rnd = () => { s = (s + 0x6D2B79F5) >>> 0; let t = s; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  const a = Array.from({ length: 90 }, (_, i) => i + 1);
  for (let i = 89; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
  const x = a.slice(0, 15);
  return [0, 5, 10].map((k) => x.slice(k, k + 5).sort((p, q) => p - q));
}
function verifyCarton(g, b) {
  let rows = null, ref = '', buyer = '';
  if (b.num !== undefined && b.num !== '' && b.num !== null) {
    const n = Math.round(Number(b.num));
    if (!Number.isInteger(n) || n < 1 || n > 99999) return { error: 'bad_num' };
    rows = cartonFromSeed(g.serie, n); ref = `${g.serie}-${String(n).padStart(4, '0')}`;
    const sale = g.sales.find((x) => n >= x.from && n <= x.to); buyer = sale ? sale.buyer : '';
  } else if (Array.isArray(b.numbers)) {
    let v = b.numbers;
    if (v.length === 15 && !Array.isArray(v[0])) v = [v.slice(0, 5), v.slice(5, 10), v.slice(10, 15)];
    rows = validCarton(v);
    if (!rows) return { error: 'bad_carton' };
  } else return { error: 'bad_carton' };
  const phase = g.program[g.phaseIdx];
  const need = PHASES[phase];
  const set = new Set(g.drawn);
  const marks = rows.map((r) => r.map((n) => set.has(n)));
  const lines = marks.filter((r) => r.every(Boolean)).length;
  const missing = rows.flat().filter((n) => !set.has(n));
  return { ok: lines >= need, lines, need, phase, rows, marks, ref, buyer, missing: missing.length, drawnCount: g.drawn.length };
}
// Modifiable tant que rien n'est tiré (ou si le joueur attend la manche suivante) => personne ne peut changer ses cartons en cours de jeu
function editable(g, p) { return g.state !== 'ended' && (g.drawn.length === 0 || p.waiting); }
// Combien de numéros il manque au meilleur carton du joueur pour la phase en cours (suivi pour l'animateur)
function progress(g, p) {
  if (g.mode !== 'online' || !g.drawn.length || !p.cartons.length || g.state === 'lobby') return null;
  const need = PHASES[g.program[g.phaseIdx]] || 1;
  const set = new Set(g.drawn);
  let best = 15;
  for (const c of p.cartons) {
    const m = c.map((r) => r.reduce((a, n) => a + (set.has(n) ? 0 : 1), 0)).sort((a, b) => a - b);
    let sum = 0;
    for (let i = 0; i < need; i++) sum += m[i];
    if (sum < best) best = sum;
  }
  return best;
}

/* ---------- état de partie ---------- */
function createGame(opts) {
  const g = {
    code: makeCode(),
    hostToken: rand(16),
    mode: opts.mode,
    program: opts.program,
    maxCartons: opts.maxCartons,
    allowCustom: opts.allowCustom,
    checkMarks: opts.checkMarks,
    suspense: opts.suspense,
    autoInterval: opts.autoInterval,
    tombola: null, tombolaLog: [], lucky: null, luckyHit: null, reactions: true, music: 'off', musicUrl: '',
    sales: [], parties: [], partie: 1,
    teams: { on: false, names: [] }, autoMark: 'player', checkpoints: [], autoAt: 0,
    hostId: opts.hostId || '',
    theme: opts.theme || { name: '', c1: '', c2: '' },
    logo: opts.logo || '',
    logoV: opts.logo ? Date.now() : 0,
    prizes: opts.prizes || [],
    serie: opts.serie || 'LOTO',
    coToken: '',
    voiceStyle: 'vivant',
    sound: true,
    paused: null,
    banner: '',
    mancheLog: [],
    createdAt: Date.now(),
    endedAt: 0,
    state: 'lobby', // lobby | running | won | ended
    drawing: false,
    phaseIdx: 0,
    manche: 1,
    pool: Array.from({ length: 90 }, (_, i) => i + 1),
    drawn: [],
    seq: 0,
    winners: [],
    results: [],
    players: new Map(),
    sigs: new Set(),
    clients: new Set(),
    timer: null,
    autoTimer: null,
    presenceTimer: null,
    lastActivity: Date.now(),
  };
  games.set(g.code, g);
  return g;
}

/* ---------- carton en danger, équipes, badges, points de reprise ---------- */
function dangerOf(g) { // numéros qui font gagner tout de suite, avec le nombre de joueurs qui les attendent
  if (g.mode !== 'online' || g.state !== 'running' || !g.drawn.length) return [];
  const need = PHASES[g.program[g.phaseIdx]] || 1, set = new Set(g.drawn), by = new Map();
  for (const p of g.players.values()) {
    if (p.waiting) continue;
    const nums = new Set();
    for (const c of p.cartons) {
      const rows = c.map((r) => ({ m: r.filter((n) => !set.has(n)) })).sort((a, b) => a.m.length - b.m.length).slice(0, need);
      if (rows.reduce((a, x) => a + x.m.length, 0) === 1) nums.add(rows.find((x) => x.m.length === 1).m[0]);
    }
    for (const n of nums) by.set(n, (by.get(n) || 0) + 1);
  }
  return [...by.entries()].map(([n, count]) => ({ n, count })).sort((a, b) => b.count - a.count || a.n - b.n).slice(0, 3);
}
const allResults = (g) => [...g.parties.flatMap((x) => x.results || []), ...g.results];
function teamScores(g) {
  if (!g.teams.on) return [];
  const by = new Map(g.teams.names.map((n) => [n, { name: n, points: 0, wins: 0, members: 0 }]));
  for (const p of g.players.values()) if (p.team && by.has(p.team) && !p.bot) by.get(p.team).members++;
  for (const r of allResults(g)) {
    const w = PHASES[r.phase] || 1;
    for (const t of new Set(r.winners.map((x) => x.team).filter(Boolean))) { const e = by.get(t); if (e) { e.points += w; e.wins++; } }
  }
  return [...by.values()].sort((a, b) => b.points - a.points || b.wins - a.wins || a.name.localeCompare(b.name));
}
function badgesOf(g, p) {
  if (p.bot) return [];
  const res = allResults(g), out = [];
  const first = res.find((r) => r.winners.length);
  if (first && first.winners.some((w) => w.pid === p.pid)) out.push('first');
  const wins = res.reduce((a, r) => a + (r.winners.some((w) => w.pid === p.pid) ? 1 : 0), 0);
  if (wins > 0) out.push('win');
  if ((p.since || 1) === 1 && g.partie >= 2) out.push('loyal');
  if ((p.near || 0) >= 3) out.push('near');
  return out;
}
function snapshot(g, label) { // point de reprise (en mémoire, pas sauvegardé) pris avant chaque changement de phase
  const players = {};
  for (const p of g.players.values()) players[p.pid] = { cartons: p.cartons, rand: p.rand, plan: p.plan, waiting: p.waiting, errors: p.errors || 0, near: p.near || 0 };
  const d = JSON.parse(JSON.stringify({ state: g.state, phaseIdx: g.phaseIdx, manche: g.manche, pool: g.pool, drawn: g.drawn, seq: g.seq, winners: g.winners, results: g.results, mancheLog: g.mancheLog, luckyHit: g.luckyHit, sigs: [...g.sigs], players }));
  g.checkpoints.push({ id: rand(3), label, at: Date.now(), d });
  if (g.checkpoints.length > 4) g.checkpoints.shift();
}
function restoreCheckpoint(g, id) {
  const i = g.checkpoints.findIndex((c) => c.id === id);
  if (i < 0) return false;
  const d = JSON.parse(JSON.stringify(g.checkpoints[i].d));
  clearTimers(g);
  Object.assign(g, { state: d.state, phaseIdx: d.phaseIdx, manche: d.manche, pool: d.pool, drawn: d.drawn, seq: g.seq + 1, winners: d.winners, results: d.results, mancheLog: d.mancheLog, luckyHit: d.luckyHit, sigs: new Set(d.sigs), endedAt: 0, paused: null });
  for (const [pid, x] of Object.entries(d.players)) { const p = g.players.get(pid); if (p) Object.assign(p, x); }
  g.checkpoints.length = i;
  if (g.state === 'running') scheduleAuto(g);
  return true;
}
const cleanTeams = (b) => {
  const names = [];
  for (const x of Array.isArray(b.names) ? b.names : []) { const n = cleanText(x, 20); if (n && !names.includes(n)) names.push(n); if (names.length >= 12) break; }
  return { on: !!b.on && names.length >= 2, names };
};

const stripRows = (w) => { const { rows, ...r } = w; return r; };
function publicState(g) {
  let closest = null, closestCount = 0;
  const players = [...g.players.values()].map((p) => {
    const toGo = progress(g, p);
    if (g.state === 'running' && toGo !== null && toGo > 0) {
      if (closest === null || toGo < closest) { closest = toGo; closestCount = 1; } else if (toGo === closest) closestCount++;
    }
    return {
      pid: p.pid, pseudo: p.pseudo, avatar: p.avatar,
      online: p.conns > 0, waiting: p.waiting, cartons: p.cartons.length,
      planned: p.plan.random + p.plan.custom.length, toGo, errors: p.errors, bot: !!p.bot, team: p.team || '', badges: badgesOf(g, p),
    };
  });
  return {
    code: g.code,
    mode: g.mode,
    state: g.state,
    drawing: g.drawing,
    program: g.program,
    prizes: g.prizes,
    phaseIdx: g.phaseIdx,
    manche: g.manche,
    drawn: g.drawn,
    seq: g.seq,
    winners: g.winners.map(stripRows),
    results: g.results.map((r) => ({ ...r, winners: r.winners.map(stripRows) })),
    auto: g.autoInterval,
    suspense: g.suspense,
    maxCartons: g.maxCartons,
    allowCustom: g.allowCustom,
    checkMarks: g.checkMarks,
    serie: g.serie,
    voiceStyle: g.voiceStyle,
    sound: g.sound,
    theme: { ...g.theme, logo: g.logo ? g.logoV : 0 },
    paused: g.paused,
    banner: g.banner,
    closest, closestCount,
    tombola: g.tombola, luckyHit: g.luckyHit, luckySet: !!g.lucky, reactions: g.reactions, music: g.music, musicUrl: g.musicUrl, partie: g.partie,
    stats: g.state === 'ended' ? statsOf(g) : null,
    danger: dangerOf(g), autoAt: g.autoTimer && !g.drawing && !g.paused ? g.autoAt : 0, autoMark: g.autoMark,
    teams: g.teams.on ? { names: g.teams.names, scores: teamScores(g) } : null,
    now: Date.now(),
    co: !!g.coToken,
    players,
  };
}

function broadcast(g) {
  const msg = `event: state\ndata: ${JSON.stringify(publicState(g))}\n\n`;
  for (const c of g.clients) { try { c.res.write(msg); } catch (_) { /* fermé */ } }
  scheduleSave();
}
function schedulePresence(g) {
  if (g.presenceTimer) return;
  g.presenceTimer = setTimeout(() => { g.presenceTimer = null; broadcast(g); }, 400);
}
function clearTimers(g) {
  clearTimeout(g.timer); clearTimeout(g.autoTimer);
  g.timer = null; g.autoTimer = null; g.drawing = false;
}

/* ---------- tirage ---------- */
function requestDraw(g) {
  if (g.state !== 'running' || g.drawing || g.paused || g.pool.length === 0) return false;
  clearTimeout(g.autoTimer);
  g.drawing = true;
  broadcast(g);
  g.timer = setTimeout(() => commitDraw(g), g.suspense * 1000);
  return true;
}
function commitDraw(g) {
  g.drawing = false; g.timer = null;
  if (g.state !== 'running') { broadcast(g); return; }
  const n = g.pool.splice(crypto.randomInt(g.pool.length), 1)[0];
  g.drawn.push(n);
  g.seq++;
  if (g.mode === 'online') for (const p of g.players.values()) if (!p.waiting && progress(g, p) === 1) p.near = (p.near || 0) + 1;
  if (g.lucky && n === g.lucky.n && !g.luckyHit) hitLucky(g, n);
  if (g.mode === 'online') checkWinners(g);
  broadcast(g);
  scheduleAuto(g);
}
function scheduleAuto(g) {
  clearTimeout(g.autoTimer); g.autoTimer = null;
  if (g.autoInterval > 0 && g.state === 'running' && !g.drawing && !g.paused && g.pool.length > 0) {
    g.autoTimer = setTimeout(() => requestDraw(g), g.autoInterval * 1000);
    g.autoAt = Date.now() + g.autoInterval * 1000;
  } else g.autoAt = 0;
}
function hitLucky(g, n) {
  const holders = [...g.players.values()].filter((p) => !p.waiting && p.cartons.some((c) => c.flat().includes(n)));
  const w = holders.length ? holders[crypto.randomInt(holders.length)] : null;
  g.luckyHit = { n, prize: g.lucky.prize, winner: w ? { pseudo: w.pseudo, avatar: w.avatar } : null, id: rand(4) };
}
function statsOf(g) {
  const parts = [...g.parties, { results: g.results, manches: [...g.mancheLog, ...(g.drawn.length ? [{ drawn: g.drawn }] : [])] }];
  let fastest = null, wins = 0, drawn = 0;
  for (const pt of parts) {
    for (const m of pt.manches) drawn += m.drawn.length;
    for (const r of pt.results) { wins++; if (!fastest || r.atDraw < fastest.atDraw) fastest = { phase: r.phase, atDraw: r.atDraw, pseudo: r.winners[0] ? r.winners[0].pseudo : '' }; }
  }
  let near = null;
  for (const p of g.players.values()) if ((p.near || 0) > 0 && (!near || p.near > near.n)) near = { pseudo: p.pseudo, avatar: p.avatar, n: p.near };
  return { players: [...g.players.values()].filter((p) => !p.bot).length, cartons: [...g.players.values()].reduce((a, p) => a + (p.bot ? 0 : p.cartons.length), 0), parties: g.partie, drawn, wins, fastest, near, sales: g.sales.reduce((a, x) => a + (x.to - x.from + 1), 0) };
}
function sendEvent(g, name, data) {
  const msg = `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const c of g.clients) { try { c.res.write(msg); } catch (_) { /* fermé */ } }
}
function checkWinners(g) {
  const phase = g.program[g.phaseIdx];
  const need = PHASES[phase];
  const set = new Set(g.drawn);
  const w = [];
  for (const p of g.players.values()) {
    if (p.waiting) continue;
    p.cartons.forEach((c, i) => {
      if (c.filter((row) => row.every((n) => set.has(n))).length >= need) {
        w.push({ pid: p.pid, pseudo: p.pseudo, avatar: p.avatar, team: p.team || '', carton: i + 1, rows: c });
      }
    });
  }
  if (w.length) {
    g.winners = w;
    g.state = 'won';
    g.results.push({ phase, manche: g.manche, winners: w, atDraw: g.drawn.length, prize: g.prizes[g.phaseIdx] || '' });
    clearTimeout(g.autoTimer); g.autoTimer = null;
  }
}
function newManche(g) {
  g.mancheLog.push({ manche: g.manche, drawn: [...g.drawn] });
  g.manche++;
  g.pool = Array.from({ length: 90 }, (_, i) => i + 1);
  g.drawn = [];
  g.seq++;
  g.luckyHit = null;
  g.sigs.clear();
  for (const p of g.players.values()) buildCartons(g, p, false);
}
function finishGame(g) {
  clearTimers(g); g.state = 'ended'; g.paused = null; g.winners = []; g.endedAt = Date.now();
}
function nextPhase(g) {
  if (g.state !== 'running' && g.state !== 'won') return;
  snapshot(g, `Avant « ${g.phaseIdx >= g.program.length - 1 ? 'fin de partie' : g.program[g.phaseIdx + 1]} » · manche ${g.manche} · ${g.drawn.length} boules`);
  clearTimers(g);
  g.winners = [];
  if (g.phaseIdx >= g.program.length - 1) { finishGame(g); return; }
  g.phaseIdx++;
  if (g.program[g.phaseIdx] === 'QUINE') newManche(g);
  g.state = 'running';
  scheduleAuto(g);
}

/* ---------- joueurs ---------- */
function cleanPseudo(s) {
  return String(s || '').replace(/[\u0000-\u001f\u007f<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, 16);
}
function meView(g, p) {
  return {
    pid: p.pid, pseudo: p.pseudo, avatar: p.avatar, cartons: p.cartons, waiting: p.waiting, manche: g.manche,
    plan: p.plan, customCount: p.plan.custom.length, editable: editable(g, p),
    maxCartons: g.maxCartons, allowCustom: g.allowCustom, pin: p.pin || '', team: p.team || '',
  };
}
function authPlayer(g, pid, token) {
  const p = g.players.get(String(pid || ''));
  return p && safeEq(p.token, String(token || '')) ? p : null;
}

function cleanText(s, n) {
  return String(s || '').replace(/[\u0000-\u001f\u007f<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, n);
}
function cleanPrizes(a, len) {
  return Array.isArray(a) ? a.slice(0, len).map((x) => cleanText(x, 60)) : [];
}
function cleanSerie(s) {
  const v = String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
  return v || Array.from({ length: 4 }, () => 'ABCDEFGHJKLMNPQRSTUVWXYZ'[crypto.randomInt(24)]).join('');
}
const COLOR_RE = /^#[0-9a-fA-F]{6}$/;
function cleanTheme(b) {
  b = b || {};
  return { name: cleanText(b.name, 40), c1: COLOR_RE.test(b.c1 || '') ? b.c1 : '', c2: COLOR_RE.test(b.c2 || '') ? b.c2 : '' };
}
function cleanLogo(v) { // image réduite côté navigateur, reçue en data URL
  if (v === '' || v === null) return '';
  return typeof v === 'string' && v.length <= 150000 && /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(v) ? v : undefined;
}
function cleanUser(s) { return String(s || '').toLowerCase().replace(/[^a-z0-9_.-]/g, '').slice(0, 20); }
function hashPw(pw, salt) { return crypto.scryptSync(String(pw), salt, 32).toString('hex'); }
function accountOf(req) {
  const t = String(req.headers['x-account-token'] || '');
  const ss = t && sessions.get(t);
  return ss ? accounts.get(ss.user) || null : null;
}
function ownerId(req) {
  const a = accountOf(req);
  if (a) return 'u:' + a.name;
  const h = String(req.headers['x-host-id'] || '').slice(0, 40);
  return h.length >= 8 ? h : '';
}
function newSession(a) {
  const mine = [...sessions.entries()].filter(([, v]) => v.user === a.name);
  while (mine.length >= 8) sessions.delete(mine.shift()[0]);
  const token = rand(24);
  sessions.set(token, { user: a.name, at: Date.now() });
  return token;
}
const accountView = (a, token) => ({ name: a.name, theme: a.theme, logo: a.logo || '', token });
const CO_ACTIONS = new Set(['sale', 'unsale', 'tombola', 'tombola_clear', 'start', 'draw', 'undo', 'next', 'announce', 'pause', 'resume', 'banner', 'verify']);
function hostRole(g, req) {
  const t = String(req.headers['x-host-token'] || '');
  if (!t) return null;
  if (safeEq(g.hostToken, t)) return 'host';
  if (g.coToken && safeEq(g.coToken, t)) return 'co';
  return null;
}
function recapOf(g) {
  const manches = [...g.mancheLog];
  if (g.drawn.length) manches.push({ manche: g.manche, drawn: [...g.drawn] });
  return {
    code: g.code, mode: g.mode, state: g.state, createdAt: g.createdAt, endedAt: g.endedAt,
    serie: g.serie, program: g.program, prizes: g.prizes,
    players: [...g.players.values()].filter((p) => !p.bot).map((p) => ({ pseudo: p.pseudo, avatar: p.avatar, cartons: p.cartons.length, team: p.team || '', badges: badgesOf(g, p) })),
    teams: teamScores(g),
    results: g.results, manches, partie: g.partie, parties: g.parties,
    sales: g.sales, tombolaLog: g.tombolaLog, stats: statsOf(g),
  };
}

/* ---------- sauvegarde (fichier local ou Upstash Redis) ---------- */
const KEEP = ['code', 'hostToken', 'mode', 'program', 'maxCartons', 'allowCustom', 'checkMarks', 'suspense', 'autoInterval',
  'hostId', 'theme', 'logo', 'logoV', 'tombola', 'tombolaLog', 'lucky', 'luckyHit', 'reactions', 'music', 'musicUrl', 'sales', 'parties', 'partie', 'teams', 'autoMark', 'prizes', 'serie', 'coToken', 'voiceStyle', 'sound', 'paused', 'banner', 'mancheLog', 'createdAt', 'endedAt',
  'state', 'phaseIdx', 'manche', 'pool', 'drawn', 'seq', 'winners', 'results', 'lastActivity'];
function serializeAll() {
  const list = [];
  for (const g of games.values()) {
    const o = {};
    for (const k of KEEP) o[k] = g[k];
    o.players = [...g.players.values()].map((p) => ({ ...p, conns: 0 }));
    o.sigs = [...g.sigs];
    list.push(o);
  }
  return JSON.stringify({ v: 2, games: list, accounts: [...accounts.values()], sessions: [...sessions.entries()] });
}
function reviveGame(o) {
  const g = { ...o, drawing: false, players: new Map(), sigs: new Set(o.sigs || []), clients: new Set(),
    timer: null, autoTimer: null, presenceTimer: null };
  for (const p of o.players || []) g.players.set(p.pid, { ...p, conns: p.bot ? 1 : 0 });
  for (const d of ['prizes', 'mancheLog', 'results', 'winners', 'drawn', 'pool']) if (!Array.isArray(g[d])) g[d] = [];
  for (const d of ['tombolaLog', 'sales', 'parties']) if (!Array.isArray(g[d])) g[d] = [];
  g.reactions = g.reactions !== false; g.music = g.music || 'off'; g.musicUrl = g.musicUrl || ''; g.partie = g.partie || 1; g.lucky = g.lucky || null; g.luckyHit = g.luckyHit || null; g.tombola = g.tombola || null;
  g.serie = g.serie || 'LOTO'; g.voiceStyle = g.voiceStyle || 'vivant'; g.sound = g.sound !== false;
  g.teams = g.teams && Array.isArray(g.teams.names) ? { on: !!g.teams.on, names: g.teams.names } : { on: false, names: [] };
  g.autoMark = ['player', 'on', 'off'].includes(g.autoMark) ? g.autoMark : 'player'; g.checkpoints = []; g.autoAt = 0;
  g.banner = g.banner || ''; g.coToken = g.coToken || ''; g.paused = g.paused || null;
  g.theme = g.theme || { name: '', c1: '', c2: '' }; g.logo = g.logo || ''; g.logoV = g.logoV || 0;
  g.createdAt = g.createdAt || Date.now(); g.endedAt = g.endedAt || 0; g.hostId = g.hostId || '';
  g.lastActivity = Date.now();
  return g;
}
const saveInfo = { storage: UP_URL && UP_TOKEN ? 'upstash' : 'file', ok: null, at: 0, bytes: 0, error: '', verified: false };
let saveTimer = null, saving = false, saveAgain = false;
function scheduleSave() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => { saveTimer = null; flushSave(); }, 1500);
  saveTimer.unref();
}
async function flushSave(verify) {
  if (saving) { saveAgain = true; return; }
  saving = true;
  try {
    const json = serializeAll();
    saveInfo.bytes = json.length; saveInfo.verified = false;
    if (UP_URL && UP_TOKEN) {
      const r = await fetch(UP_URL, { method: 'POST', headers: { Authorization: `Bearer ${UP_TOKEN}`, 'Content-Type': 'application/json' }, body: JSON.stringify(['SET', 'loto:games', json]) });
      if (!r.ok) throw new Error('Upstash a refusé la sauvegarde (code ' + r.status + ')');
      if (verify) {
        const back = await fetch(UP_URL, { method: 'POST', headers: { Authorization: `Bearer ${UP_TOKEN}`, 'Content-Type': 'application/json' }, body: JSON.stringify(['GET', 'loto:games']) });
        const val = (await back.json()).result;
        if (!val || val.length !== json.length) throw new Error('Relecture Upstash différente de ce qui a été écrit');
        saveInfo.verified = true;
      }
    } else {
      const tmp = DATA_FILE + '.tmp';
      await fs.promises.writeFile(tmp, json);
      await fs.promises.rename(tmp, DATA_FILE);
      if (verify) saveInfo.verified = fs.statSync(DATA_FILE).size === json.length || fs.readFileSync(DATA_FILE, 'utf8').length === json.length;
    }
    saveInfo.ok = true; saveInfo.error = ''; saveInfo.at = Date.now();
  } catch (e) { saveInfo.ok = false; saveInfo.error = e.message; saveInfo.at = Date.now(); console.error('Sauvegarde impossible:', e.message); }
  saving = false;
  if (saveAgain) { saveAgain = false; scheduleSave(); }
}
async function loadSaved() {
  try {
    let json = null;
    if (UP_URL && UP_TOKEN) {
      const r = await fetch(UP_URL, { method: 'POST', headers: { Authorization: `Bearer ${UP_TOKEN}`, 'Content-Type': 'application/json' }, body: JSON.stringify(['GET', 'loto:games']) });
      json = (await r.json()).result;
    } else if (fs.existsSync(DATA_FILE)) json = await fs.promises.readFile(DATA_FILE, 'utf8');
    if (!json) return;
    const data = JSON.parse(json);
    for (const a of data.accounts || []) accounts.set(a.name, a);
    for (const [t, v] of data.sessions || []) if (accounts.has(v.user)) sessions.set(t, v);
    for (const o of data.games || []) {
      const g = reviveGame(o);
      games.set(g.code, g);
      if (g.state === 'running') scheduleAuto(g);
    }
    console.log(`${games.size} partie(s) et ${accounts.size} compte(s) restaurés`);
  } catch (e) { console.error('Chargement impossible:', e.message); }
}

/* ---------- SSE ---------- */
function openSSE(req, res, g, url) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.write('retry: 2000\n\n');
  const role = url.searchParams.get('role') || 'screen';
  const player = role === 'player' ? authPlayer(g, url.searchParams.get('pid'), url.searchParams.get('token')) : null;
  const client = { res, role };
  g.clients.add(client);
  if (player) { player.conns++; schedulePresence(g); }
  res.write(`event: state\ndata: ${JSON.stringify(publicState(g))}\n\n`);
  req.on('close', () => {
    g.clients.delete(client);
    if (player) { player.conns = Math.max(0, player.conns - 1); schedulePresence(g); }
  });
}

/* ---------- API ---------- */
async function handleApi(req, res, url) {
  const seg = url.pathname.split('/').filter(Boolean); // api, games, CODE, sub, action
  if (seg[1] === 'config') return send(res, 200, { avatars: AVATARS, signupCode: !!SIGNUP_CODE });
  if (seg[1] === 'account') {
    const act = seg[2];
    if (act === 'signup' && req.method === 'POST') {
      const b = await readBody(req);
      const name = cleanUser(b.username);
      if (name.length < 3) return send(res, 400, { error: 'bad_username' });
      if (String(b.password || '').length < 6) return send(res, 400, { error: 'weak_password' });
      if (SIGNUP_CODE && !safeEq(SIGNUP_CODE, String(b.code || ''))) return send(res, 403, { error: 'bad_code' });
      if (accounts.has(name)) return send(res, 409, { error: 'name_taken' });
      if (accounts.size >= 500) return send(res, 503, { error: 'too_many_accounts' });
      const salt = rand(8);
      const a = { name, salt, hash: hashPw(b.password, salt), createdAt: Date.now(), theme: { name: '', c1: '', c2: '' }, logo: '' };
      accounts.set(name, a); scheduleSave();
      return send(res, 201, accountView(a, newSession(a)));
    }
    if (act === 'login' && req.method === 'POST') {
      const b = await readBody(req);
      const name = cleanUser(b.username);
      const f = loginFails.get(name) || { n: 0, until: 0 };
      if (Date.now() < f.until) return send(res, 429, { error: 'locked', wait: Math.ceil((f.until - Date.now()) / 1000) });
      const a = accounts.get(name);
      if (!a || !safeEq(a.hash, hashPw(b.password || '', a.salt))) {
        f.n++; if (f.n >= 5) { f.n = 0; f.until = Date.now() + 60000; }
        loginFails.set(name, f);
        return send(res, 403, { error: 'bad_login' });
      }
      loginFails.delete(name);
      const t = newSession(a); scheduleSave();
      return send(res, 200, accountView(a, t));
    }
    const a = accountOf(req);
    if (!a) return send(res, 401, { error: 'not_logged' });
    if (act === 'me' && req.method === 'GET') return send(res, 200, accountView(a, ''));
    if (act === 'logout' && req.method === 'POST') { sessions.delete(String(req.headers['x-account-token'])); scheduleSave(); return send(res, 200, { ok: true }); }
    if (act === 'theme' && req.method === 'POST') {
      const b = await readBody(req, 220000);
      a.theme = cleanTheme(b);
      if (b.logo !== undefined) { const l = cleanLogo(b.logo); if (l === undefined) return send(res, 400, { error: 'bad_logo' }); a.logo = l; }
      scheduleSave();
      return send(res, 200, accountView(a, ''));
    }
    return send(res, 404, { error: 'not_found' });
  }
  if (seg[1] === 'history') {
    const hid = ownerId(req);
    if (hid.length < 8) return send(res, 403, { error: 'forbidden' });
    if (!seg[2]) {
      const list = [...games.values()].filter((g) => g.hostId === hid).sort((a, b) => b.createdAt - a.createdAt).map((g) => ({
        code: g.code, mode: g.mode, state: g.state, createdAt: g.createdAt, endedAt: g.endedAt, players: g.players.size,
        results: g.results.map((r) => ({ phase: r.phase, manche: r.manche, prize: r.prize, winners: r.winners.map((w) => w.pseudo) })),
      }));
      return send(res, 200, { games: list });
    }
    const hg = games.get(String(seg[2]).toUpperCase());
    if (!hg || hg.hostId !== hid) return send(res, 404, { error: 'not_found' });
    return send(res, 200, recapOf(hg));
  }
  if (seg[1] === 'dashboard') {
    const hid = ownerId(req);
    if (hid.length < 8) return send(res, 403, { error: 'forbidden' });
    const list = [...games.values()].filter((g) => g.hostId === hid).sort((a, b) => a.createdAt - b.createdAt).map((g) => {
      const st = statsOf(g);
      return { code: g.code, mode: g.mode, createdAt: g.createdAt, state: g.state, players: st.players, cartons: st.cartons, drawn: st.drawn, wins: st.wins, parties: st.parties, sales: st.sales };
    }).filter((x) => x.players > 0 || x.drawn > 0 || x.sales > 0);
    const tot = list.reduce((a, x) => ({ soirees: a.soirees + 1, joueurs: a.joueurs + x.players, cartons: a.cartons + x.cartons, boules: a.boules + x.drawn, gagnants: a.gagnants + x.wins, cartonsVendus: a.cartonsVendus + x.sales }), { soirees: 0, joueurs: 0, cartons: 0, boules: 0, gagnants: 0, cartonsVendus: 0 });
    return send(res, 200, { games: list, totals: tot });
  }
  if (seg[1] !== 'games') return send(res, 404, { error: 'not_found' });

  // Création
  if (seg.length === 2) {
    if (req.method !== 'POST') return send(res, 405, { error: 'method' });
    if (games.size >= MAX_GAMES) return send(res, 503, { error: 'too_many_games' });
    const b = await readBody(req);
    const mode = b.mode === 'reel' ? 'reel' : 'online';
    let program = Array.isArray(b.program) ? b.program.filter((x) => PHASES[x]).slice(0, 12) : [];
    if (!program.length) program = ['QUINE', 'DOUBLE QUINE', 'CARTON PLEIN'];
    const num = (v, min, max, def) => { v = Number(v); return Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : def; };
    const g = createGame({
      mode, program,
      maxCartons: Math.round(num(b.maxCartons, 1, 50, 20)),
      allowCustom: b.allowCustom !== false,
      checkMarks: b.checkMarks !== false,
      suspense: num(b.suspense, 0, 6, 2),
      autoInterval: Math.round(num(b.autoInterval, 0, 60, 0)),
      hostId: ownerId(req),
      theme: (() => { const a = accountOf(req); return a ? { ...a.theme } : cleanTheme(b.theme); })(),
      logo: (() => { const a = accountOf(req); return a ? a.logo : ''; })(),
      prizes: cleanPrizes(b.prizes, program.length),
      serie: cleanSerie(b.serie),
    });
    scheduleSave();
    return send(res, 201, { code: g.code, hostToken: g.hostToken });
  }

  const code = (seg[2] || '').toUpperCase();
  const g = games.get(code);
  if (!g) return send(res, 404, { error: 'not_found' });
  g.lastActivity = Date.now();
  const sub = seg[3];

  if (!sub && req.method === 'GET') return send(res, 200, { code: g.code, mode: g.mode, state: g.state, theme: { ...g.theme, logo: g.logo ? g.logoV : 0 }, teams: g.teams.on ? g.teams.names : null });
  if (sub === 'events' && req.method === 'GET') return openSSE(req, res, g, url);
  if (sub === 'logo' && req.method === 'GET') {
    const m = g.logo && /^data:(image\/[a-z]+);base64,(.*)$/.exec(g.logo);
    if (!m) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'Content-Type': m[1], 'Cache-Control': 'public, max-age=3600' });
    return res.end(Buffer.from(m[2], 'base64'));
  }

  if (sub === 'me' && req.method === 'GET') {
    const p = authPlayer(g, url.searchParams.get('pid'), url.searchParams.get('token'));
    if (!p) return send(res, 404, { error: 'unknown_player' });
    return send(res, 200, meView(g, p));
  }

  if (sub === 'join' && req.method === 'POST') {
    if (g.mode !== 'online') return send(res, 403, { error: 'not_online' });
    const b = await readBody(req);
    const known = authPlayer(g, b.pid, b.token);
    if (known) return send(res, 200, meView(g, known));
    if (g.state === 'ended') return send(res, 403, { error: 'ended' });
    if (g.players.size >= MAX_PLAYERS) return send(res, 403, { error: 'full' });
    const pseudo = cleanPseudo(b.pseudo);
    if (!pseudo) return send(res, 400, { error: 'pseudo_required' });
    const low = pseudo.toLowerCase();
    if ([...g.players.values()].some((p) => p.pseudo.toLowerCase() === low)) return send(res, 409, { error: 'pseudo_taken', canRecover: true });
    const avatar = AVATARS.includes(b.avatar) ? b.avatar : AVATARS[crypto.randomInt(AVATARS.length)];
    const team = g.teams.on && g.teams.names.includes(String(b.team || '')) ? String(b.team) : '';
    if (g.teams.on && !team) return send(res, 400, { error: 'team_required' });
    const p = {
      team, since: g.partie,
      pid: rand(6), token: rand(16), pseudo, avatar, conns: 0, cartons: [], rand: [], waiting: false, errors: 0,
      pin: String(crypto.randomInt(10000)).padStart(4, '0'), fails: 0, lockUntil: 0,
      plan: { random: Math.min(3, g.maxCartons), custom: [] }, // par défaut : 3 cartons au sort, modifiable ensuite
    };
    if (g.drawn.length === 0) buildCartons(g, p, false); else p.waiting = true; // arrivée en cours de manche : on attend la prochaine
    g.players.set(p.pid, p);
    broadcast(g);
    return send(res, 201, { ...meView(g, p), token: p.token });
  }

  if (sub === 'team' && req.method === 'POST') {
    const b = await readBody(req);
    const p = authPlayer(g, b.pid, b.token);
    if (!p) return send(res, 404, { error: 'unknown_player' });
    if (!g.teams.on || !g.teams.names.includes(String(b.team || ''))) return send(res, 400, { error: 'bad_team' });
    p.team = String(b.team); broadcast(g);
    return send(res, 200, { ok: true, team: p.team });
  }

  // Retour d'un joueur (autre téléphone, page fermée) : pseudo + code à 4 chiffres reçu à l'inscription
  if (sub === 'recover' && req.method === 'POST') {
    const b = await readBody(req);
    const low = cleanPseudo(b.pseudo).toLowerCase();
    const p = [...g.players.values()].find((x) => x.pseudo.toLowerCase() === low);
    if (!p) return send(res, 404, { error: 'unknown_player' });
    if (p.lockUntil && Date.now() < p.lockUntil) return send(res, 429, { error: 'locked_pin', wait: Math.ceil((p.lockUntil - Date.now()) / 1000) });
    if (!p.pin || !safeEq(p.pin, String(b.pin || '').trim())) {
      p.fails = (p.fails || 0) + 1;
      if (p.fails >= 5) { p.fails = 0; p.lockUntil = Date.now() + 60000; }
      return send(res, 403, { error: 'bad_pin' });
    }
    p.fails = 0;
    return send(res, 200, { ...meView(g, p), token: p.token });
  }

  // Le joueur choisit ses cartons : N au sort + cartons qu'il compose lui-même
  if (sub === 'cartons' && req.method === 'POST') {
    const b = await readBody(req);
    const p = authPlayer(g, b.pid, b.token);
    if (!p) return send(res, 404, { error: 'unknown_player' });
    if (!editable(g, p)) return send(res, 403, { error: 'locked' });
    const random = Math.round(Number(b.random));
    if (!Number.isInteger(random) || random < 0 || random > g.maxCartons) return send(res, 400, { error: 'bad_count' });
    const custom = [];
    if (Array.isArray(b.custom) && b.custom.length) {
      if (!g.allowCustom) return send(res, 403, { error: 'no_custom' });
      for (const c of b.custom.slice(0, g.maxCartons + 1)) {
        const v = validCarton(c);
        if (!v) return send(res, 400, { error: 'bad_carton' });
        custom.push(v);
      }
    }
    if (random + custom.length < 1) return send(res, 400, { error: 'need_one' });
    if (random + custom.length > g.maxCartons) return send(res, 400, { error: 'too_many' });
    p.plan = { random, custom };
    if (g.drawn.length === 0 && !p.waiting) buildCartons(g, p, !b.reroll);
    broadcast(g);
    return send(res, 200, meView(g, p));
  }

  // Contrôle des cochages : le joueur a tapé un numéro qui n'est pas (encore) sorti
  if (sub === 'react' && req.method === 'POST') {
    const b = await readBody(req);
    const p = authPlayer(g, b.pid, b.token);
    if (!p) return send(res, 403, { error: 'forbidden' });
    if (!g.reactions) return send(res, 403, { error: 'off' });
    if (!['👏', '😱', '🎉', '❤️', '😂', '🍀'].includes(b.e)) return send(res, 400, { error: 'bad_emoji' });
    const now = Date.now();
    if (now - (p.lastReact || 0) < 1200) return send(res, 429, { error: 'slow' });
    p.lastReact = now;
    sendEvent(g, 'react', { e: b.e, avatar: p.avatar });
    return send(res, 200, { ok: true });
  }
  if (sub === 'mark' && req.method === 'POST') {
    const b = await readBody(req);
    const p = authPlayer(g, b.pid, b.token);
    if (!p) return send(res, 404, { error: 'unknown_player' });
    const n = Number(b.n);
    if (!g.checkMarks || g.drawn.includes(n)) return send(res, 200, { ok: true });
    p.errors++;
    broadcast(g);
    return send(res, 200, { ok: false, errors: p.errors, warn: p.errors % 3 === 0 });
  }

  if (sub === 'host' && req.method === 'GET') {
    const role = hostRole(g, req);
    if (!role) return send(res, 403, { error: 'forbidden' });
    if (seg[4] === 'role') return send(res, 200, { role, coToken: role === 'host' ? g.coToken : undefined, lucky: g.lucky, save: role === 'host' ? saveInfo : undefined, checkpoints: g.checkpoints.map((c) => ({ id: c.id, label: c.label, at: c.at })), teams: g.teams });
    if (seg[4] === 'sales') return send(res, 200, { sales: g.sales });
    if (seg[4] === 'recap') return send(res, 200, recapOf(g));
    if (seg[4] === 'cartons') {
      // L'animateur consulte les cartons d'un joueur (transparence : pas de triche possible)
      const p = g.players.get(String(url.searchParams.get('pid') || ''));
      if (!p) return send(res, 404, { error: 'unknown_player' });
      return send(res, 200, { pid: p.pid, pseudo: p.pseudo, avatar: p.avatar, cartons: p.cartons, customCount: p.plan.custom.length, waiting: p.waiting, manche: g.manche });
    }
  }

  if (sub === 'host' && req.method === 'POST') {
    const role = hostRole(g, req);
    if (!role) return send(res, 403, { error: 'forbidden' });
    const act = seg[4];
    const b = await readBody(req, act === 'theme' ? 220000 : 20000);
    if (role === 'co' && !CO_ACTIONS.has(act)) return send(res, 403, { error: 'co_forbidden' });
    const out = { ok: true };
    switch (act) {
      case 'start':
        if (g.state === 'lobby') { g.state = 'running'; scheduleAuto(g); }
        break;
      case 'draw':
        requestDraw(g);
        break;
      case 'undo':
        if (g.state === 'running' && !g.drawing && g.drawn.length) {
          const back = g.drawn.pop(); g.pool.push(back); g.seq++;
          if (g.luckyHit && g.luckyHit.n === back) g.luckyHit = null;
        }
        break;
      case 'next':
        nextPhase(g);
        break;
      case 'announce': // mode réel : "Quine !" annoncé à voix haute, on met en pause le temps de vérifier
        if (g.mode === 'reel' && g.state === 'running' && !g.drawing) {
          g.state = 'won'; g.winners = [];
          g.results.push({ phase: g.program[g.phaseIdx], manche: g.manche, winners: [], atDraw: g.drawn.length, prize: g.prizes[g.phaseIdx] || '' });
          clearTimeout(g.autoTimer); g.autoTimer = null;
        }
        break;
      case 'pause': {
        if (g.state === 'ended') break;
        const min = Math.min(120, Math.max(0, Number(b.minutes) || 0));
        g.paused = { msg: cleanText(b.msg, 80) || 'Pause', until: min > 0 ? Date.now() + Math.round(min * 60000) : null };
        clearTimeout(g.autoTimer); g.autoTimer = null;
        break;
      }
      case 'resume':
        g.paused = null; scheduleAuto(g);
        break;
      case 'banner':
        g.banner = cleanText(b.text, 100);
        break;
      case 'verify': {
        const r = verifyCarton(g, b);
        if (r.error) return send(res, 400, r);
        out.result = r;
        break;
      }
      case 'theme': {
        g.theme = cleanTheme(b);
        if (b.logo !== undefined) { const l = cleanLogo(b.logo); if (l === undefined) return send(res, 400, { error: 'bad_logo' }); g.logo = l; g.logoV = l ? Date.now() : 0; }
        break;
      }
      case 'bots': { // joueurs fictifs pour répéter seul
        if (g.mode !== 'online') return send(res, 400, { error: 'not_online' });
        const names = ['Léa', 'Hugo', 'Jade', 'Louis', 'Manon', 'Nathan', 'Camille', 'Théo', 'Inès', 'Lucas', 'Zoé', 'Enzo', 'Clara', 'Tom', 'Emma', 'Noé', 'Alice', 'Paul', 'Rose', 'Jules', 'Anna', 'Max', 'Eva', 'Léo', 'Mia', 'Adam', 'Lina', 'Ethan', 'Sarah', 'Maël'];
        const k = Math.min(30, Math.max(1, Math.round(Number(b.count) || 8)));
        let added = 0;
        for (const nm of names.sort(() => Math.random() - 0.5)) {
          if (added >= k || g.players.size >= MAX_PLAYERS) break;
          const pseudo = nm + ' (test)';
          if ([...g.players.values()].some((x) => x.pseudo === pseudo)) continue;
          const p = { pid: rand(6), token: rand(16), pseudo, avatar: AVATARS[crypto.randomInt(AVATARS.length)], conns: 1, bot: true, cartons: [], rand: [], waiting: false, errors: 0,
            pin: String(crypto.randomInt(10000)).padStart(4, '0'), fails: 0, lockUntil: 0, plan: { random: Math.min(3, g.maxCartons), custom: [] } };
          if (g.drawn.length === 0) buildCartons(g, p, false); else p.waiting = true;
          g.players.set(p.pid, p); added++;
        }
        out.added = added;
        break;
      }
      case 'clearbots':
        for (const p of [...g.players.values()]) if (p.bot) g.players.delete(p.pid);
        break;
      case 'savetest':
        for (let i = 0; i < 50 && saving; i++) await new Promise((r) => setTimeout(r, 100));
        await flushSave(true);
        out.save = saveInfo;
        return send(res, 200, out);
      case 'tombola': {
        const prize = cleanText(b.prize, 60);
        const id = rand(4);
        if (b.kind === 'carton') {
          const from = Math.round(Number(b.from) || 1), to = Math.round(Number(b.to) || 100);
          if (from < 1 || to > 99999 || from > to) return send(res, 400, { error: 'bad_range' });
          const num = from + crypto.randomInt(to - from + 1);
          const sale = g.sales.find((x) => num >= x.from && num <= x.to);
          g.tombola = { id, kind: 'carton', num, ref: `${g.serie}-${String(num).padStart(4, '0')}`, buyer: sale ? sale.buyer : '', prize, at: Date.now() };
        } else {
          let pool = [...g.players.values()].filter((p) => p.conns > 0);
          if (!pool.length) pool = [...g.players.values()];
          if (!pool.length) return send(res, 400, { error: 'no_candidates' });
          const p = pool[crypto.randomInt(pool.length)];
          g.tombola = { id, kind: 'player', pseudo: p.pseudo, avatar: p.avatar, names: pool.slice(0, 40).map((x) => x.pseudo), prize, at: Date.now() };
        }
        g.tombolaLog.push(g.tombola); if (g.tombolaLog.length > 100) g.tombolaLog.shift();
        out.tombola = g.tombola;
        break;
      }
      case 'tombola_clear':
        g.tombola = null;
        break;
      case 'lucky': { // boule chance : numéro secret tant qu'il n'est pas sorti
        if (b.clear) { g.lucky = null; g.luckyHit = null; break; }
        let n = Math.round(Number(b.n));
        if (!(n >= 1 && n <= 90)) { const left = g.pool; if (!left.length) return send(res, 400, { error: 'bad_number' }); n = left[crypto.randomInt(left.length)]; }
        g.lucky = { n, prize: cleanText(b.prize, 60) }; g.luckyHit = null;
        out.lucky = g.lucky;
        break;
      }
      case 'rematch': { // nouvelle partie avec les mêmes joueurs
        clearTimers(g);
        const man = [...g.mancheLog]; if (g.drawn.length) man.push({ manche: g.manche, drawn: [...g.drawn] });
        g.parties.push({ n: g.partie, program: g.program, prizes: g.prizes, results: g.results, manches: man });
        if (g.parties.length > 20) g.parties.shift();
        g.partie++;
        if (Array.isArray(b.program)) { const pr = b.program.filter((x) => PHASES[x]).slice(0, 12); if (pr.length) g.program = pr; }
        g.prizes = cleanPrizes(b.prizes !== undefined ? b.prizes : g.prizes, g.program.length);
        g.results = []; g.mancheLog = []; g.manche = 1; g.phaseIdx = 0; g.winners = []; g.paused = null; g.endedAt = 0;
        g.pool = Array.from({ length: 90 }, (_, i) => i + 1); g.drawn = []; g.seq++; g.drawing = false;
        g.sigs.clear(); g.tombola = null; g.luckyHit = null; g.lucky = null; g.state = 'lobby';
        for (const p of g.players.values()) { p.errors = 0; p.near = 0; buildCartons(g, p, false); }
        break;
      }
      case 'sale': {
        const buyer = cleanText(b.buyer, 40), from = Math.round(Number(b.from)), to = Math.round(Number(b.to || b.from));
        if (!buyer) return send(res, 400, { error: 'buyer_required' });
        if (!(from >= 1 && to >= from && to <= 99999)) return send(res, 400, { error: 'bad_range' });
        if (g.sales.length >= 300) return send(res, 400, { error: 'too_many' });
        const clash = g.sales.find((x) => from <= x.to && to >= x.from);
        if (clash) return send(res, 409, { error: 'overlap', with: clash.buyer, from: clash.from, to: clash.to });
        g.sales.push({ id: rand(4), buyer, from, to, at: Date.now() });
        break;
      }
      case 'unsale':
        g.sales = g.sales.filter((x) => x.id !== String(b.id || ''));
        break;
      case 'restore':
        if (role !== 'host') return send(res, 403, { error: 'co_forbidden' });
        if (!restoreCheckpoint(g, String(b.id || ''))) return send(res, 404, { error: 'no_checkpoint' });
        out.checkpoints = g.checkpoints.map((c) => ({ id: c.id, label: c.label, at: c.at }));
        break;
      case 'setteam': {
        const p = g.players.get(String(b.pid || ''));
        if (p && g.teams.on && g.teams.names.includes(String(b.team || ''))) p.team = String(b.team);
        break;
      }
      case 'cohost':
        g.coToken = rand(12); out.coToken = g.coToken;
        break;
      case 'revoke':
        g.coToken = '';
        break;
      case 'kick': {
        const p = g.players.get(String(b.pid || ''));
        if (p) g.players.delete(p.pid);
        break;
      }
      case 'settings':
        if (b.autoInterval !== undefined) g.autoInterval = Math.round(Math.min(60, Math.max(0, Number(b.autoInterval) || 0)));
        if (b.suspense !== undefined) g.suspense = Math.min(6, Math.max(0, Number(b.suspense) || 0));
        if (b.prizes !== undefined) g.prizes = cleanPrizes(b.prizes, g.program.length);
        if (b.voiceStyle !== undefined && ['vivant', 'sobre'].includes(b.voiceStyle)) g.voiceStyle = b.voiceStyle;
        if (b.sound !== undefined) g.sound = !!b.sound;
        if (b.reactions !== undefined) g.reactions = !!b.reactions;
        if (b.music !== undefined && ['off', 'synth', 'url'].includes(b.music)) g.music = b.music;
        if (b.musicUrl !== undefined) g.musicUrl = /^https?:\/\/\S{3,300}$/.test(String(b.musicUrl)) ? String(b.musicUrl) : '';
        if (b.serie !== undefined) g.serie = cleanSerie(b.serie);
        if (b.autoMark !== undefined && ['player', 'on', 'off'].includes(b.autoMark)) g.autoMark = b.autoMark;
        if (b.teams !== undefined) {
          g.teams = cleanTeams(b.teams);
          for (const p of g.players.values()) if (!g.teams.on || !g.teams.names.includes(p.team)) p.team = '';
        }
        scheduleAuto(g);
        break;
      case 'end':
        if (g.state === 'running' || g.state === 'won') snapshot(g, `Avant fin de partie · manche ${g.manche} · ${g.drawn.length} boules`);
        finishGame(g);
        break;
      default:
        return send(res, 404, { error: 'unknown_action' });
    }
    broadcast(g);
    return send(res, 200, out);
  }

  return send(res, 404, { error: 'not_found' });
}

/* ---------- installation sur l'écran d'accueil (manifest, icônes, service worker) ---------- */
const CRC = (() => { const t = []; for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
function crc32(buf) { let c = 0xffffffff; for (const b of buf) c = CRC[(c ^ b) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; }
function pngChunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
const iconCache = new Map();
function iconPng(size) { // boule dorée avec un L, sur fond tapis vert (plein cadre, utilisable en icône "maskable")
  if (iconCache.has(size)) return iconCache.get(size);
  const raw = Buffer.alloc(size * (size * 4 + 1));
  const bg = [30, 77, 43], gold = [212, 175, 55], dark = [184, 134, 11], white = [255, 248, 230], ink = [44, 30, 15];
  const at = (u, v) => {
    const r = Math.hypot(u, v);
    if (r < 0.215) {
      const L = (u >= -0.09 && u <= -0.02 && v >= -0.13 && v <= 0.13) || (u >= -0.09 && u <= 0.10 && v >= 0.06 && v <= 0.13);
      return L ? ink : white;
    }
    if (r < 0.30) return gold;
    if (r < 0.34) return dark;
    return bg;
  };
  let o = 0;
  for (let y = 0; y < size; y++) {
    raw[o++] = 0;
    for (let x = 0; x < size; x++) {
      let r = 0, g = 0, b = 0;
      for (let sy = 0; sy < 3; sy++) for (let sx = 0; sx < 3; sx++) {
        const c = at((x + (sx + 0.5) / 3) / size - 0.5, (y + (sy + 0.5) / 3) / size - 0.5);
        r += c[0]; g += c[1]; b += c[2];
      }
      raw[o++] = Math.round(r / 9); raw[o++] = Math.round(g / 9); raw[o++] = Math.round(b / 9); raw[o++] = 255;
    }
  }
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4); ihdr[8] = 8; ihdr[9] = 6;
  const png = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), pngChunk('IHDR', ihdr), pngChunk('IDAT', zlib.deflateSync(raw)), pngChunk('IEND', Buffer.alloc(0))]);
  iconCache.set(size, png);
  return png;
}
const MANIFEST = JSON.stringify({
  name: 'Loto Live', short_name: 'Loto', description: 'Loto en ligne et en salle', lang: 'fr',
  start_url: '/', scope: '/', display: 'standalone', background_color: '#2c1e0f', theme_color: '#2c1e0f',
  icons: [{ src: '/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any maskable' },
    { src: '/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any maskable' }],
});
const SW_JS = `self.addEventListener('install',()=>self.skipWaiting());
self.addEventListener('activate',(e)=>e.waitUntil(self.clients.claim()));
self.addEventListener('fetch',(e)=>{
  if(e.request.mode!=='navigate')return;
  e.respondWith(fetch(e.request).catch(()=>new Response('<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><body style="font-family:sans-serif;background:#2c1e0f;color:#f5e6d3;text-align:center;padding:3rem"><h1>Loto Live</h1><p>Pas de connexion. Réessaie dans un instant.</p>',{status:503,headers:{'Content-Type':'text/html; charset=utf-8'}})));
});`;
function servePwa(req, res, p) {
  const m = /^\/(icon-(192|512)|apple-touch-icon)\.png$/.exec(p);
  if (m) {
    res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=86400' });
    res.end(iconPng(m[2] ? Number(m[2]) : 180)); return true;
  }
  if (p === '/manifest.webmanifest') { res.writeHead(200, { 'Content-Type': 'application/manifest+json', 'Cache-Control': 'no-cache' }); res.end(MANIFEST); return true; }
  if (p === '/sw.js') { res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-cache', 'Service-Worker-Allowed': '/' }); res.end(SW_JS); return true; }
  return false;
}

/* ====== Pages du site (tout est dans ce fichier) ====== */
const FILES = {
  '/index.html': {
    type: 'text/html; charset=utf-8',
    body: `<!DOCTYPE html>
<html lang="fr">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>LOTO LIVE</title>
  <link rel="manifest" href="/manifest.webmanifest">
  <meta name="theme-color" content="#2c1e0f">
  <link rel="apple-touch-icon" href="/apple-touch-icon.png">
  <link rel="stylesheet" href="/css/style.css">
</head>
<body>
  <div class="page" style="padding-top:40px">
    <h1 style="font-size:clamp(2.6rem,10vw,4.5rem);text-align:center;text-shadow:3px 3px 0 #8b691b,5px 5px 0 #2c1e0f">🎰 LOTO LIVE</h1>
    <p class="orb" style="text-align:center;color:var(--text2);margin:6px 0 28px">En ligne ou en salle · écran projeté · cartons sur téléphone</p>

    <div class="card" style="margin-bottom:18px">
      <h2 style="margin-bottom:12px">🎤 Je suis l'animateur</h2>
      <a class="btn big" href="/host.html">CRÉER / REPRENDRE UNE PARTIE</a>
    </div>

    <div class="card" style="margin-bottom:18px">
      <h2 style="margin-bottom:12px">📱 Je veux jouer</h2>
      <form id="joinForm" class="row">
        <input type="text" id="code" placeholder="CODE" maxlength="8" autocomplete="off" autocapitalize="characters" style="text-transform:uppercase;letter-spacing:.2em;text-align:center;font-family:'Black Ops One',cursive;font-size:1.6rem">
        <button class="btn green" style="width:auto;flex:none;margin:0;padding:14px 22px">ENTRER</button>
      </form>
      <p style="color:var(--text2);margin-top:8px">Ou scanne le QR code affiché sur l'écran.</p>
    </div>

    <div class="card" style="margin-bottom:18px">
      <h2 style="margin-bottom:12px">🖨 Cartons papier</h2>
      <a class="btn ghost" href="/cartons.html">Générer des cartons numérotés à imprimer (PDF)</a>
    </div>
    <div id="installIdx"></div>
  </div>
  <script src="/js/common.js"></script>
  <script>
    Loto.I18n.init(); Loto.A11y.apply();
    { const b = Loto.installButton(); if (b) document.getElementById('installIdx').append(b); }
    document.getElementById('joinForm').addEventListener('submit', (e) => {
      e.preventDefault();
      const c = document.getElementById('code').value.trim().toUpperCase();
      if (c) location.href = '/j/' + encodeURIComponent(c);
    });
  </script>
</body>
</html>
`,
  },
  '/host.html': {
    type: 'text/html; charset=utf-8',
    body: `<!DOCTYPE html>
<html lang="fr">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>LOTO LIVE · Animateur</title>
  <link rel="manifest" href="/manifest.webmanifest">
  <meta name="theme-color" content="#2c1e0f">
  <link rel="apple-touch-icon" href="/apple-touch-icon.png">
  <link rel="stylesheet" href="/css/style.css">
  <script src="https://cdnjs.cloudflare.com/ajax/libs/qrcodejs/1.0.0/qrcode.min.js"></script>
</head>
<body>

<!-- ============ CONFIGURATION ============ -->
<div id="setupView" class="page hidden">
  <div id="acctBar" class="acctbar"></div>
  <h1 style="text-align:center;font-size:2.4rem;margin-bottom:16px"><img class="brand-logo hidden" data-logo alt="" style="vertical-align:middle;margin-right:8px"><span data-brand data-def="🎤 NOUVELLE PARTIE">🎤 NOUVELLE PARTIE</span></h1>
  <div class="card">
    <div class="field">
      <span class="label">Type de partie</span>
      <div class="mode-choice">
        <div class="mode-opt sel" data-mode="online"><div class="ico">📱</div><b>EN LIGNE</b><small>Les joueurs scannent le QR code, choisissent un pseudo + avatar et ont leurs cartons sur leur téléphone</small></div>
        <div class="mode-opt" data-mode="reel"><div class="ico">🎟️</div><b>EN RÉEL</b><small>Cartons papier achetés sur place. Tu tires les boules, tout le monde suit sur l'écran projeté</small></div>
      </div>
    </div>

    <div class="field">
      <span class="label">Programme des parties</span>
      <div id="programList"></div>
      <div class="row">
        <button class="btn ghost small" id="addPhase" type="button">➕ Ajouter une partie</button>
        <button class="btn ghost small" id="presetClassic" type="button">↺ Classique</button>
      </div>
      <p style="color:var(--text2);font-size:.9rem;margin-top:6px">Chaque « QUINE » démarre une nouvelle manche (boulier vidé, nouveaux cartons en ligne).</p>
    </div>

    <div class="row">
      <div class="field" id="cppField"><label for="cpp">Cartons max / joueur</label><input type="number" id="cpp" min="1" max="50" value="20"></div>
      <div class="field"><label for="suspense">Suspense (secondes)</label>
        <select id="suspense"><option value="0">Aucun</option><option value="1">1 s</option><option value="2" selected>2 s</option><option value="3">3 s</option><option value="4">4 s</option></select></div>
      <div class="field"><label for="auto">Tirage automatique</label>
        <select id="auto"><option value="0" selected>Non (clic à chaque boule)</option><option value="3">Toutes les 3 s</option><option value="5">Toutes les 5 s</option><option value="8">Toutes les 8 s</option><option value="10">Toutes les 10 s</option><option value="15">Toutes les 15 s</option><option value="20">Toutes les 20 s</option><option value="30">Toutes les 30 s</option></select></div>
    </div>
    <label id="customField" style="display:flex;gap:10px;align-items:center;margin-bottom:14px;font-weight:600"><input type="checkbox" id="allowCustom" checked style="width:22px;height:22px;accent-color:var(--gold)"> Les joueurs peuvent aussi choisir eux-mêmes les numéros de leurs cartons</label>
    <label id="checkField" style="display:flex;gap:10px;align-items:center;margin-bottom:14px;font-weight:600"><input type="checkbox" id="checkMarks" checked style="width:22px;height:22px;accent-color:var(--gold)"> Contrôler les cochages : message « non tiré » si un joueur coche un numéro pas encore sorti, avertissement toutes les 3 erreurs</label>
    <div class="field hidden" id="serieField"><label for="serie">Série des cartons papier (pour les vérifier avec leur numéro)</label>
      <input type="text" id="serie" maxlength="6" placeholder="Ex : ASSO (vide = au hasard)" style="text-transform:uppercase"></div>
    <div class="row" style="margin-bottom:10px">
      <button class="btn ghost" id="themeSetupBtn" type="button" style="margin:0">🎨 Thème : couleurs, logo</button>
      <button class="btn ghost" id="histBtn" type="button" style="margin:0">📜 Mes parties précédentes</button>
      <button class="btn ghost" id="dashBtn" type="button" style="margin:0">📊 Tableau de bord</button>
    </div>
    <button class="btn big" id="createBtn">🚀 CRÉER LA PARTIE</button>
    <p id="setupErr" style="color:#ff8a80;font-weight:700;text-align:center"></p>
  </div>
  <div id="installHost" style="margin-top:12px"></div>
  <p style="text-align:center;margin-top:14px"><a href="/" style="color:var(--gold)">← Accueil</a></p>
</div>

<!-- ============ CONSOLE ============ -->
<div id="consoleView" class="console hidden">
  <aside class="panel">
    <div style="text-align:center;margin-bottom:8px">
      <div class="tiny">Code de la partie</div>
      <div class="code-big" id="codeBig"></div>
      <span id="modeBadge" class="badge"></span>
    </div>
    <div id="steps"></div>
    <button class="btn" id="startBtn">▶ DÉMARRER</button>
    <button class="btn green" id="nextBtn">⭐ PHASE SUIVANTE</button>
    <button class="btn red hidden" id="announceBtn">🎉 QUINE ANNONCÉE !</button>
    <button class="btn ghost" id="undoBtn">↩ Annuler dernier tirage</button>
    <button class="btn blue" id="verifyBtn">🔎 Vérifier un carton</button>
    <button class="btn ghost" id="toolsBtn">🧰 Outils : pause, messages, lots…</button>
    <div class="tiny" style="text-align:center">⌨️ Espace tirer · A tirage auto · P pause · U annuler · V vérifier · O outils</div>
    <div class="spacer"></div>
    <a class="btn blue" id="screenLink" href="#" target="_blank" rel="noopener">📺 Ouvrir l'écran projeté</a>
    <a class="btn ghost" id="papLink" href="/cartons.html" target="_blank" rel="noopener">🖨 Cartons papier (PDF)</a>
    <button class="btn ghost" id="endBtn">⏹ Terminer la partie</button>
    <button class="btn ghost" id="newBtn">🏠 Nouvelle partie</button>
    <div style="text-align:center"><span class="dot" id="connDot"></span> <span class="tiny" id="connTxt">connexion…</span></div>
  </aside>

  <section class="center">
    <div class="cage-area">
      <div id="cage" class="lottery-cage"><div id="cageBall" class="cage-ball">--</div></div>
    </div>
    <div id="statusBars"></div>
    <div id="winBanner" class="win-banner hidden"></div>
    <div class="board-wrap"><div class="grid" id="board"></div></div>
  </section>

  <aside class="panel">
    <button class="btn draw" id="drawBtn">🎲 TIRER</button>
    <div class="row" style="margin-bottom:8px">
      <div><div class="tiny">Tirages</div><div class="display" style="font-size:1.8rem;color:var(--gold)"><span id="count">0</span><small style="font-size:.9rem"> / 90</small></div></div>
      <div class="last-balls" id="last3"></div>
    </div>
    <div class="field" style="margin-bottom:8px"><label for="autoSel">Tirage auto</label>
      <select id="autoSel"><option value="0">Désactivé</option><option value="3">3 s</option><option value="5">5 s</option><option value="8">8 s</option><option value="10">10 s</option><option value="15">15 s</option><option value="20">20 s</option><option value="30">30 s</option></select><div class="tiny" id="autoCount" style="margin-top:4px"></div></div>
    <button class="btn ghost" id="voiceBtn">🔇 Voix : désactivée</button>

    <div style="text-align:center;margin:6px 0">
      <div id="qr"></div>
      <div class="tiny" id="qrLabel" style="margin-top:6px"></div>
      <button class="btn ghost small" id="copyBtn" style="margin-top:6px">📋 Copier le lien</button>
    </div>

    <div id="playersBlock" class="panel" style="padding:8px;flex:1;background:rgba(0,0,0,.25);border-width:2px;box-shadow:none">
      <div class="tiny" style="margin-bottom:6px"><span id="playersTitle">Joueurs</span></div>
      <div class="player-list" id="players"></div>
    </div>
  </aside>
</div>

<!-- Cartons d'un joueur (suivi animateur) -->
<div id="pModal" class="overlay hidden" style="justify-content:flex-start;overflow-y:auto">
  <div class="row" style="width:min(1100px,96vw);flex:none"><div id="pHead" style="text-align:left"></div><button class="btn ghost" id="pClose" style="width:auto;flex:none;margin:0">✕ Fermer</button></div>
  <div class="cartons-grid" id="pCartons"></div>
</div>

<script src="/js/common.js"></script>
<script src="/js/host.js"></script>
</body>
</html>
`,
  },
  '/screen.html': {
    type: 'text/html; charset=utf-8',
    body: `<!DOCTYPE html>
<html lang="fr">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>LOTO LIVE · Écran</title>
  <link rel="manifest" href="/manifest.webmanifest">
  <meta name="theme-color" content="#2c1e0f">
  <link rel="apple-touch-icon" href="/apple-touch-icon.png">
  <link rel="stylesheet" href="/css/style.css">
  <script src="https://cdnjs.cloudflare.com/ajax/libs/qrcodejs/1.0.0/qrcode.min.js"></script>
</head>
<body class="screen">
  <div class="s-wrap">
    <header class="s-top">
      <div class="brand"><img class="brand-logo hidden" data-logo alt=""><div class="title" data-brand data-def="🎰 LOTO">🎰 LOTO</div></div>
      <div class="phase-box">
        <div class="phase" id="phase">…</div>
        <div class="prize hidden" id="prize"></div>
      </div>
      <div class="cnt"><span id="count">0</span> / 90</div>
    </header>
    <main class="s-main">
      <section class="s-left">
        <div id="cage" class="lottery-cage"><div id="ball" class="cage-ball">--</div></div>
        <div class="last-balls" id="lastBalls"></div>
        <div class="auto-timer hidden" id="autoTimer"></div>
        <div class="hype hidden" id="hype"></div>
      </section>
      <section class="board-wrap"><div class="grid" id="board"></div></section>
      <aside class="s-right">
        <div class="join-card">
          <div class="tiny" id="joinLabel">Rejoins la partie</div>
          <div id="qr"></div>
          <div class="code-big" id="code"></div>
          <p id="joinUrl" style="font-size:.85rem;color:var(--text2);word-break:break-all"></p>
        </div>
        <div class="tiny" id="playersTitle"></div>
        <div class="avatar-wall" id="players"></div>
        <div class="team-board hidden" id="teamBoard"></div>
      </aside>
    </main>
  </div>

  <div id="overlay" class="overlay hidden"></div>
  <div id="ribbon" class="ribbon hidden"></div>
  <div id="reacts" class="reacts"></div>
  <div id="tombolaBox" class="special hidden"></div>
  <div id="luckyBox" class="special hidden"></div>
  <div id="connBadge" class="conn-badge hidden">📡 Reconnexion…</div>
  <button class="fab" id="soundBtn" title="Couper / remettre les sons" style="right:76px">🎵</button>
  <button class="fab" id="a11yBtn" title="Affichage malvoyants : gros caractères et voix qui répète le dernier numéro" style="right:138px">👁</button>
  <button class="fab" id="voiceBtn" title="Activer / couper la voix">🔇</button>

  <script src="/js/common.js"></script>
  <script src="/js/screen.js"></script>
</body>
</html>
`,
  },
  '/play.html': {
    type: 'text/html; charset=utf-8',
    body: `<!DOCTYPE html>
<html lang="fr">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
  <meta name="theme-color" content="#2c1e0f">
  <link rel="manifest" href="/manifest.webmanifest">
  <link rel="apple-touch-icon" href="/apple-touch-icon.png">
  <meta name="mobile-web-app-capable" content="yes">
  <meta name="apple-mobile-web-app-capable" content="yes">
  <title>LOTO LIVE</title>
  <link rel="stylesheet" href="/css/style.css">
</head>
<body class="play">

  <!-- Erreur -->
  <div id="errorView" class="page hidden">
    <div class="card" style="text-align:center">
      <h2 id="errTitle">Oups</h2>
      <p id="errMsg" style="margin:12px 0"></p>
      <a class="btn" href="/">Accueil</a>
    </div>
  </div>

  <!-- Inscription (partie en ligne) -->
  <div id="joinView" class="page hidden">
    <h1 style="text-align:center;font-size:2.2rem;margin-bottom:6px"><img class="brand-logo hidden" data-logo alt="" style="vertical-align:middle;margin-right:8px"><span data-brand data-def="🎰 LOTO">🎰 LOTO</span></h1>
    <p class="orb" style="text-align:center;color:var(--text2);margin-bottom:14px">Partie <b id="joinCode" style="color:var(--gold)"></b></p>
    <div class="card">
      <div class="field"><label for="pseudo">Ton pseudo</label><input type="text" id="pseudo" maxlength="16" placeholder="Ex : Marie" autocomplete="nickname"></div>
      <div class="field"><span class="label">Ton avatar</span><div class="avatar-grid" id="avatars"></div></div>
      <div class="field hidden" id="teamField"><label for="teamSel">Ta table / équipe</label><select id="teamSel"></select></div>
      <button class="btn big" id="joinBtn">🎟️ REJOINDRE LA PARTIE</button>
      <p id="joinErr" style="color:#ff8a80;font-weight:700;text-align:center"></p>
    </div>
    <details class="card recover" id="recoverBox" style="margin-top:12px;padding:14px">
      <summary>🔑 J'ai déjà rejoint cette partie</summary>
      <p style="color:var(--text2);margin:8px 0">Tu changes de téléphone ou tu as fermé la page ? Retape ton pseudo et ton code à 4 chiffres (donné à l'inscription).</p>
      <div class="row"><input type="text" id="rcPseudo" maxlength="16" placeholder="Pseudo"><input type="text" id="rcPin" inputmode="numeric" maxlength="4" placeholder="Code" style="text-align:center;letter-spacing:.3em"></div>
      <button class="btn green" id="rcBtn" style="margin-top:10px">RETROUVER MES CARTONS</button>
      <p id="rcErr" style="color:#ff8a80;font-weight:700;text-align:center"></p>
    </details>
    <div id="installJoin" style="margin-top:12px"></div>
  </div>

  <!-- Choix des cartons -->
  <div id="cartonsView" class="page hidden">
    <h2 style="text-align:center;font-size:1.9rem;margin-bottom:4px">🎟️ TES CARTONS</h2>
    <p class="orb" style="text-align:center;color:var(--text2);margin-bottom:12px">Maximum <b id="maxC" style="color:var(--gold)"></b> cartons</p>
    <div class="card" style="margin-bottom:12px;padding:16px">
      <span class="label">🎲 Cartons tirés au sort</span>
      <div class="stepper"><button id="rMinus" type="button">−</button><div class="val" id="rVal">3</div><button id="rPlus" type="button">+</button></div>
      <div class="quick" id="quick"></div>
    </div>
    <div class="card" id="customCard" style="margin-bottom:12px;padding:16px">
      <span class="label">✍️ Cartons que je compose moi-même</span>
      <div id="customList"></div>
      <button class="btn ghost" id="addCustom" type="button" style="margin:0">➕ Créer un carton (je choisis mes 15 numéros)</button>
    </div>
    <div class="pinbox" id="pinBox">🔑 Ton code de reprise : <b id="pinVal"></b><small>Note-le : il permet de retrouver tes cartons depuis un autre téléphone.</small></div>
    <div class="total" id="totalLine"></div>
    <button class="btn big" id="saveCartons">✅ VALIDER MES CARTONS</button>
    <button class="btn ghost" id="rerollCartons">🎲 Valider et retirer de nouveaux numéros au sort</button>
    <button class="btn ghost hidden" id="cancelCartons">Annuler</button>
    <p id="cartonsErr" style="color:#ff8a80;font-weight:700;text-align:center"></p>
  </div>

  <!-- Éditeur d'un carton -->
  <div id="editorView" class="overlay hidden">
    <h2>✍️ Choisis tes 15 numéros</h2>
    <div class="carton"><div class="carton-h"><span>TON CARTON</span><span id="edCount">0 / 15</span></div><div id="edRows"></div></div>
    <div class="picker" id="picker"></div>
    <div class="row" style="width:min(430px,95vw)"><button class="btn ghost" id="edRandom" type="button" style="margin:0">🎲 Compléter au hasard</button><button class="btn red" id="edCancel" type="button" style="margin:0">Annuler</button></div>
    <button class="btn big" id="edOk" type="button" style="width:min(430px,95vw)" disabled>AJOUTER CE CARTON</button>
  </div>

  <!-- Jeu (joueur en ligne) -->
  <div id="gameView" class="hidden">
    <div class="p-top">
      <div class="me"><span class="av" id="meAv"></span><span id="mePseudo" style="overflow:hidden;text-overflow:ellipsis"></span><span id="meBadges" class="badges"></span><span class="dot" id="connDot"></span></div>
      <div class="phase" id="phase"></div>
    </div>
    <div id="msgBar" class="p-msg hidden"></div>
    <div id="winBar" class="p-win-bar hidden"></div>
    <div class="p-live">
      <div class="cage-ball big" id="bigBall">--</div>
      <div style="flex:none"><div class="tiny">Tirages</div><div class="display" style="color:var(--gold);font-size:1.5rem"><span id="count">0</span>/90</div></div>
      <div class="hist" id="hist"></div>
    </div>
    <div id="reactRow" class="react-row hidden"></div>
    <div class="tabs"><div class="tab sel" data-tab="cartons">🎟️ Mes cartons</div><div class="tab" data-tab="board">🔢 Tableau</div><div class="tab hidden" id="teamTab" data-tab="teams">🏅 Tables</div></div>
    <div class="p-body">
      <div id="p-cartons-view">
        <div id="waiting" class="waiting hidden">⏳ La partie est déjà commencée.<br>Tu recevras tes cartons à la prochaine manche !</div>
        <div id="lobbyMsg" class="waiting hidden">⏳ En attente du départ de l'animateur…</div>
        <div id="cartons"></div>
        <button class="btn ghost hidden" id="editBtn" style="margin-top:10px">✏️ Modifier mes cartons</button>
        <div class="tiny" id="cartonCount" style="text-align:center;margin-bottom:8px"></div>
        <div class="my-prizes hidden" id="myPrizes"></div>
        <div class="p-opts" style="margin-top:10px">
          <label><input type="checkbox" id="optHint" checked> Surligner les numéros sortis</label>
          <label><input type="checkbox" id="optAuto"> Cocher automatiquement</label>
          <label><input type="checkbox" id="optCompact"> Affichage compact (2 cartons par ligne)</label>
          <label id="optVoiceRow"><input type="checkbox" id="optVoice"> Annoncer les numéros à voix haute</label>
          <label><input type="checkbox" id="optA11y"> 👁 Affichage malvoyants (gros caractères + voix)</label>
        </div>
        <div class="p-opts"><label>🌐 <span class="langSlot"></span></label></div>
        <div class="pinbox" style="margin-top:10px">🔑 Code de reprise : <b id="pinVal2"></b></div>
        <div id="installBox" style="margin-top:10px"></div>
        <p style="text-align:center;color:var(--text2);margin-top:10px;font-size:.9rem">Touche un numéro pour le cocher. Les gagnants sont détectés automatiquement par le serveur 🏆</p>
      </div>
      <div id="p-board-view" class="hidden"><div class="grid" id="board"></div></div>
      <div id="p-teams-view" class="hidden"><div class="card" id="teamBox" style="padding:14px"></div></div>
    </div>
  </div>

  <!-- Suivi (partie en réel) -->
  <div id="specView" class="hidden">
    <div class="p-top"><div class="me"><span class="av">🎟️</span><span>Suivi en direct</span><span class="dot" id="specDot"></span></div><div class="phase" id="specPhase"></div></div>
    <div id="specMsg" class="p-msg hidden"></div>
    <div id="specWinBar" class="p-win-bar hidden"></div>
    <div class="p-live">
      <div class="cage-ball big" id="specBall">--</div>
      <div style="flex:none"><div class="tiny">Tirages</div><div class="display" style="color:var(--gold);font-size:1.5rem"><span id="specCount">0</span>/90</div></div>
      <div class="hist" id="specHist"></div>
    </div>
    <div class="p-body">
      <div class="grid" id="specBoard"></div>
      <p style="text-align:center;color:var(--text2);margin-top:12px">Coche tes cartons papier en suivant les numéros ici ou sur l'écran 👀</p>
      <div class="p-opts" style="margin-top:10px"><label><input type="checkbox" id="specVoice"> Annoncer les numéros à voix haute</label><label><input type="checkbox" id="specA11y"> 👁 Affichage malvoyants (gros caractères + voix)</label></div>
      <div class="p-opts"><label>🌐 <span class="langSlot"></span></label></div>
      <div id="installSpec" style="margin-top:10px"></div>
    </div>
  </div>

  <div id="warnOv" class="overlay hidden" style="z-index:70"></div>
  <div id="overlay" class="overlay hidden"></div>
  <script src="/js/common.js"></script>
  <script src="/js/play.js"></script>
</body>
</html>
`,
  },
  '/cartons.html': {
    type: 'text/html; charset=utf-8',
    body: `<!DOCTYPE html>
<html lang="fr">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>Générateur de Cartons de Loto · Centrage Parfait</title>
    <script src="https://cdnjs.cloudflare.com/ajax/libs/jspdf/2.5.1/jspdf.umd.min.js"></script>
    <style>
        @import url('https://fonts.googleapis.com/css2?family=Orbitron:wght@400;700;900&family=Rajdhani:wght@300;400;600;700&family=Black+Ops+One&display=swap');
        
        * {
            box-sizing: border-box;
            margin: 0;
            padding: 0;
        }
        
        body {
            background: linear-gradient(145deg, #1a3a2a, #2a4a3a);
            min-height: 100vh;
            display: flex;
            align-items: center;
            justify-content: center;
            font-family: 'Rajdhani', sans-serif;
            padding: 15px;
        }
        
        .container {
            max-width: 1100px;
            width: 100%;
            background: linear-gradient(145deg, #3d2e1b, #5a442a);
            border: 6px solid #d4af37;
            border-radius: 50px;
            padding: 30px;
            box-shadow: 0 20px 40px rgba(0,0,0,0.7), 0 0 0 2px #f5e6d3 inset;
            color: #f9e9cf;
        }
        
        h1 {
            font-size: 3.2rem;
            text-align: center;
            color: #ffd966;
            font-family: 'Black Ops One', cursive;
            margin-bottom: 5px;
            text-shadow: 3px 3px 0 #8b691b, 5px 5px 0 #2c1e0f;
            letter-spacing: 3px;
        }
        
        .subtitle {
            text-align: center;
            font-size: 1.3rem;
            border-bottom: 3px solid #d4af37;
            padding-bottom: 18px;
            margin-bottom: 25px;
            font-weight: 600;
            color: #f5d78c;
            font-family: 'Orbitron', sans-serif;
        }
        
        .config-panel {
            display: grid;
            grid-template-columns: repeat(3, 1fr);
            gap: 20px;
            background: rgba(0, 0, 0, 0.4);
            border-radius: 50px;
            padding: 25px;
            margin-bottom: 30px;
            border: 3px solid #b8860b;
            backdrop-filter: blur(5px);
        }
        
        .config-item {
            background: linear-gradient(145deg, #4a3720, #2c1e0f);
            border-radius: 40px;
            padding: 20px;
            text-align: center;
            border: 3px solid #d4af37;
            box-shadow: 0 5px 0 #6b4f1c;
        }
        
        .config-item label {
            display: block;
            color: #ffd966;
            font-weight: bold;
            font-size: 1.1rem;
            margin-bottom: 12px;
            text-transform: uppercase;
            font-family: 'Orbitron', sans-serif;
            letter-spacing: 1px;
        }
        
        .config-item input {
            width: 100%;
            padding: 12px;
            background: #2a1c0a;
            border: 3px solid #e7b42c;
            border-radius: 50px;
            color: #ffefc0;
            font-size: 2.2rem;
            font-weight: bold;
            text-align: center;
            font-family: 'Black Ops One', cursive;
        }
        
        .badge {
            background: #d4af37;
            color: #2a1c0c;
            padding: 10px;
            border-radius: 40px;
            margin-top: 15px;
            font-weight: 900;
            font-size: 1.3rem;
            font-family: 'Black Ops One', cursive;
            border: 2px solid #ffea9c;
        }
        
        .btn {
            flex: 1;
            padding: 20px 30px;
            border: none;
            border-radius: 60px;
            font-size: 1.6rem;
            font-weight: bold;
            cursor: pointer;
            border: 4px solid #f5e6d3;
            transition: all 0.3s ease;
            background: radial-gradient(circle at 30% 30%, #eac358, #b8860b);
            color: #251a0c;
            font-family: 'Black Ops One', cursive;
            text-shadow: 1px 1px 0 #ffd58c;
            box-shadow: 0 8px 0 #6a4e1e, 0 12px 20px rgba(0,0,0,0.5);
        }
        
        .btn:hover {
            transform: translateY(-6px);
            box-shadow: 0 12px 0 #6a4e1e, 0 18px 25px black;
        }
        
        .actions {
            display: flex;
            gap: 25px;
            margin-top: 30px;
        }
        
        .footer {
            text-align: center;
            margin-top: 30px;
            color: #eacb8a;
            font-weight: 600;
            font-size: 1.1rem;
        }
        
        #statusMessage {
            text-align: center;
            margin-top: 15px;
            color: #ffd58c;
            font-size: 1.2rem;
            min-height: 30px;
            font-weight: bold;
        }
    </style>
</head>
<body>
<div class="container">
    <h1>LOTO · CARTONS DE JEU</h1>
    <div class="subtitle">Générateur professionnel · 6 à 8 cartons par feuille</div>

    <div class="config-panel">
        <div class="config-item">
            <label>FEUILLES A4</label>
            <input type="number" id="feuilles" min="1" max="20" value="2">
            <div class="badge" id="feuillesBadge">2 feuilles</div>
        </div>
        <div class="config-item">
            <label>CARTONS / FEUILLE</label>
            <input type="number" id="cartons" min="1" max="8" value="6">
            <div class="badge" id="cartonsBadge">6 cartons</div>
        </div>
        <div class="config-item">
            <label>SERIE (LETTRES)</label>
            <input type="text" id="serie" maxlength="6" value="" style="text-transform:uppercase;text-align:center">
            <div class="badge" id="serieBadge">Série</div>
        </div>
        <div class="config-item">
            <label>PREMIER N° DE CARTON</label>
            <input type="number" id="premier" min="1" max="99000" value="1">
            <div class="badge" id="rangeBadge">N° 1 à 12</div>
        </div>
        <div class="config-item">
            <label>TOTAL CARTONS</label>
            <div class="badge" id="totalBadge" style="font-size:2.2rem;">12</div>
        </div>
    </div>

    <div class="actions">
        <button class="btn" id="generateBtn">GENERER PDF</button>
        <button class="btn" id="refreshBtn">NOUVELLE SERIE</button>
    </div>
    <div id="statusMessage"></div>
    <div class="footer">Chaque carton porte un numéro unique : l'animateur peut le vérifier dans LOTO LIVE (« Vérifier un carton ») en tapant son numéro, à condition d'avoir réglé la même série.<br><a href="/" style="color:#ffd966">← Retour à LOTO LIVE</a></div>
</div>

<script>
(function() {
    // Éléments DOM
    const feuillesInput = document.getElementById('feuilles');
    const cartonsInput = document.getElementById('cartons');
    const feuillesBadge = document.getElementById('feuillesBadge');
    const cartonsBadge = document.getElementById('cartonsBadge');
    const totalBadge = document.getElementById('totalBadge');
    const generateBtn = document.getElementById('generateBtn');
    const refreshBtn = document.getElementById('refreshBtn');
    const statusMessage = document.getElementById('statusMessage');

    // Variable pour stocker les derniers cartons générés
    let derniersCartons = null;

    // Met à jour les badges
    function updateCounters() {
        const f = parseInt(feuillesInput.value) || 1;
        const c = parseInt(cartonsInput.value) || 6;
        feuillesBadge.textContent = f + ' feuille' + (f > 1 ? 's' : '');
        cartonsBadge.textContent = c + ' carton' + (c > 1 ? 's' : '');
        totalBadge.textContent = f * c;
        serieBadge.textContent = 'Série ' + getSerie();
        rangeBadge.textContent = 'N° ' + getPremier() + ' à ' + (getPremier() + f * c - 1);
    }

    // Carton déterministe : même (série, numéro) = même carton, dans LOTO LIVE comme sur le papier
    function cartonFromSeed(serie, n) {
        let s = 0x811c9dc5; const str = String(serie) + ':' + n;
        for (let i = 0; i < str.length; i++) { s ^= str.charCodeAt(i); s = Math.imul(s, 16777619) >>> 0; }
        const rnd = () => { s = (s + 0x6D2B79F5) >>> 0; let t = s; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
        const a = Array.from({ length: 90 }, (_, i) => i + 1);
        for (let i = 89; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
        const x = a.slice(0, 15);
        return [0, 5, 10].map((k) => x.slice(k, k + 5).sort((p, q) => p - q));
    }
    const serieInput = document.getElementById('serie');
    const premierInput = document.getElementById('premier');
    const serieBadge = document.getElementById('serieBadge');
    const rangeBadge = document.getElementById('rangeBadge');
    const randomSerie = () => Array.from({ length: 4 }, () => 'ABCDEFGHJKLMNPQRSTUVWXYZ'[Math.floor(Math.random() * 24)]).join('');
    const getSerie = () => (serieInput.value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6)) || 'LOTO';
    const getPremier = () => Math.max(1, Math.min(99000, parseInt(premierInput.value) || 1));
    const pad = (n) => String(n).padStart(4, '0');
    const qs = new URLSearchParams(location.search);
    serieInput.value = (qs.get('serie') || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6) || randomSerie();

    function genererTousCartons(nbFeuilles, nbCartonsParFeuille) {
        const serie = getSerie(), premier = getPremier();
        const toutes = [];
        for (let f = 0; f < nbFeuilles; f++) {
            const cartonsFeuille = [];
            for (let c = 0; c < nbCartonsParFeuille; c++) {
                const n = premier + f * nbCartonsParFeuille + c;
                cartonsFeuille.push({ n, rows: cartonFromSeed(serie, n) });
            }
            toutes.push(cartonsFeuille);
        }
        return toutes;
    }

    function melangerCartons() {
        serieInput.value = randomSerie();
        updateCounters();
        statusMessage.innerHTML = '✓ Nouvelle série : ' + getSerie();
        setTimeout(() => { statusMessage.innerHTML = ''; }, 2500);
    }

    // Fonction principale de génération PDF
    function genererPDF() {
        try {
            const nbFeuilles = parseInt(feuillesInput.value) || 1;
            const nbCartons = parseInt(cartonsInput.value) || 6;

            const serie = getSerie();
            const toutesFeuilles = genererTousCartons(nbFeuilles, nbCartons);

            // Initialisation PDF
            const doc = new jspdf.jsPDF({
                orientation: 'portrait',
                unit: 'mm',
                format: 'a4'
            });

            const pageW = 210;
            const pageH = 297;
            const marge = 12;

            // Dimensions des cartons
            const cartonW = 86;
            const cartonH = 54;
            
            // Espacement entre cartons
            const espaceX = 10;
            const espaceY = 8;

            const startX = marge;
            const startY = 25;

            // Palette de couleurs douces
            const couleursCarton = [
                [255, 240, 210], // crème
                [255, 225, 215], // pêche
                [225, 245, 220], // menthe
                [215, 235, 250], // ciel
                [255, 235, 190], // vanille
                [250, 225, 225], // rose pâle
                [240, 230, 255], // lavande
                [230, 245, 235]  // pastel vert
            ];

            for (let f = 0; f < nbFeuilles; f++) {
                if (f > 0) {
                    doc.addPage();
                }

                // Titre principal
                doc.setFontSize(22);
                doc.setTextColor(180, 140, 60);
                doc.setFont('helvetica', 'bold');
                doc.text('CARTONS DE LOTO', 105, 15, { align: 'center' });

                const cartons = toutesFeuilles[f];

                for (let idx = 0; idx < cartons.length; idx++) {
                    const carton = cartons[idx].rows;
                    const numCarton = cartons[idx].n;
                    const col = idx % 2;
                    const row = Math.floor(idx / 2);

                    const x = startX + col * (cartonW + espaceX);
                    const y = startY + row * (cartonH + espaceY);

                    // Couleur de fond
                    const couleurIdx = idx % couleursCarton.length;
                    const bg = couleursCarton[couleurIdx];

                    // Fond du carton
                    doc.setFillColor(bg[0], bg[1], bg[2]);
                    doc.setDrawColor(140, 100, 40);
                    doc.setLineWidth(0.6);
                    doc.roundedRect(x, y, cartonW, cartonH, 3, 3, 'FD');

                    // Cadre intérieur doré
                    doc.setDrawColor(200, 160, 60);
                    doc.setLineWidth(0.2);
                    doc.roundedRect(x + 0.8, y + 0.8, cartonW - 1.6, cartonH - 1.6, 2, 2, 'S');

                    // === NUMERO UNIQUE DU CARTON + SERIE ===
                    doc.setFillColor(200, 150, 40);
                    doc.setDrawColor(255, 215, 100);
                    doc.roundedRect(x + 4, y + 4, 26, 8, 2, 2, 'FD');
                    doc.setTextColor(255, 255, 255);
                    doc.setFontSize(10);
                    doc.setFont('helvetica', 'bold');
                    doc.text('N° ' + pad(numCarton), x + 17, y + 8, { align: 'center', baseline: 'middle' });
                    doc.setTextColor(120, 85, 30);
                    doc.setFontSize(9);
                    doc.text('Série ' + serie, x + cartonW - 5, y + 8, { align: 'right', baseline: 'middle' });

                    // === GRILLE PARFAITEMENT AJUSTEE ===
                    // Dimensions des cases
                    const nbColonnes = 5;
                    const nbLignes = 3;
                    
                    // Zone de la grille (on laisse de l'espace en haut pour le numéro)
                    const grilleX = x + 5;
                    const grilleY = y + 16;
                    const grilleW = cartonW - 10;
                    const grilleH = cartonH - 22;
                    
                    // Taille de chaque case
                    const caseW = grilleW / nbColonnes;
                    const caseH = grilleH / nbLignes;

                    for (let lig = 0; lig < 3; lig++) {
                        for (let c = 0; c < 5; c++) {
                            const num = carton[lig][c];
                            
                            // Position de la case
                            const caseX = grilleX + c * caseW;
                            const caseY = grilleY + lig * caseH;
                            
                            // Fond de case blanc
                            doc.setFillColor(255, 255, 255);
                            doc.setDrawColor(180, 140, 70);
                            doc.setLineWidth(0.15);
                            doc.rect(caseX, caseY, caseW, caseH, 'FD');

                            // Petit liseré doré
                            doc.setDrawColor(220, 180, 70);
                            doc.setLineWidth(0.1);
                            doc.rect(caseX, caseY, caseW, caseH, 'S');

                            // === NUMERO PARFAITEMENT CENTRE DANS LA CASE ===
                            doc.setTextColor(20, 15, 5);
                            doc.setFontSize(10);
                            doc.setFont('helvetica', 'bold');
                            
                            // Calcul du centrage parfait
                            const centreCaseX = caseX + caseW / 2;
                            const centreCaseY = caseY + caseH / 2;
                            
                            // Ajustement selon le nombre de chiffres
                            doc.text(String(num), centreCaseX, centreCaseY, { align: 'center', baseline: 'middle' });
                        }
                    }
                }

                // Ligne décorative en bas
                doc.setDrawColor(180, 140, 60);
                doc.setLineWidth(0.2);
                doc.line(marge, pageH - 15, pageW - marge, pageH - 15);
                
                // Date discrète
                doc.setFontSize(8);
                doc.setTextColor(150, 130, 90);
                doc.text(new Date().toLocaleDateString('fr-FR'), 105, pageH - 8, { align: 'center' });
            }

            // Sauvegarde
            doc.save('Loto_serie_' + serie + '_' + pad(getPremier()) + '.pdf');
            
            statusMessage.innerHTML = '✓ PDF généré avec succès (' + (nbFeuilles * nbCartons) + ' cartons)';
            setTimeout(() => { statusMessage.innerHTML = ''; }, 3000);
            
        } catch (error) {
            console.error('Erreur PDF:', error);
            statusMessage.innerHTML = '✗ Erreur : ' + error.message;
        }
    }

    // Event listeners
    serieInput.addEventListener('input', updateCounters);
    premierInput.addEventListener('input', updateCounters);
    feuillesInput.addEventListener('input', updateCounters);
    cartonsInput.addEventListener('input', updateCounters);
    
    refreshBtn.addEventListener('click', (e) => {
        e.preventDefault();
        melangerCartons();
    });
    
    generateBtn.addEventListener('click', (e) => {
        e.preventDefault();
        genererPDF();
    });

    // Initialisation
    updateCounters();
})();
</script>
</body>
</html>`,
  },
  '/css/style.css': {
    type: 'text/css; charset=utf-8',
    body: `@import url('https://fonts.googleapis.com/css2?family=Orbitron:wght@400;700;900&family=Rajdhani:wght@400;600;700&family=Black+Ops+One&display=swap');

:root {
  --bg: #2c1e0f; --bg2: #3d2b17; --gold: #d4af37; --gold-d: #b8860b;
  --red: #c41e3a; --green: #2e7d32; --felt: #1e4d2b; --panel: #4a3720;
  --text: #f5e6d3; --text2: #d4b68a; --blue: #3c5a7e;
}
* { box-sizing: border-box; margin: 0; padding: 0; }
html, body { min-height: 100%; }
body {
  font-family: 'Rajdhani', system-ui, sans-serif;
  background: var(--bg);
  background-image: radial-gradient(circle at 20% 30%, rgba(180,130,70,.22), transparent 35%),
                    radial-gradient(circle at 80% 70%, rgba(30,77,43,.28), transparent 35%);
  background-attachment: fixed;
  color: var(--text);
  -webkit-tap-highlight-color: transparent;
}
.hidden { display: none !important; }
h1, h2, h3 { font-family: 'Black Ops One', cursive; color: var(--gold); font-weight: 400; }
.display { font-family: 'Black Ops One', cursive; }
.orb { font-family: 'Orbitron', sans-serif; }
.tiny { font-size: .75rem; color: var(--text2); text-transform: uppercase; letter-spacing: 1px; font-family: 'Orbitron', sans-serif; }

/* ---------- boutons ---------- */
.btn {
  display: inline-flex; align-items: center; justify-content: center; gap: 6px;
  background: linear-gradient(135deg, var(--gold), var(--gold-d)); color: #2c1e0f;
  border: 2px solid var(--text); border-radius: 12px; padding: 10px 12px;
  font-family: 'Black Ops One', cursive; font-size: .95rem; cursor: pointer; text-decoration: none;
  transition: transform .15s, box-shadow .15s, opacity .15s; width: 100%; margin-bottom: 8px; text-align: center;
}
.btn:hover:not(:disabled) { transform: translateY(-2px); box-shadow: 0 6px 18px rgba(212,175,55,.5); }
.btn:disabled { opacity: .4; cursor: not-allowed; }
.btn.green { background: linear-gradient(135deg, #3a9a40, var(--felt)); color: #fff; border-color: var(--gold); }
.btn.red { background: linear-gradient(135deg, var(--red), #8b0000); color: #fff; border-color: var(--gold); }
.btn.blue { background: linear-gradient(135deg, #4a6b8a, #2c3e5e); color: #fff; border-color: var(--gold); }
.btn.ghost { background: var(--bg2); color: var(--gold); border-color: var(--gold); }
.btn.ghost:hover:not(:disabled) { background: var(--gold); color: #2c1e0f; }
.btn.big { font-size: 1.4rem; padding: 18px; border-radius: 18px; }
.btn.draw { font-size: 1.7rem; padding: 18px 8px; border-radius: 16px; background: linear-gradient(135deg, var(--red), #8b0000); color: var(--text); border: 3px solid var(--gold); }
.btn.small { width: auto; padding: 6px 12px; font-size: .8rem; margin: 0; }

/* ---------- panneaux & champs ---------- */
.panel {
  background: var(--panel); border: 3px solid var(--gold-d); border-radius: 20px; padding: 12px;
  box-shadow: 0 10px 30px rgba(0,0,0,.6); display: flex; flex-direction: column; min-height: 0;
}
.card {
  background: linear-gradient(145deg, #4a3720, #2c1e0f); border: 4px solid var(--gold); border-radius: 28px;
  padding: 24px; box-shadow: 0 0 40px rgba(212,175,55,.35);
}
.field { margin-bottom: 14px; }
.field > label, .label { display: block; color: var(--gold); font-family: 'Orbitron', sans-serif; font-size: .8rem; text-transform: uppercase; letter-spacing: 1px; margin-bottom: 6px; font-weight: 700; }
input[type=text], input[type=number], select {
  width: 100%; padding: 10px 12px; background: #2a1c0a; color: var(--text); border: 2px solid var(--gold);
  border-radius: 12px; font-size: 1.1rem; font-family: inherit;
}
input:focus, select:focus { outline: 3px solid rgba(212,175,55,.45); }
.row { display: flex; gap: 10px; align-items: center; }
.row > * { flex: 1; }
.badge { display: inline-block; background: var(--gold); color: #2a1c0c; border-radius: 20px; padding: 3px 12px; font-family: 'Black Ops One', cursive; font-size: .85rem; }
.badge.green { background: #3a9a40; color: #fff; }
.dot { display: inline-block; width: 10px; height: 10px; border-radius: 50%; background: #777; }
.dot.on { background: #4cd964; box-shadow: 0 0 8px #4cd964; }
.spacer { flex: 1; min-height: 8px; }

/* choix de mode */
.mode-choice { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; }
.mode-opt { border: 3px solid var(--gold-d); background: var(--bg2); border-radius: 18px; padding: 14px; text-align: center; cursor: pointer; transition: .2s; }
.mode-opt .ico { font-size: 2.2rem; }
.mode-opt b { display: block; font-family: 'Black Ops One', cursive; color: var(--gold); font-weight: 400; font-size: 1.2rem; }
.mode-opt small { color: var(--text2); }
.mode-opt.sel { border-color: var(--gold); background: linear-gradient(135deg, #2e7d32, #1e4d2b); box-shadow: 0 0 22px rgba(212,175,55,.6); }

/* ---------- boules ---------- */
.lottery-cage {
  width: min(120px, 16vh); height: min(120px, 16vh); border: 4px solid var(--gold); border-radius: 50%;
  display: flex; align-items: center; justify-content: center; background: rgba(44,30,15,.7);
  box-shadow: 0 0 40px var(--gold); animation: cageFloat 3s ease-in-out infinite;
}
.lottery-cage.spinning { animation: spinCage .35s linear infinite; }
@keyframes cageFloat { 0%,100% { transform: translateY(0); } 50% { transform: translateY(-5px); } }
@keyframes spinCage { to { transform: rotate(360deg); } }
.cage-ball {
  width: 80%; height: 80%; border-radius: 50%; display: flex; align-items: center; justify-content: center;
  background: radial-gradient(circle at 30% 30%, #f5e6d3, #d4b68a); color: #2c1e0f; border: 4px solid var(--gold);
  font-family: 'Black Ops One', cursive; font-size: min(2.6rem, 6vh); position: relative;
  box-shadow: 0 5px 15px rgba(0,0,0,.5), inset -5px -5px 10px rgba(0,0,0,.3), inset 5px 5px 10px rgba(255,255,255,.5);
}
.cage-ball.pop { animation: pop .6s cubic-bezier(.2,1.6,.4,1); }
@keyframes pop { 0% { transform: scale(.2) rotate(-180deg); opacity: 0; } 100% { transform: scale(1) rotate(0); opacity: 1; } }

.grid {
  display: grid; grid-template-columns: repeat(10, 1fr); grid-template-rows: repeat(9, 1fr); gap: 4px;
  background: var(--felt); padding: 8px; border-radius: 20px; border: 3px solid var(--gold-d);
  width: 100%; aspect-ratio: 10 / 9;
}
.cell { display: flex; align-items: center; justify-content: center; container-type: size; min-width: 0; min-height: 0; }
.ball {
  --s: min(92cqw, 92cqh);
  width: var(--s); height: var(--s); border-radius: 50%; display: flex; align-items: center; justify-content: center;
  background: radial-gradient(circle at 30% 30%, #fff, #ddd); color: #2c1e0f; border: 2px solid var(--gold-d);
  font-family: 'Black Ops One', cursive; font-size: calc(var(--s) * .42); position: relative;
  box-shadow: 0 3px 6px rgba(0,0,0,.5), inset -3px -3px 8px rgba(0,0,0,.2), inset 3px 3px 8px rgba(255,255,255,.7);
  transition: all .25s;
}
.ball.active {
  background: radial-gradient(circle at 30% 30%, #3a9a40, #1e4d2b); color: var(--text); border: 3px solid var(--gold);
  box-shadow: 0 0 14px var(--gold), inset -3px -3px 8px rgba(0,0,0,.3);
}
.ball.last { animation: lastPulse 1.2s ease-in-out infinite; background: radial-gradient(circle at 30% 30%, #ffe27a, var(--gold-d)); color: #2c1e0f; }
@keyframes lastPulse { 0%,100% { transform: scale(1); } 50% { transform: scale(1.18); } }
.board-wrap { display: flex; align-items: center; justify-content: center; min-height: 0; min-width: 0; }
.board-wrap .grid { height: 100%; width: auto; max-width: 100%; }

.h-ball {
  width: 46px; height: 46px; border-radius: 50%; display: flex; align-items: center; justify-content: center;
  background: radial-gradient(circle at 30% 30%, var(--gold), var(--gold-d)); color: #2c1e0f; border: 3px solid var(--text);
  font-family: 'Black Ops One', cursive; font-size: 1.2rem; box-shadow: 0 0 14px var(--gold);
}
.h-ball.empty { opacity: .3; box-shadow: none; }
.last-balls { display: flex; gap: 10px; justify-content: center; flex-wrap: wrap; }

/* ---------- avatars / joueurs ---------- */
.avatar-grid { display: grid; grid-template-columns: repeat(8, 1fr); gap: 6px; max-height: 32vh; overflow-y: auto; padding: 4px; border-radius: 12px; background: rgba(0,0,0,.2); }
.avatar-opt { font-size: 1.7rem; background: var(--bg2); border: 3px solid transparent; border-radius: 12px; padding: 4px 0; cursor: pointer; text-align: center; line-height: 1.3; }
.avatar-opt.sel { border-color: var(--gold); background: var(--felt); transform: scale(1.1); box-shadow: 0 0 14px var(--gold); }
.player-list { overflow-y: auto; min-height: 0; flex: 1; }
.player { display: flex; align-items: center; gap: 8px; padding: 5px 8px; border-radius: 10px; background: rgba(0,0,0,.25); margin-bottom: 4px; font-weight: 600; }
.player .av { font-size: 1.4rem; }
.player .nm { flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.player.off { opacity: .45; }
.player .x { background: none; border: none; color: #e57373; cursor: pointer; font-size: 1.1rem; }
.chip { display: inline-flex; align-items: center; gap: 6px; background: rgba(0,0,0,.35); border: 2px solid var(--gold-d); border-radius: 30px; padding: 3px 12px 3px 6px; font-weight: 700; }
.chip .av { font-size: 1.4rem; }
.chip.off { opacity: .4; }
.avatar-wall { display: flex; flex-wrap: wrap; gap: 8px; align-content: flex-start; overflow: hidden; }

/* ---------- QR ---------- */
.qr-box { background: #fff; padding: 10px; border-radius: 14px; display: inline-block; line-height: 0; }
.qr-box img, .qr-box canvas { max-width: 100%; height: auto; }
.qr-fallback { color: #000; font-size: .8rem; word-break: break-all; line-height: 1.2; max-width: 200px; }
.code-big { font-family: 'Black Ops One', cursive; letter-spacing: .25em; color: var(--gold); font-size: 2rem; }

/* ---------- parties / étapes ---------- */
.step { padding: 7px 10px; margin-bottom: 6px; border-radius: 10px; background: var(--felt); opacity: .6; border: 1px solid var(--gold-d); border-left: 5px solid var(--gold-d); font-weight: 700; font-size: .9rem; }
.step.done { opacity: .35; text-decoration: line-through; }
.step.active { opacity: 1; background: linear-gradient(135deg, #2e7d32, #1e4d2b); border: 2px solid var(--gold); box-shadow: 0 0 16px var(--gold); }
.win-banner { background: linear-gradient(135deg, #8b6b0e, var(--gold)); color: #2c1e0f; border: 3px solid var(--text); border-radius: 16px; padding: 10px 14px; text-align: center; font-weight: 700; font-size: 1.1rem; animation: pop .5s; }
.win-banner b { font-family: 'Black Ops One', cursive; font-weight: 400; font-size: 1.5rem; display: block; }

/* ---------- console animateur ---------- */
.console { display: grid; grid-template-columns: 230px 1fr 290px; gap: 10px; padding: 10px; height: 100vh; }
.console .center { display: flex; flex-direction: column; gap: 8px; min-height: 0; }
.console .center > .board-wrap { flex: 1; }
.console .cage-area { background: var(--felt); border: 3px solid var(--gold-d); border-radius: 20px; display: flex; align-items: center; justify-content: center; padding: 10px; box-shadow: inset 0 0 50px rgba(0,0,0,.8); }
.console .center > .board-wrap { background: transparent; }
.page { max-width: 760px; margin: 0 auto; padding: 18px; }

/* ---------- overlay (écran & joueur) ---------- */
.overlay { position: fixed; inset: 0; z-index: 50; background: rgba(20,12,4,.93); display: flex; flex-direction: column; align-items: center; justify-content: center; text-align: center; padding: 20px; gap: 16px; backdrop-filter: blur(6px); }
.overlay h1 { font-size: clamp(2.5rem, 9vw, 7rem); text-shadow: 0 0 30px var(--gold); animation: pop .6s; }
.overlay .winners { display: flex; flex-wrap: wrap; gap: 14px; justify-content: center; }
.overlay .winners .chip { font-size: clamp(1.4rem, 4vw, 3rem); padding: 6px 24px 6px 12px; }
.overlay .winners .chip .av { font-size: 1.3em; }

/* ---------- confettis ---------- */
.confetti { position: fixed; inset: 0; pointer-events: none; overflow: hidden; z-index: 60; }
.confetti i { position: absolute; top: -20px; width: 10px; height: 16px; opacity: .9; animation: fall linear forwards; }
@keyframes fall { to { transform: translateY(110vh) rotate(720deg); } }

/* ---------- toasts ---------- */
#toasts { position: fixed; left: 0; right: 0; bottom: 18px; display: flex; flex-direction: column; align-items: center; gap: 6px; z-index: 100; pointer-events: none; }
.toast { background: var(--bg2); color: var(--text); border: 2px solid var(--gold); padding: 8px 18px; border-radius: 22px; font-weight: 700; animation: pop .35s; box-shadow: 0 6px 20px rgba(0,0,0,.6); }

/* ---------- ÉCRAN PROJETÉ ---------- */
body.screen { height: 100vh; overflow: hidden; }
.s-wrap { display: grid; grid-template-rows: auto 1fr; height: 100vh; padding: 12px; gap: 10px; }
.s-top { display: flex; align-items: center; justify-content: space-between; gap: 16px; background: var(--panel); border: 3px solid var(--gold-d); border-radius: 20px; padding: 8px 24px; }
.s-top .title { font-family: 'Black Ops One', cursive; color: var(--gold); font-size: clamp(1.5rem, 3.4vw, 3rem); }
.s-top .phase { font-family: 'Black Ops One', cursive; font-size: clamp(1.5rem, 4vw, 3.6rem); color: var(--text); text-shadow: 0 0 20px var(--gold); }
.s-top .cnt { font-family: 'Black Ops One', cursive; font-size: clamp(1.3rem, 3vw, 2.6rem); color: var(--gold); }
.s-main { display: grid; grid-template-columns: 26% 1fr 22%; gap: 12px; min-height: 0; }
.s-left, .s-right { display: flex; flex-direction: column; gap: 12px; min-height: 0; align-items: center; justify-content: center; }
.s-left .lottery-cage { width: min(26vw, 36vh); height: min(26vw, 36vh); }
.s-left .cage-ball { font-size: min(9vw, 14vh); }
.s-right { justify-content: flex-start; }
.s-right .avatar-wall { width: 100%; flex: 1; }
.join-card { background: var(--panel); border: 3px solid var(--gold-d); border-radius: 20px; padding: 14px; text-align: center; width: 100%; }
.join-card .qr-box { margin: 6px 0; }
.join-card p { font-weight: 700; font-size: 1.1rem; }
.s-lobby-qr .qr-box { padding: 16px; border-radius: 22px; }
.fab { position: fixed; right: 14px; bottom: 14px; z-index: 80; width: 52px; height: 52px; border-radius: 50%; border: 3px solid var(--gold); background: var(--bg2); font-size: 1.5rem; cursor: pointer; opacity: .55; }
.fab:hover { opacity: 1; }
.results-list { text-align: left; font-size: 1.5rem; font-weight: 700; display: grid; gap: 8px; }

/* ---------- PAGE JOUEUR ---------- */
body.play { padding-bottom: 80px; }
.p-top { position: sticky; top: 0; z-index: 20; background: var(--panel); border-bottom: 3px solid var(--gold-d); padding: 8px 12px; display: flex; align-items: center; gap: 10px; }
.p-top .me { display: flex; align-items: center; gap: 8px; font-weight: 700; flex: 1; min-width: 0; }
.p-top .me .av { font-size: 1.7rem; }
.p-top .phase { font-family: 'Black Ops One', cursive; color: var(--gold); font-size: 1rem; text-align: right; }
.p-live { display: flex; align-items: center; gap: 12px; padding: 10px 12px; background: var(--felt); border-bottom: 3px solid var(--gold-d); }
.p-live .big { width: 78px; height: 78px; font-size: 2.3rem; flex: none; }
.p-live .big.pop { animation: pop .6s cubic-bezier(.2,1.6,.4,1); }
.p-live .hist { display: flex; gap: 6px; flex-wrap: wrap; flex: 1; justify-content: flex-end; }
.p-live .hist .h-ball { width: 36px; height: 36px; font-size: .95rem; border-width: 2px; box-shadow: none; }
.tabs { display: flex; gap: 8px; padding: 10px 12px 0; }
.tab { flex: 1; text-align: center; padding: 8px; border-radius: 12px 12px 0 0; background: var(--bg2); border: 2px solid var(--gold-d); border-bottom: none; font-family: 'Black Ops One', cursive; color: var(--text2); cursor: pointer; }
.tab.sel { background: var(--gold); color: #2c1e0f; }
.p-body { padding: 12px; max-width: 640px; margin: 0 auto; }
.carton { background: var(--felt); border: 3px solid var(--gold); border-radius: 18px; padding: 10px; margin-bottom: 14px; box-shadow: 0 0 22px rgba(0,0,0,.5); }
.carton-h { text-align: center; color: var(--gold); font-family: 'Black Ops One', cursive; border-bottom: 2px solid var(--gold); padding-bottom: 4px; margin-bottom: 8px; display: flex; justify-content: space-between; }
.c-row { display: grid; grid-template-columns: repeat(5, 1fr); gap: 8px; margin-bottom: 8px; padding: 4px; border-radius: 14px; border: 2px solid transparent; }
.c-row.full { border-color: var(--gold); background: rgba(212,175,55,.18); }
.c-num {
  aspect-ratio: 1; border-radius: 50%; display: flex; align-items: center; justify-content: center; cursor: pointer; user-select: none;
  background: radial-gradient(circle at 30% 30%, #fff, #ddd); color: #2c1e0f; border: 3px solid var(--gold-d);
  font-family: 'Black Ops One', cursive; font-size: clamp(1.1rem, 5.5vw, 1.7rem); transition: transform .12s;
  box-shadow: 0 3px 6px rgba(0,0,0,.4), inset -3px -3px 8px rgba(0,0,0,.2);
}
.c-num:active { transform: scale(.9); }
.c-num.hint { border-color: #ffd54a; box-shadow: 0 0 14px #ffd54a; animation: hintPulse 1.2s infinite; }
@keyframes hintPulse { 50% { box-shadow: 0 0 4px #ffd54a; } }
.c-num.marked { background: radial-gradient(circle at 30% 30%, #3a9a40, #1e4d2b); color: var(--text); border-color: var(--gold); animation: none; }
.p-opts { background: var(--panel); border: 2px solid var(--gold-d); border-radius: 16px; padding: 10px 14px; }
.p-opts label { display: flex; align-items: center; gap: 10px; padding: 5px 0; font-weight: 600; cursor: pointer; }
.p-opts input { width: 22px; height: 22px; accent-color: var(--gold); }
.waiting { background: rgba(0,0,0,.35); border: 2px dashed var(--gold); border-radius: 16px; padding: 18px; text-align: center; font-weight: 700; margin-bottom: 14px; }
.p-win-bar { background: linear-gradient(135deg, #8b6b0e, var(--gold)); color: #2c1e0f; padding: 8px 12px; text-align: center; font-weight: 700; }
#p-board-view .grid { padding: 4px; gap: 2px; border-width: 2px; }

/* ---------- responsive ---------- */
@media (max-width: 980px) {
  .console { display: block; height: auto; }
  .console > * { margin-bottom: 10px; }
  .console .center { display: block; }
  .console .center > * { margin-bottom: 8px; }
  .board-wrap .grid { height: auto; width: 100%; }
  .s-main { grid-template-columns: 1fr; overflow-y: auto; }
  body.screen { overflow: auto; height: auto; }
  .s-wrap { height: auto; }
}
@media (max-width: 520px) {
  .mode-choice { grid-template-columns: 1fr; }
  .avatar-grid { grid-template-columns: repeat(6, 1fr); }
}

/* ---------- choix des cartons (joueur) ---------- */
.stepper { display: flex; align-items: center; justify-content: center; gap: 14px; margin: 8px 0 12px; }
.stepper button { width: 58px; height: 58px; border-radius: 50%; border: 3px solid var(--gold); background: var(--bg2); color: var(--gold); font-size: 2rem; font-family: 'Black Ops One', cursive; cursor: pointer; line-height: 1; }
.stepper button:active { transform: scale(.9); }
.stepper .val { font-family: 'Black Ops One', cursive; font-size: 3.2rem; color: var(--gold); min-width: 92px; text-align: center; }
.quick { display: flex; flex-wrap: wrap; gap: 8px; justify-content: center; }
.quick .btn { margin: 0; }
.cust { display: flex; align-items: center; gap: 10px; background: rgba(0,0,0,.3); border-radius: 12px; padding: 8px 10px; margin-bottom: 8px; }
.cust .mini { flex: 1; font-weight: 700; font-size: .85rem; line-height: 1.35; }
.total { text-align: center; font-family: 'Black Ops One', cursive; font-size: 1.4rem; color: var(--gold); margin: 12px 0; }
.picker { display: grid; grid-template-columns: repeat(10, 1fr); gap: 4px; width: min(430px, 95vw); margin: 8px 0; }
.pk { aspect-ratio: 1; border-radius: 8px; border: 2px solid var(--gold-d); background: #fff; color: #2c1e0f; font-family: 'Black Ops One', cursive; font-size: .85rem; cursor: pointer; padding: 0; }
.pk.used { background: var(--felt); color: var(--text); border-color: var(--gold); }
#editorView { justify-content: flex-start; overflow-y: auto; gap: 8px; }
#editorView .carton { width: min(430px, 95vw); margin: 0; }

/* ---------- suivi des cartons par l'animateur ---------- */
.c-num.ro { cursor: default; }
.c-num.ro:active { transform: none; }
.cartons-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(240px, 1fr)); gap: 12px; width: min(1100px, 96vw); }
.cartons-grid .carton { margin: 0; }
.cartons-grid .c-num { font-size: 1rem; border-width: 2px; }
.player .go { font-size: .8rem; color: var(--gold); font-weight: 700; white-space: nowrap; }
.player.click { cursor: pointer; }
.player.click:hover { background: rgba(212,175,55,.2); }

/* ---------- affichage compact (beaucoup de cartons) ---------- */
#cartons.compact { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; }
#cartons.compact .carton { margin: 0; padding: 6px; border-radius: 12px; }
#cartons.compact .carton-h { font-size: .8rem; margin-bottom: 4px; }
#cartons.compact .c-row { gap: 3px; margin-bottom: 3px; padding: 2px; border-radius: 8px; }
#cartons.compact .c-num { font-size: .85rem; border-width: 2px; }

/* ---------- mauvais cochage ---------- */
.c-num.wrong { animation: shake .4s; border-color: #e53935 !important; box-shadow: 0 0 14px #e53935; }
@keyframes shake { 0%,100% { transform: translateX(0); } 20%,60% { transform: translateX(-6px); } 40%,80% { transform: translateX(6px); } }

/* ---------- thème / logo ---------- */
.brand { display: flex; align-items: center; gap: 12px; min-width: 0; }
.brand-logo { height: clamp(36px, 6vh, 64px); width: auto; max-width: 22vw; object-fit: contain; border-radius: 8px; }
.brand-logo.hidden { display: none; }

/* ---------- écran : lots, suspense, annonces, mur des gagnants ---------- */
.s-top .phase-box { text-align: center; }
.s-top .prize { font-family: 'Orbitron', sans-serif; font-weight: 700; color: var(--gold); font-size: clamp(.9rem, 1.9vw, 1.7rem); }
.hype { font-family: 'Black Ops One', cursive; text-align: center; padding: 10px 14px; border-radius: 16px; border: 3px solid var(--gold-d); background: rgba(0,0,0,.35); font-size: clamp(1rem, 1.9vw, 1.7rem); }
.hype.hot { border-color: #ff7043; color: #ffcc80; background: rgba(120,30,0,.5); animation: hypePulse .9s ease-in-out infinite; }
@keyframes hypePulse { 50% { transform: scale(1.06); box-shadow: 0 0 28px #ff7043; } }
.ribbon { position: fixed; left: 0; right: 0; bottom: 0; z-index: 70; background: linear-gradient(135deg, #8b6b0e, var(--gold)); color: #2c1e0f; text-align: center; font-family: 'Black Ops One', cursive; font-size: clamp(1.2rem, 3.2vw, 2.4rem); padding: 10px 16px; border-top: 4px solid var(--text); }
body.has-ribbon .s-wrap { padding-bottom: 76px; }
.big-timer { font-family: 'Orbitron', sans-serif; font-weight: 900; font-size: clamp(3rem, 14vw, 9rem); color: var(--text); }
.wall { display: flex; flex-wrap: wrap; justify-content: center; gap: 22px; max-width: 94vw; }
.wcard { background: linear-gradient(145deg, var(--panel), var(--bg)); border: 4px solid var(--gold); border-radius: 28px; padding: 14px 26px; min-width: 190px; animation: pop .7s cubic-bezier(.2,1.6,.4,1) both; box-shadow: 0 0 40px rgba(212,175,55,.5); }
.wav { font-size: clamp(4rem, 14vh, 9rem); line-height: 1.1; animation: bounceAv 1.1s ease-in-out infinite; }
@keyframes bounceAv { 0%,100% { transform: translateY(0) rotate(-4deg); } 50% { transform: translateY(-14px) rotate(4deg); } }
.wname { font-family: 'Black Ops One', cursive; color: var(--gold); font-size: clamp(1.5rem, 4vh, 3rem); }
.wsub { color: var(--text2); font-weight: 700; }
.wprize { color: var(--text); font-family: 'Orbitron', sans-serif; font-weight: 700; margin-top: 4px; }
.wall.many .wav { font-size: clamp(2.6rem, 9vh, 5.5rem); } .wall.many .wcard { padding: 10px 18px; min-width: 150px; } .wall.many .wname { font-size: clamp(1.1rem, 2.6vh, 2rem); }
.wall.lots .wav { font-size: clamp(2rem, 6vh, 3.5rem); } .wall.lots .wcard { min-width: 120px; padding: 8px 12px; } .wall.lots .wprize { display: none; }

/* ---------- code de reprise, messages, installation (joueur) ---------- */
.pinbox { background: var(--panel); border: 2px dashed var(--gold); border-radius: 14px; padding: 10px 14px; text-align: center; font-weight: 700; }
.pinbox b { font-family: 'Orbitron', sans-serif; font-size: 1.6rem; letter-spacing: .25em; color: var(--gold); margin-left: 6px; }
.pinbox small { display: block; color: var(--text2); font-weight: 600; margin-top: 2px; }
.p-msg { background: #8b0000; color: #fff; text-align: center; font-weight: 700; padding: 8px 12px; border-bottom: 3px solid var(--gold); }
details.recover summary { cursor: pointer; font-family: 'Black Ops One', cursive; color: var(--gold); }

/* ---------- animateur : fenêtres, compte, récap ---------- */
.console > .panel { overflow-y: auto; }
.overlay.modal { justify-content: flex-start; overflow-y: auto; z-index: 90; }
.mbox { width: min(760px, 96vw); background: var(--panel); border: 3px solid var(--gold); border-radius: 20px; padding: 16px; text-align: left; margin: auto 0; }
.mbox h2 { font-size: 1.5rem; } .mbox h3 { font-size: 1.1rem; margin: 14px 0 6px; }
.mhead { justify-content: space-between; margin-bottom: 8px; } .mhead > h2 { flex: 1; } .mhead > .btn { flex: none; }
.acctbar { display: flex; justify-content: flex-end; align-items: center; gap: 8px; margin-bottom: 10px; font-weight: 700; flex-wrap: wrap; }
.acctbar .btn { width: auto; margin: 0; }
.tools-sec { border-top: 1px solid var(--gold-d); padding-top: 4px; }
.chips-row { display: flex; flex-wrap: wrap; gap: 6px; margin: 6px 0; }
.chips-row .btn { width: auto; margin: 0; }
.verdict { border-radius: 14px; padding: 12px; text-align: center; font-family: 'Black Ops One', cursive; font-size: 1.5rem; margin: 10px 0; }
.verdict.ok { background: #2e7d32; color: #fff; } .verdict.ko { background: #8b0000; color: #fff; }
.mini-carton { display: inline-block; background: var(--felt); border: 2px solid var(--gold-d); border-radius: 10px; padding: 4px; margin: 4px; vertical-align: top; }
.mini-carton .mr { display: flex; gap: 3px; margin: 2px 0; }
.mini-carton .mn { width: 30px; height: 30px; display: flex; align-items: center; justify-content: center; border-radius: 50%; background: #fff; color: #2c1e0f; font-weight: 700; font-size: .85rem; }
.mini-carton .mn.on { background: #3a9a40; color: #fff; }
.recap .res { border-top: 2px solid var(--gold-d); padding: 8px 0; }
.recap .drawn-list { font-size: .85rem; color: var(--text2); line-height: 1.5; }
.hist-item { display: flex; gap: 10px; align-items: center; padding: 8px 10px; border-radius: 10px; background: rgba(0,0,0,.25); margin-bottom: 6px; cursor: pointer; }
.hist-item:hover { background: rgba(212,175,55,.2); }
.status-bar { border-radius: 14px; padding: 8px 12px; margin-bottom: 6px; font-weight: 700; display: flex; align-items: center; gap: 10px; justify-content: center; }
.status-bar.pause { background: #8b0000; color: #fff; } .status-bar.banner { background: var(--felt); border: 2px solid var(--gold); }
.status-bar .btn { width: auto; margin: 0; }
.logo-prev { max-height: 70px; max-width: 160px; border-radius: 8px; background: rgba(255,255,255,.1); }
@media print {
  body * { visibility: hidden !important; }
  .print-area, .print-area * { visibility: visible !important; }
  .print-area { position: absolute; left: 0; top: 0; width: 100%; background: #fff !important; color: #000 !important; padding: 12px; }
  .print-area * { color: #000 !important; text-shadow: none !important; }
  .print-area .mini-carton { background: #fff !important; border-color: #000 !important; }
  .print-area .mn { background: #fff !important; border: 1px solid #000; }
  .print-area .mn.on { background: #ccc !important; font-weight: 900; }
  .print-area .res { border-color: #888 !important; }
  .no-print { display: none !important; }
}

/* ---------- réactions, tombola, boule chance, connexion ---------- */
.reacts { position: fixed; inset: 0; pointer-events: none; overflow: hidden; z-index: 65; }
.float-emoji { position: absolute; bottom: -60px; font-size: clamp(2rem, 6vh, 4rem); animation: floatUp 4s ease-in forwards; }
@keyframes floatUp { 0% { transform: translateY(0) scale(.6); opacity: 0; } 10% { opacity: 1; } 100% { transform: translateY(-105vh) scale(1.2) rotate(15deg); opacity: .9; } }
.special { position: fixed; inset: 0; z-index: 80; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 16px; background: radial-gradient(circle, rgba(0,0,0,.78), rgba(0,0,0,.94)); text-align: center; padding: 20px; }
.special.hidden { display: none; }
.special h1 { font-size: clamp(2.2rem, 7vw, 5rem); color: var(--gold); }
.special .big-name { font-family: 'Black Ops One', cursive; font-size: clamp(2.4rem, 8vw, 6rem); color: var(--text); min-height: 1.2em; }
.special .big-av { font-size: clamp(5rem, 22vh, 12rem); animation: bounceAv 1.1s ease-in-out infinite; }
.special .lucky-ball { width: clamp(150px, 30vh, 280px); aspect-ratio: 1; border-radius: 50%; background: radial-gradient(circle at 35% 30%, #fff8e1, var(--gold)); color: #2c1e0f; display: flex; align-items: center; justify-content: center; font-family: 'Orbitron', sans-serif; font-weight: 900; font-size: clamp(4rem, 14vh, 8rem); box-shadow: 0 0 60px var(--gold); animation: pop .7s cubic-bezier(.2,1.6,.4,1) both; }
.conn-badge { position: fixed; top: 8px; left: 50%; transform: translateX(-50%); z-index: 95; background: #8b0000; color: #fff; padding: 6px 16px; border-radius: 99px; font-weight: 700; }
.conn-badge.hidden { display: none; }
.facts { margin-top: 10px; display: grid; gap: 6px; font-size: clamp(1rem, 2.2vw, 1.6rem); }
.react-row { display: flex; justify-content: center; gap: 8px; padding: 6px 8px; }
.react-row.hidden { display: none; }
.react-btn { font-size: 1.6rem; width: 52px; height: 52px; border-radius: 50%; border: 2px solid var(--gold-d); background: var(--panel); cursor: pointer; }
.react-btn:active { transform: scale(1.25); }
details.tools-sec > summary { cursor: pointer; font-family: 'Black Ops One', cursive; color: var(--gold); font-size: 1.1rem; padding: 10px 0; }
.vk-grid { display: grid; grid-template-columns: repeat(10, 1fr); gap: 4px; margin: 8px 0; }
.vk { padding: 8px 0; border-radius: 8px; border: 2px solid var(--gold-d); background: var(--panel); color: var(--text); font-weight: 700; cursor: pointer; }
.vk.on { background: var(--gold); color: #2c1e0f; }
.sale-row { display: flex; gap: 8px; align-items: center; padding: 6px 8px; background: rgba(0,0,0,.25); border-radius: 8px; margin-bottom: 4px; }
.sale-row .btn { width: auto; margin: 0 0 0 auto; }
.checklist { padding-left: 20px; line-height: 1.6; }
.save-ok { color: #81c784; font-weight: 700; } .save-ko { color: #ff8a80; font-weight: 700; }

/* ---------- langues, malvoyants, tables, badges, tableau de bord ---------- */
.lang-sel { position: fixed; top: 6px; right: 6px; z-index: 90; width: auto; max-width: 140px; padding: 4px 6px; font-size: .8rem; border-radius: 10px; opacity: .8; background: var(--bg2); color: var(--text); border: 2px solid var(--gold-d); }
.p-top .badges { font-size: 1.05rem; letter-spacing: 1px; white-space: nowrap; }
.my-prizes { text-align: center; margin: 0 0 10px; padding: 8px 10px; border: 2px dashed var(--gold-d); border-radius: 12px; background: rgba(0,0,0,.25); color: var(--gold); font-weight: 700; }
.team-row { display: flex; align-items: center; gap: 10px; padding: 7px 10px; border-radius: 10px; background: rgba(0,0,0,.22); margin-bottom: 5px; }
.team-row.me { outline: 2px solid var(--gold); }
.team-row .rk { font-family: 'Black Ops One', cursive; color: var(--gold); width: 1.4em; text-align: center; }
.team-row b { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.team-row .pts { font-family: 'Orbitron', sans-serif; color: var(--gold); font-weight: 700; }
.team-board { margin-top: 10px; padding: 8px; border: 2px solid var(--gold-d); border-radius: 14px; background: rgba(0,0,0,.28); }
.team-board .team-row { font-size: clamp(.85rem, 1.3vw, 1.15rem); }
.auto-timer { text-align: center; font-family: 'Orbitron', sans-serif; color: var(--text2); font-size: clamp(.9rem, 1.4vw, 1.2rem); margin: 6px 0; }
.dash-tiles { display: grid; grid-template-columns: repeat(auto-fit, minmax(110px, 1fr)); gap: 8px; }
.dash-tile { display: flex; flex-direction: column; align-items: center; gap: 2px; padding: 10px 6px; border: 2px solid var(--gold-d); border-radius: 12px; background: rgba(0,0,0,.25); }
.dash-tile b { font-size: 1.7rem; color: var(--gold); }
.dash-bars { display: flex; align-items: flex-end; gap: 6px; min-height: 140px; padding: 6px; border-bottom: 2px solid var(--gold-d); overflow-x: auto; }
.dash-col { display: flex; flex-direction: column; align-items: center; gap: 3px; min-width: 34px; }
.dash-col .bar { width: 24px; background: linear-gradient(var(--gold), var(--gold-d)); border-radius: 6px 6px 0 0; }
.dash-col .v { font-weight: 700; font-size: .85rem; }
.dash-col .d { font-size: .7rem; color: var(--text2); }

/* mode malvoyants : gros caractères, contraste fort */
body.a11y { --bg: #000; --bg2: #111; --panel: #0b0b0b; --text: #fff; --text2: #ffe9a8; --gold: #ffd600; --gold-d: #ffd600; font-size: 1.25rem; background-image: none; }
body.a11y .c-num { font-size: 1.5rem; border-width: 3px; }
body.a11y .c-num.marked { background: #ffd600; color: #000; }
body.a11y .c-num.hint { outline: 4px solid #00e5ff; }
body.a11y .btn { font-size: 1.2rem; padding: 16px; }
body.a11y .p-live .cage-ball { width: 110px; height: 110px; font-size: 3.4rem; }
body.a11y .p-live .hist .h-ball { width: 52px; height: 52px; font-size: 1.4rem; }
body.a11y .toast { font-size: 1.3rem; }
body.a11y.screen .s-left .cage-ball { font-size: min(18vw, 30vh); }
body.a11y.screen .last-balls .h-ball { width: 11vh; height: 11vh; font-size: 5vh; }
body.a11y.screen .hype { font-size: clamp(1.6rem, 3.4vw, 3rem); }
body.a11y.screen .cnt, body.a11y.screen .phase { font-size: 130%; }
body.a11y.screen .auto-timer { font-size: clamp(1.4rem, 2.6vw, 2.4rem); }
body.in-game .lang-sel { display: none; }
.lang-in { width: auto; padding: 6px 8px; border-radius: 10px; background: var(--bg2); color: var(--text); border: 2px solid var(--gold-d); }
.team-board { margin-bottom: 76px; }
`,
  },
  '/js/common.js': {
    type: 'text/javascript; charset=utf-8',
    body: `/* Utilitaires partagés par toutes les pages */
window.Loto = (function () {
  const $ = (s, r = document) => r.querySelector(s);

  // Création de nœuds DOM (jamais d'innerHTML avec des données joueurs)
  function h(tag, attrs, ...kids) {
    const el = document.createElement(tag);
    if (attrs) for (const [k, v] of Object.entries(attrs)) {
      if (k === 'class') el.className = v;
      else if (k === 'text') el.textContent = v;
      else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
      else if (v !== false && v != null) el.setAttribute(k, v === true ? '' : v);
    }
    for (const kid of kids.flat()) {
      if (kid == null || kid === false) continue;
      el.append(kid.nodeType ? kid : document.createTextNode(kid));
    }
    return el;
  }

  // Identité anonyme de l'animateur sur cet appareil (sert à retrouver l'historique sans compte)
  function hostId() {
    try {
      let v = localStorage.getItem('loto:hostId');
      if (!v) { v = Array.from(crypto.getRandomValues(new Uint8Array(12)), (b) => b.toString(16).padStart(2, '0')).join(''); localStorage.setItem('loto:hostId', v); }
      return v;
    } catch (_) { return 'anon-' + Math.random().toString(16).slice(2, 12); }
  }
  const acctToken = () => { try { return localStorage.getItem('loto:acct') || ''; } catch (_) { return ''; } };
  const setAcctToken = (t) => { try { if (t) localStorage.setItem('loto:acct', t); else localStorage.removeItem('loto:acct'); } catch (_) { /* rien */ } };

  async function api(path, opt = {}) {
    const headers = {};
    if (opt.body) headers['Content-Type'] = 'application/json';
    if (opt.hostToken) headers['x-host-token'] = opt.hostToken;
    headers['x-host-id'] = hostId();
    const at = acctToken(); if (at) headers['x-account-token'] = at;
    const r = await fetch(path, { method: opt.method || 'GET', headers, body: opt.body ? JSON.stringify(opt.body) : undefined });
    let data = null;
    try { data = await r.json(); } catch (_) { /* vide */ }
    if (!r.ok) { const e = new Error((data && data.error) || 'http_' + r.status); e.status = r.status; e.data = data; throw e; }
    return data;
  }

  function getCode() {
    const q = new URLSearchParams(location.search).get('code');
    if (q) return q.toUpperCase();
    const m = location.pathname.match(/^\\/[a-z]\\/([A-Za-z0-9]+)/);
    return m ? m[1].toUpperCase() : null;
  }
  const playUrl = (code) => location.origin + '/j/' + code;
  const screenUrl = (code) => location.origin + '/s/' + code;

  function connectSSE(url, onState, onConn, extra) {
    const es = new EventSource(url);
    es.addEventListener('state', (e) => { try { onState(JSON.parse(e.data)); } catch (err) { console.error(err); } });
    for (const [k, f] of Object.entries(extra || {})) es.addEventListener(k, (e) => { try { f(JSON.parse(e.data)); } catch (err) { console.error(err); } });
    es.onopen = () => onConn && onConn(true);
    es.onerror = () => onConn && onConn(false);
    return es;
  }

  function renderQR(el, text, size) {
    el.innerHTML = '';
    const box = h('div', { class: 'qr-box' });
    el.append(box);
    if (window.QRCode) {
      new QRCode(box, { text, width: size, height: size, correctLevel: QRCode.CorrectLevel.M, colorDark: '#000000', colorLight: '#ffffff' });
    } else {
      // Secours si la bibliothèque n'a pas pu se charger : image QR générée par un service public, puis simple texte
      const img = h('img', { alt: 'QR code', width: size, height: size, src: 'https://api.qrserver.com/v1/create-qr-code/?size=' + size * 2 + 'x' + size * 2 + '&margin=0&data=' + encodeURIComponent(text) });
      img.addEventListener('error', () => { img.replaceWith(h('div', { class: 'qr-fallback', text })); });
      box.append(img);
    }
  }

  // Grille 1-90
  function makeBoard(container) {
    container.innerHTML = '';
    const balls = [];
    for (let i = 1; i <= 90; i++) {
      const b = h('div', { class: 'ball', text: String(i) });
      container.append(h('div', { class: 'cell' }, b));
      balls[i] = b;
    }
    return {
      update(drawn) {
        const set = new Set(drawn), last = drawn[drawn.length - 1];
        for (let i = 1; i <= 90; i++) {
          balls[i].classList.toggle('active', set.has(i));
          balls[i].classList.toggle('last', i === last);
        }
      },
    };
  }

  // Carton papier numéroté : identique à celui du serveur et de cartons.html
  function cartonFromSeed(serie, n) {
    let s = 0x811c9dc5; const str = String(serie) + ':' + n;
    for (let i = 0; i < str.length; i++) { s ^= str.charCodeAt(i); s = Math.imul(s, 16777619) >>> 0; }
    const rnd = () => { s = (s + 0x6D2B79F5) >>> 0; let t = s; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
    const a = Array.from({ length: 90 }, (_, i) => i + 1);
    for (let i = 89; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
    const x = a.slice(0, 15);
    return [0, 5, 10].map((k) => x.slice(k, k + 5).sort((p, q) => p - q));
  }

  // Voix (Web Speech API) — nécessite un clic de l'utilisateur pour être activée
  const DIG = ['zéro', 'un', 'deux', 'trois', 'quatre', 'cinq', 'six', 'sept', 'huit', 'neuf'];
  const NICK = { 1: 'le petit', 11: 'les jambes', 22: 'deux petits canards', 33: "l'âge du Christ", 90: 'le papy' };
  const pick = (a) => a[Math.floor(Math.random() * a.length)];
  const Voice = {
    enabled: localStorage.getItem('loto:voice') === '1',
    repeat: localStorage.getItem('loto:voiceRepeat') !== '0',
    style: 'vivant', // 'vivant' (comme un vrai loto) ou 'sobre' (juste le numéro), imposé par l'animateur
    supported: 'speechSynthesis' in window,
    toggle() {
      this.enabled = !this.enabled;
      localStorage.setItem('loto:voice', this.enabled ? '1' : '0');
      if (this.enabled) this.speak('Voix activée');
      return this.enabled;
    },
    voices() { return speechSynthesis.getVoices().filter((x) => x.lang && x.lang.toLowerCase().startsWith(I18n.lang)); },
    speak(text, o = {}) {
      if (!this.supported || !this.enabled) return;
      const u = new SpeechSynthesisUtterance(I18n.tr(String(text)));
      u.lang = I18n.locale(); u.rate = o.rate || 0.95; u.pitch = o.pitch || 1;
      const v = this.voices();
      const chosen = o.alt && v.length > 1 ? v[1] : v[0];
      if (chosen) u.voice = chosen;
      if (!o.queue) speechSynthesis.cancel();
      speechSynthesis.speak(u);
    },
    number(n) {
      if (this.style === 'sobre' || I18n.lang !== 'fr') {
        this.speak(n);
        if (this.repeat) this.speak(n, { queue: true });
        return;
      }
      let t = NICK[n] ? \`\${NICK[n]}… le \${n}\` : \`\${pick(['Le', 'Et le', 'Numéro'])} \${n}\`;
      if (n >= 10) t += \`… \${DIG[Math.floor(n / 10)]}, \${DIG[n % 10]}\`;
      this.speak(t, { rate: 0.92 });
    },
    say(text) { this.speak(text); }, // compatibilité
    winner(text) { this.speak(text, { pitch: 1.3, rate: 1.0, alt: true }); },
    hype(text) { this.speak(text, { pitch: 0.8, rate: 0.95, queue: true }); },
  };
  if (Voice.supported) speechSynthesis.getVoices();

  // Sons synthétisés (aucun fichier audio) — l'animateur les active ou coupe depuis la console
  const Sound = {
    ctx: null, enabled: true,
    unlock() {
      try {
        if (!this.ctx) this.ctx = new (window.AudioContext || window.webkitAudioContext)();
        if (this.ctx.state === 'suspended') this.ctx.resume();
      } catch (_) { /* pas d'audio */ }
    },
    tone(f, at, d, type = 'sine', v = 0.22) {
      const c = this.ctx, o = c.createOscillator(), g = c.createGain();
      o.type = type; o.frequency.value = f;
      g.gain.setValueAtTime(0.0001, at);
      g.gain.exponentialRampToValueAtTime(v, at + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, at + d);
      o.connect(g).connect(c.destination);
      o.start(at); o.stop(at + d + 0.05);
    },
    play(name) {
      if (!this.enabled || !this.ctx || this.ctx.state !== 'running') return;
      const t = this.ctx.currentTime;
      const seq = {
        draw: [[392, 0, .12], [494, .1, .12], [587, .2, .12], [784, .3, .2]],
        ball: [[880, 0, .25], [1320, .08, .35]],
        hype: [[110, 0, .18, 'triangle', .4], [110, .25, .18, 'triangle', .4]],
        pause: [[523, 0, .3], [392, .3, .5]],
        win: [[523, 0, .18, 'square', .15], [659, .16, .18, 'square', .15], [784, .32, .18, 'square', .15], [1047, .48, .6, 'square', .18], [784, .48, .6, 'sawtooth', .08], [523, .48, .6, 'sawtooth', .08]],
      }[name];
      if (seq) seq.forEach(([f, d, l, ty, v]) => this.tone(f, t + d, l, ty || 'sine', v || 0.22));
    },
  };
  // Musique d'attente (pauses, avant le départ) : petite mélodie synthétisée, ou un fichier / flux audio donné par l'animateur
  const Music = {
    timer: null, el: null, key: '',
    start(kind, url) {
      const key = kind + '|' + url;
      if (this.key === key) return;
      this.stop(); this.key = key;
      if (kind === 'url' && url) { this.el = new Audio(url); this.el.loop = true; this.el.volume = 0.5; this.el.play().catch(() => { this.key = ''; }); }
      else if (kind === 'synth') {
        const mel = [0, 4, 7, 12, 7, 4, 2, 5, 9, 14, 9, 5, 3, 7, 10, 15, 10, 7, 0, 4, 7, 12, 7, 4];
        let i = 0;
        this.timer = setInterval(() => {
          if (!Sound.ctx || Sound.ctx.state !== 'running') return;
          const f = 261.63 * Math.pow(2, mel[i % mel.length] / 12), t = Sound.ctx.currentTime;
          Sound.tone(f, t, 0.5, 'triangle', 0.06);
          if (i % 6 === 0) Sound.tone(f / 2, t, 1.6, 'sine', 0.05);
          i++;
        }, 380);
      }
    },
    stop() { clearInterval(this.timer); this.timer = null; if (this.el) { this.el.pause(); this.el = null; } this.key = ''; },
  };
  document.addEventListener('pointerdown', () => Sound.unlock(), { once: false, passive: true });

  // Thème personnalisé : 2 couleurs + nom + logo de l'association
  function mix(a, b, t) {
    const p = (x) => [1, 3, 5].map((i) => parseInt(x.slice(i, i + 2), 16));
    const A = p(a), B = p(b);
    return '#' + A.map((v, i) => Math.round(v + (B[i] - v) * t).toString(16).padStart(2, '0')).join('');
  }
  let themeKey = '';
  function applyTheme(t, code, logoUrl) {
    t = t || {};
    const key = JSON.stringify([t, code, logoUrl && logoUrl.length]);
    if (key === themeKey) return;
    themeKey = key;
    const st = document.documentElement.style;
    const set = (k, v) => (v ? st.setProperty(k, v) : st.removeProperty(k));
    set('--gold', t.c1 || ''); set('--gold-d', t.c1 ? mix(t.c1, '#000000', 0.32) : '');
    set('--bg', t.c2 || ''); set('--bg2', t.c2 ? mix(t.c2, '#ffffff', 0.08) : ''); set('--panel', t.c2 ? mix(t.c2, '#ffffff', 0.14) : '');
    if (t.c2) {
      const lum = [1, 3, 5].map((i) => parseInt(t.c2.slice(i, i + 2), 16)).reduce((a, v, i) => a + v * [0.3, 0.59, 0.11][i], 0);
      const light = lum > 150;
      set('--text', light ? '#1a1208' : ''); set('--text2', light ? '#4a3720' : '');
    } else { set('--text', ''); set('--text2', ''); }
    document.querySelectorAll('[data-brand]').forEach((el) => { el.textContent = t.name || el.dataset.def || ''; });
    const src = logoUrl || (t.logo && code ? \`/api/games/\${code}/logo?v=\${t.logo}\` : '');
    document.querySelectorAll('img[data-logo]').forEach((im) => {
      if (src) { im.src = src; im.classList.remove('hidden'); } else { im.classList.add('hidden'); im.removeAttribute('src'); }
    });
    const m = document.querySelector('meta[name=theme-color]');
    if (m) m.setAttribute('content', t.c2 || '#2c1e0f');
  }

  // Installation sur l'écran d'accueil
  let deferredInstall = null;
  window.addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); deferredInstall = e; document.dispatchEvent(new Event('loto:installable')); });
  const standalone = () => matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
  function installButton() {
    if (standalone()) return null;
    return h('button', {
      class: 'btn ghost', text: '📲 Installer comme une appli',
      onclick: async () => {
        if (deferredInstall) { deferredInstall.prompt(); await deferredInstall.userChoice; deferredInstall = null; return; }
        toast(/iphone|ipad|ipod/i.test(navigator.userAgent)
          ? 'Touche Partager, puis « Sur l\\'écran d\\'accueil »'
          : 'Menu du navigateur (⋮), puis « Installer l\\'application »');
      },
    });
  }
  if ('serviceWorker' in navigator) window.addEventListener('load', () => navigator.serviceWorker.register('/sw.js').catch(() => {}));

  function toast(msg) {
    let box = $('#toasts');
    if (!box) { box = h('div', { id: 'toasts' }); document.body.append(box); }
    const t = h('div', { class: 'toast', text: msg });
    box.append(t);
    setTimeout(() => t.remove(), 3500);
  }

  function confetti(n = 90) {
    const box = h('div', { class: 'confetti' });
    const colors = ['#d4af37', '#ffe27a', '#c41e3a', '#3a9a40', '#4a9ff5', '#fff'];
    for (let i = 0; i < n; i++) {
      const p = h('i');
      p.style.left = Math.random() * 100 + '%';
      p.style.background = colors[i % colors.length];
      p.style.animationDuration = 2.5 + Math.random() * 3 + 's';
      p.style.animationDelay = Math.random() * 1.5 + 's';
      box.append(p);
    }
    document.body.append(box);
    setTimeout(() => box.remove(), 8000);
  }

  const chip = (p) => h('span', { class: 'chip' + (p.online === false ? ' off' : '') }, h('span', { class: 'av', text: p.avatar }), p.pseudo);
  const winnersChips = (winners) => {
    const seen = new Set();
    return winners.filter((w) => !seen.has(w.pid) && seen.add(w.pid)).map(chip);
  };


  /* ---------- Langues (écrans joueur : français / English / Español) ---------- */
  const BADGES = { first: ['🥇', 'Premier gagnant'], win: ['🏆', 'Gagnant'], loyal: ['⭐', 'Fidèle'], near: ['😅', 'Presque !'] };
  const badgeStr = (a) => (a || []).map((k) => (BADGES[k] ? BADGES[k][0] : '')).join('');
  const I18n = (() => {
    const supported = ['fr', 'en', 'es'];
    let lang = 'fr';
    try { const q = new URLSearchParams(location.search).get('lang'); if (supported.includes(q)) localStorage.setItem('loto:lang', q); lang = localStorage.getItem('loto:lang') || 'fr'; } catch (_) {}
    if (!supported.includes(lang)) lang = 'fr';
    const idx = () => (lang === 'es' ? 1 : 0);
    const D = {
      'Oups': ['Oops', 'Vaya'], 'Accueil': ['Home', 'Inicio'],
      'Ton pseudo': ['Your nickname', 'Tu apodo'], 'Ex : Marie': ['E.g. Mary', 'Ej.: María'], 'Ton avatar': ['Your avatar', 'Tu avatar'],
      '🎟️ REJOINDRE LA PARTIE': ['🎟️ JOIN THE GAME', '🎟️ UNIRSE A LA PARTIDA'], 'Partie': ['Game', 'Partida'],
      'Ta table / équipe': ['Your table / team', 'Tu mesa / equipo'], 'Choisis ta table…': ['Choose your table…', 'Elige tu mesa…'],
      '🔑 J\\'ai déjà rejoint cette partie': ['🔑 I already joined this game', '🔑 Ya me uní a esta partida'],
      'Tu changes de téléphone ou tu as fermé la page ? Retape ton pseudo et ton code à 4 chiffres (donné à l\\'inscription).': ['New phone, or closed the page? Type your nickname and your 4-digit code again (given when you joined).', '¿Cambias de teléfono o cerraste la página? Escribe de nuevo tu apodo y tu código de 4 cifras (dado al inscribirte).'],
      'Pseudo': ['Nickname', 'Apodo'], 'Code': ['Code', 'Código'], 'RETROUVER MES CARTONS': ['GET MY CARDS BACK', 'RECUPERAR MIS CARTONES'],
      '🎟️ TES CARTONS': ['🎟️ YOUR CARDS', '🎟️ TUS CARTONES'], 'Maximum': ['Maximum', 'Máximo'], 'cartons': ['cards', 'cartones'],
      '🎲 Cartons tirés au sort': ['🎲 Random cards', '🎲 Cartones al azar'], '✍️ Cartons que je compose moi-même': ['✍️ Cards I fill in myself', '✍️ Cartones que relleno yo'],
      '➕ Créer un carton (je choisis mes 15 numéros)': ['➕ Create a card (I pick my 15 numbers)', '➕ Crear un cartón (elijo mis 15 números)'],
      '🔑 Ton code de reprise :': ['🔑 Your recovery code:', '🔑 Tu código de recuperación:'],
      'Note-le : il permet de retrouver tes cartons depuis un autre téléphone.': ['Write it down: it lets you get your cards back from another phone.', 'Anótalo: te permite recuperar tus cartones desde otro teléfono.'],
      '✅ VALIDER MES CARTONS': ['✅ CONFIRM MY CARDS', '✅ CONFIRMAR MIS CARTONES'], '🎲 Valider et retirer de nouveaux numéros au sort': ['🎲 Confirm and draw new random numbers', '🎲 Confirmar y sortear números nuevos'],
      'Annuler': ['Cancel', 'Cancelar'], '✍️ Choisis tes 15 numéros': ['✍️ Pick your 15 numbers', '✍️ Elige tus 15 números'], 'TON CARTON': ['YOUR CARD', 'TU CARTÓN'],
      '🎲 Compléter au hasard': ['🎲 Fill in randomly', '🎲 Completar al azar'], 'AJOUTER CE CARTON': ['ADD THIS CARD', 'AÑADIR ESTE CARTÓN'],
      'EN ATTENTE': ['WAITING', 'EN ESPERA'], 'TERMINÉ': ['FINISHED', 'TERMINADO'], 'Tirages': ['Draws', 'Sorteos'],
      'QUINE': ['LINE', 'LÍNEA'], 'DOUBLE QUINE': ['TWO LINES', 'DOS LÍNEAS'], 'CARTON PLEIN': ['FULL HOUSE', 'BINGO'],
      '🎟️ Mes cartons': ['🎟️ My cards', '🎟️ Mis cartones'], '🔢 Tableau': ['🔢 Board', '🔢 Tablero'], '🏅 Tables': ['🏅 Tables', '🏅 Mesas'],
      '⏳ La partie est déjà commencée.': ['⏳ The game has already started.', '⏳ La partida ya ha empezado.'], 'Tu recevras tes cartons à la prochaine manche !': ['You will get your cards for the next round!', '¡Recibirás tus cartones en la próxima ronda!'],
      '⏳ En attente du départ de l\\'animateur…': ['⏳ Waiting for the host to start…', '⏳ Esperando que el animador empiece…'],
      '✏️ Modifier mes cartons': ['✏️ Edit my cards', '✏️ Modificar mis cartones'], 'Surligner les numéros sortis': ['Highlight drawn numbers', 'Resaltar los números salidos'],
      'Cocher automatiquement': ['Tick automatically', 'Marcar automáticamente'], 'Affichage compact (2 cartons par ligne)': ['Compact display (2 cards per row)', 'Vista compacta (2 cartones por fila)'],
      'Annoncer les numéros à voix haute': ['Read numbers out loud', 'Anunciar los números en voz alta'], '👁 Affichage malvoyants (gros caractères + voix)': ['👁 Low-vision display (large text + voice)', '👁 Pantalla para baja visión (letra grande + voz)'],
      '🔑 Code de reprise :': ['🔑 Recovery code:', '🔑 Código de recuperación:'],
      'Touche un numéro pour le cocher. Les gagnants sont détectés automatiquement par le serveur 🏆': ['Tap a number to tick it. Winners are detected automatically by the server 🏆', 'Toca un número para marcarlo. El servidor detecta a los ganadores automáticamente 🏆'],
      'Suivi en direct': ['Live follow-up', 'Seguimiento en directo'], 'Coche tes cartons papier en suivant les numéros ici ou sur l\\'écran 👀': ['Tick your paper cards by following the numbers here or on the screen 👀', 'Marca tus cartones de papel siguiendo los números aquí o en la pantalla 👀'],
      'SUPER !': ['GREAT!', '¡GENIAL!'], '🏆 BRAVO !': ['🏆 WELL DONE!', '🏆 ¡BRAVO!'], '🏁 MERCI !': ['🏁 THANK YOU!', '🏁 ¡GRACIAS!'], 'FERMER': ['CLOSE', 'CERRAR'], '⚠️ ATTENTION': ['⚠️ WARNING', '⚠️ ATENCIÓN'], "J'AI COMPRIS": ['GOT IT', 'ENTENDIDO'],
      '🎁 Tu as gagné la tombola !': ['🎁 You won the raffle!', '🎁 ¡Has ganado la tómbola!'], 'Pause': ['Break', 'Pausa'], '🎁 Mes lots :': ['🎁 My prizes:', '🎁 Mis premios:'],
      'Partie introuvable': ['Game not found', 'Partida no encontrada'], 'Partie terminée': ['Game over', 'Partida terminada'], 'Retiré de la partie': ['Removed from the game', 'Retirado de la partida'],
      "Vérifie le code. Si la partie date un peu, le serveur a peut-être redémarré : demande à l'animateur d'en créer une nouvelle.": ['Check the code. If the game is a bit old, the server may have restarted: ask the host to create a new one.', 'Comprueba el código. Si la partida es antigua, el servidor puede haberse reiniciado: pide al animador que cree una nueva.'],
      "Cette partie est finie. Merci d'avoir joué !": ['This game is over. Thanks for playing!', 'Esta partida ha terminado. ¡Gracias por jugar!'], "L'animateur t'a retiré de la partie.": ['The host removed you from the game.', 'El animador te ha retirado de la partida.'],
      'Choisis un pseudo !': ['Choose a nickname!', '¡Elige un apodo!'], 'Choisis ta table !': ['Choose your table!', '¡Elige tu mesa!'],
      "Ce pseudo est déjà pris. Si c'est toi, ouvre « J'ai déjà rejoint cette partie » plus bas.": ['This nickname is taken. If it is you, open “I already joined this game” below.', 'Este apodo ya está en uso. Si eres tú, abre «Ya me uní a esta partida» más abajo.'],
      'Cette partie est terminée.': ['This game is over.', 'Esta partida ha terminado.'], 'La partie est pleine.': ['The game is full.', 'La partida está llena.'],
      'Aucun joueur avec ce pseudo.': ['No player with this nickname.', 'Ningún jugador con este apodo.'], 'Code incorrect.': ['Wrong code.', 'Código incorrecto.'],
      'Trop tard : les cartons sont verrouillés une fois la partie commencée.': ['Too late: cards are locked once the game has started.', 'Demasiado tarde: los cartones se bloquean cuando empieza la partida.'],
      'Prends au moins un carton.': ['Take at least one card.', 'Coge al menos un cartón.'], 'Trop de cartons.': ['Too many cards.', 'Demasiados cartones.'], 'Un de tes cartons est invalide.': ['One of your cards is invalid.', 'Uno de tus cartones no es válido.'],
      'Installer l\\'appli': ['Install the app', 'Instalar la app'], '📲 Installer comme une appli': ['📲 Install as an app', '📲 Instalar como app'],
      '📡 Reconnexion…': ['📡 Reconnecting…', '📡 Reconectando…'],
      '🎰 LOTO LIVE': ['🎰 LOTO LIVE', '🎰 LOTO LIVE'], 'En ligne ou en salle · écran projeté · cartons sur téléphone': ['Online or in the room · big screen · cards on your phone', 'En línea o en la sala · pantalla grande · cartones en el móvil'],
      "🎤 Je suis l'animateur": ["🎤 I'm the host", '🎤 Soy el animador'], 'CRÉER / REPRENDRE UNE PARTIE': ['CREATE / RESUME A GAME', 'CREAR / REANUDAR UNA PARTIDA'],
      '📱 Je veux jouer': ['📱 I want to play', '📱 Quiero jugar'], 'ENTRER': ['ENTER', 'ENTRAR'], "Ou scanne le QR code affiché sur l'écran.": ['Or scan the QR code shown on the screen.', 'O escanea el código QR de la pantalla.'],
      '🖨 Cartons papier': ['🖨 Paper cards', '🖨 Cartones de papel'], 'Générer des cartons numérotés à imprimer (PDF)': ['Generate numbered cards to print (PDF)', 'Generar cartones numerados para imprimir (PDF)'],
      "Tu n'as pas encore de table : choisis-en une ci-dessous.": ['You have no table yet: pick one below.', 'Aún no tienes mesa: elige una abajo.'], "🏅 Choisis ta table dans l'onglet Tables": ['🏅 Pick your table in the Tables tab', '🏅 Elige tu mesa en la pestaña Mesas'],
      '🏅 Classement des tables': ['🏅 Table ranking', '🏅 Clasificación de mesas'], 'Changer de table :': ['Change table:', 'Cambiar de mesa:'],
      '🥇 Premier gagnant': ['🥇 First winner', '🥇 Primer ganador'], '🏆 Gagnant': ['🏆 Winner', '🏆 Ganador'], '⭐ Fidèle': ['⭐ Loyal player', '⭐ Jugador fiel'], '😅 Presque !': ['😅 So close!', '😅 ¡Casi!'],
    };
    const L = (en, es) => (lang === 'es' ? es : en);
    const ph = (s) => (D[s] ? D[s][idx()] : s);
    const P = [
      [/^Total : (\\d+) cartons? \\/ (\\d+)$/, (m) => L(\`Total: \${m[1]} card\${m[1] > 1 ? 's' : ''} / \${m[2]}\`, \`Total: \${m[1]} cartón\${m[1] > 1 ? 'es' : ''} / \${m[2]}\`)],
      [/^🎟️ (\\d+) cartons? en jeu$/, (m) => L(\`🎟️ \${m[1]} card\${m[1] > 1 ? 's' : ''} in play\`, \`🎟️ \${m[1]} cartón\${m[1] > 1 ? 'es' : ''} en juego\`)],
      [/^reste (\\d+)$/, (m) => L(\`\${m[1]} left\`, \`faltan \${m[1]}\`)],
      [/^CARTON (\\d+)( ✍️)?$/, (m) => L(\`CARD \${m[1]}\${m[2] || ''}\`, \`CARTÓN \${m[1]}\${m[2] || ''}\`)],
      [/^❌ Le (\\d+) n'a pas été tiré !$/, (m) => L(\`❌ \${m[1]} has not been drawn!\`, \`❌ ¡El \${m[1]} no ha salido!\`)],
      [/^(\\d+) numéros cochés alors qu'ils n'ont pas été tirés\\. Vérifie bien tes cartons !$/, (m) => L(\`\${m[1]} numbers ticked that were not drawn. Check your cards carefully!\`, \`\${m[1]} números marcados que no han salido. ¡Revisa bien tus cartones!\`)],
      [/^🎉 (QUINE|DOUBLE QUINE|CARTON PLEIN)(?: \\(🎁 (.+)\\))? :$/, (m) => \`🎉 \${ph(m[1])}\${m[2] ? ' (🎁 ' + m[2] + ')' : ''}: \`],
      [/^🎉 (QUINE|DOUBLE QUINE|CARTON PLEIN) gagnée !$/, (m) => L(\`🎉 \${ph(m[1])} won!\`, \`🎉 ¡\${ph(m[1])} ganada!\`)],
      [/^🎉 (QUINE|DOUBLE QUINE|CARTON PLEIN) annoncée ! L'animateur vérifie…$/, (m) => L(\`🎉 \${ph(m[1])} called! The host is checking…\`, \`🎉 ¡\${ph(m[1])} cantada! El animador está comprobando…\`)],
      [/^Tu as gagné la (QUINE|DOUBLE QUINE|CARTON PLEIN) !$/, (m) => L(\`You won the \${ph(m[1])}!\`, \`¡Has ganado la \${ph(m[1])}!\`)],
      [/^(QUINE|DOUBLE QUINE|CARTON PLEIN)( · 🎁 .+)? :$/, (m) => \`\${ph(m[1])}\${m[2] || ''}: \`],
      [/^🍀 Boule chance (\\d+) : c'est pour toi !$/, (m) => L(\`🍀 Lucky ball \${m[1]}: it's for you!\`, \`🍀 Bola de la suerte \${m[1]}: ¡es para ti!\`)],
      [/^⭐ Boule chance : le (\\d+) !$/, (m) => L(\`⭐ Lucky ball: \${m[1]}!\`, \`⭐ Bola de la suerte: ¡el \${m[1]}!\`)],
      [/^Réessaie dans (\\d+) s\\.$/, (m) => L(\`Try again in \${m[1]} s.\`, \`Inténtalo de nuevo en \${m[1]} s.\`)],
      [/^Trop d'essais : réessaie dans (\\d+) s\\.$/, (m) => L(\`Too many tries: try again in \${m[1]} s.\`, \`Demasiados intentos: inténtalo en \${m[1]} s.\`)],
      [/^Impossible de rejoindre \\((.+)\\)$/, (m) => L(\`Could not join (\${m[1]})\`, \`No se pudo unir (\${m[1]})\`)],
      [/^Erreur \\((.+)\\)$/, (m) => L(\`Error (\${m[1]})\`, \`Error (\${m[1]})\`)],
      [/^⏸ (.+)$/, (m) => \`⏸ \${D[m[1]] ? D[m[1]][idx()] : m[1]}\`],
      [/^(\\d+) pts?$/, (m) => \`\${m[1]} pt\${m[1] > 1 ? 's' : ''}\`],
      [/^(\\d+) joueurs?$/, (m) => L(\`\${m[1]} player\${m[1] > 1 ? 's' : ''}\`, \`\${m[1]} jugador\${m[1] > 1 ? 'es' : ''}\`)],
    ];
    const tr = (s) => {
      if (lang === 'fr' || typeof s !== 'string' || !s.trim()) return s;
      const lead = s.match(/^\\s*/)[0], trail = s.match(/\\s*$/)[0], core = s.trim();
      let out = null;
      if (D[core]) out = D[core][idx()];
      else for (const [re, fn] of P) { const m = re.exec(core); if (m) { out = fn(m); break; } }
      return out === null ? s : lead + out + trail;
    };
    const done = new WeakMap();
    const doNode = (n) => {
      if (n.nodeType === 3) {
        const p = n.parentNode && n.parentNode.nodeName;
        if (p === 'SCRIPT' || p === 'STYLE' || p === 'TEXTAREA') return;
        if (done.get(n) === n.data) return;
        const v = tr(n.data);
        if (v !== n.data) { n.data = v; }
        done.set(n, n.data);
      } else if (n.nodeType === 1) {
        for (const a of ['placeholder', 'title', 'aria-label']) if (n.hasAttribute && n.hasAttribute(a)) { const v = tr(n.getAttribute(a)); if (v !== n.getAttribute(a)) n.setAttribute(a, v); }
        n.childNodes.forEach(doNode);
      }
    };
    let obs = null;
    function init(opts) {
      opts = opts || {};
      document.documentElement.lang = lang;
      if (lang !== 'fr') {
        doNode(document.body);
        obs = new MutationObserver((ml) => { for (const m of ml) { if (m.type === 'characterData') doNode(m.target); else if (m.type === 'attributes') doNode(m.target); else m.addedNodes.forEach(doNode); } });
        obs.observe(document.body, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['placeholder', 'title'] });
      }
      if (opts.select !== false) document.body.append(makeSelect('lang-sel'));
    }
    function makeSelect(cls) {
      const sel = h('select', { class: cls || '', 'aria-label': 'Language', onchange: (e) => { try { localStorage.setItem('loto:lang', e.target.value); } catch (_) {} location.reload(); } },
        h('option', { value: 'fr', text: '🌐 Français' }), h('option', { value: 'en', text: '🌐 English' }), h('option', { value: 'es', text: '🌐 Español' }));
      sel.value = lang; return sel;
    }
    return { get lang() { return lang; }, tr, init, makeSelect, locale: () => ({ fr: 'fr-FR', en: 'en-GB', es: 'es-ES' })[lang] };
  })();

  /* ---------- Affichage malvoyants : gros caractères, contraste fort, voix qui répète le dernier numéro ---------- */
  const A11y = {
    on: (() => { try { const q = new URLSearchParams(location.search).get('a11y'); if (q === '1') localStorage.setItem('loto:a11y', '1'); if (q === '0') localStorage.setItem('loto:a11y', '0'); return localStorage.getItem('loto:a11y') === '1'; } catch (_) { return false; } })(),
    apply() { document.body.classList.toggle('a11y', this.on); },
    set(v) {
      this.on = !!v; try { localStorage.setItem('loto:a11y', this.on ? '1' : '0'); } catch (_) {}
      this.apply();
      if (this.on && Voice.supported && !Voice.enabled) Voice.toggle();
    },
    repeat(getLast, every) { // redit le dernier numéro toutes les \`every\` secondes tant que le mode est actif
      setInterval(() => {
        if (!this.on || !Voice.enabled || !Voice.supported) return;
        const n = getLast(); if (!n) return;
        if (speechSynthesis.speaking || speechSynthesis.pending) return;
        Voice.speak(I18n.lang === 'fr' ? \`Dernier numéro : \${n}\` : (I18n.lang === 'es' ? \`Último número: \${n}\` : \`Last number: \${n}\`), { queue: true });
      }, (every || 15) * 1000);
    },
  };

  return { I18n, A11y, BADGES, badgeStr, Music, hostId, acctToken, setAcctToken, cartonFromSeed, Sound, applyTheme, installButton, mix, $, h, api, getCode, playUrl, screenUrl, connectSSE, renderQR, makeBoard, Voice, toast, confetti, chip, winnersChips };
})();
`,
  },
  '/js/host.js': {
    type: 'text/javascript; charset=utf-8',
    body: `(function () {
  const { $, h, api, getCode, playUrl, screenUrl, connectSSE, renderQR, makeBoard, Voice, Sound, toast, chip, winnersChips,
    applyTheme, installButton, acctToken, setAcctToken, badgeStr, BADGES } = Loto;

  const setupView = $('#setupView'), consoleView = $('#consoleView');
  const readJSON = (k) => { try { return JSON.parse(localStorage.getItem(k) || 'null'); } catch (_) { return null; } };
  let sess = null; // { code, token, co }
  let code = null, token = null, role = 'host', S = null, board = null, es = null, lastSeq = null, qrDone = false;
  let account = null, cfg = {};

  /* ---------------- fenêtres ---------------- */
  function modal(title, body) {
    const ov = h('div', { class: 'overlay modal' });
    const close = () => ov.remove();
    ov.append(h('div', { class: 'mbox' }, h('div', { class: 'row mhead no-print' }, h('h2', { text: title }), h('button', { class: 'btn ghost small', type: 'button', text: '✕', onclick: close })), body));
    ov.addEventListener('click', (e) => { if (e.target === ov) close(); });
    document.body.append(ov);
    return { close, el: ov };
  }
  const field = (label, input) => h('div', { class: 'field' }, h('label', { text: label }), input);
  const errText = (e) => ({
    bad_login: 'Nom ou mot de passe incorrect.', locked: 'Trop d\\'essais, réessaie dans une minute.', name_taken: 'Ce nom est déjà pris.',
    bad_username: 'Nom : 3 caractères minimum (lettres, chiffres).', weak_password: 'Mot de passe : 6 caractères minimum.',
    bad_code: 'Code d\\'inscription incorrect.', bad_logo: 'Logo trop lourd ou illisible.', bad_num: 'Numéro de carton invalide.',
    bad_carton: 'Il faut 15 numéros différents entre 1 et 90.', overlap: 'Ces numéros chevauchent une vente déjà enregistrée.',
    buyer_required: 'Indique le nom de l\\'acheteur.', bad_range: 'Plage de numéros invalide.', no_candidates: 'Aucun joueur à tirer au sort.',
    not_online: 'Réservé aux parties en ligne.', bad_number: 'Numéro invalide.',
  })[e.message] || ('Erreur (' + e.message + ')');

  /* ---------------- thème ---------------- */
  let draftTheme = readJSON('loto:draftTheme') || { name: '', c1: '', c2: '', logo: '' };

  function resizeLogo(file) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => {
        for (const [max, type, q] of [[256, 'image/png'], [192, 'image/jpeg', 0.85], [128, 'image/jpeg', 0.8]]) {
          const k = Math.min(1, max / Math.max(img.width, img.height));
          const c = document.createElement('canvas');
          c.width = Math.max(1, Math.round(img.width * k)); c.height = Math.max(1, Math.round(img.height * k));
          const ctx = c.getContext('2d');
          if (type === 'image/jpeg') { ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, c.width, c.height); }
          ctx.drawImage(img, 0, 0, c.width, c.height);
          const url = c.toDataURL(type, q);
          if (url.length < 140000) return resolve(url);
        }
        reject(new Error('bad_logo'));
      };
      img.onerror = () => reject(new Error('bad_logo'));
      img.src = URL.createObjectURL(file);
    });
  }

  // Éditeur de thème : name / c1 (couleur principale) / c2 (fond) / logo. onSave(theme) enregistre où il faut.
  function openTheme(initial, onSave) {
    const t = { name: initial.name || '', c1: initial.c1 || '', c2: initial.c2 || '', logo: initial.logo };
    const name = h('input', { type: 'text', maxlength: 40, placeholder: 'Ex : Loto de l\\'ASSO du village', value: t.name });
    const c1 = h('input', { type: 'color', value: t.c1 || '#d4af37', style: 'width:100%;height:46px;padding:2px' });
    const c2 = h('input', { type: 'color', value: t.c2 || '#2c1e0f', style: 'width:100%;height:46px;padding:2px' });
    const prev = h('img', { class: 'logo-prev hidden', alt: '' });
    const showLogo = () => { if (t.logo) { prev.src = t.logo; prev.classList.remove('hidden'); } else prev.classList.add('hidden'); };
    const file = h('input', { type: 'file', accept: 'image/*' });
    file.addEventListener('change', async () => {
      if (!file.files[0]) return;
      try { t.logo = await resizeLogo(file.files[0]); showLogo(); live(); } catch (e) { toast(errText(e)); }
    });
    const live = () => {
      t.name = name.value; t.c1 = usedC1 ? c1.value : ''; t.c2 = usedC2 ? c2.value : '';
      applyTheme({ name: t.name, c1: t.c1, c2: t.c2 }, null, t.logo || '');
    };
    let usedC1 = !!t.c1, usedC2 = !!t.c2;
    c1.addEventListener('input', () => { usedC1 = true; live(); });
    c2.addEventListener('input', () => { usedC2 = true; live(); });
    name.addEventListener('input', live);
    showLogo();
    const presets = h('div', { class: 'chips-row' }, [['🎄 Noël', '#e53935', '#0f3d1e'], ['🎪 Kermesse', '#ffb300', '#1a237e'], ['🕺 Années 80', '#ff2d95', '#1b0a3c'],
      ['🎃 Halloween', '#ff7a00', '#150a22'], ['🐣 Printemps', '#7cb342', '#1d3b2a'], ['🏖 Été', '#00bcd4', '#0b2a4a']].map(([label, a, b]) =>
      h('button', { class: 'btn ghost small', type: 'button', text: label, onclick: () => { c1.value = a; c2.value = b; usedC1 = usedC2 = true; live(); } })));
    const m = modal('🎨 Thème de la partie', h('div', {},
      h('p', { style: 'color:var(--text2);margin-bottom:10px', text: 'Le nom, le logo et les couleurs apparaissent sur l\\'écran projeté et sur les téléphones des joueurs.' }),
      field('Thèmes prêts à l\\'emploi', presets),
      field('Nom affiché (à la place de « LOTO »)', name),
      h('div', { class: 'row' }, field('Couleur principale (titres, boutons)', c1), field('Couleur de fond', c2)),
      field('Logo de l\\'association (image)', h('div', {}, file, h('div', { style: 'margin-top:8px' }, prev,
        h('button', { class: 'btn ghost small', type: 'button', style: 'margin-left:8px', text: 'Retirer le logo', onclick: () => { t.logo = ''; file.value = ''; showLogo(); live(); } })))),
      h('div', { class: 'row' },
        h('button', { class: 'btn ghost', type: 'button', text: '↺ Couleurs d\\'origine', onclick: () => { usedC1 = usedC2 = false; c1.value = '#d4af37'; c2.value = '#2c1e0f'; live(); } }),
        h('button', { class: 'btn green', type: 'button', text: '✅ Enregistrer', onclick: async () => {
          live();
          try { await onSave({ name: t.name.trim(), c1: t.c1, c2: t.c2, logo: t.logo }); toast('Thème enregistré ✔'); m.close(); } catch (e) { toast(errText(e)); }
        } }))));
  }

  /* ---------------- compte animateur ---------------- */
  async function loadAccount() {
    if (!acctToken()) return;
    try { account = await api('/api/account/me'); } catch (_) { account = null; setAcctToken(''); }
  }
  function renderAcctBar() {
    const bar = $('#acctBar'); bar.innerHTML = '';
    if (account) {
      bar.append(h('span', { text: '👤 ' + account.name }),
        h('button', { class: 'btn ghost small', text: '🎨 Mon thème', onclick: () => openTheme({ ...account.theme, logo: account.logo }, async (th) => {
          account = await api('/api/account/theme', { method: 'POST', body: th }); draftTheme = { ...account.theme, logo: account.logo }; renderAcctBar();
        }) }),
        h('button', { class: 'btn ghost small', text: 'Se déconnecter', onclick: async () => { try { await api('/api/account/logout', { method: 'POST' }); } catch (_) {} setAcctToken(''); account = null; renderAcctBar(); } }));
    } else {
      bar.append(h('button', { class: 'btn ghost small', text: '👤 Connexion / Créer mon compte', onclick: openAccount }));
    }
  }
  function openAccount() {
    let signup = false;
    const user = h('input', { type: 'text', maxlength: 20, autocomplete: 'username', autocapitalize: 'none' });
    const pw = h('input', { type: 'password', autocomplete: 'current-password', style: 'width:100%;padding:10px 12px;background:#2a1c0a;color:var(--text);border:2px solid var(--gold);border-radius:12px;font-size:1.1rem' });
    const sc = h('input', { type: 'text', placeholder: 'Code d\\'inscription' });
    const scField = field('Code d\\'inscription (donné par l\\'administrateur)', sc);
    const err = h('p', { style: 'color:#ff8a80;font-weight:700;text-align:center' });
    const title = h('h3', { text: 'Connexion' });
    const go = h('button', { class: 'btn big', type: 'button' });
    const sw = h('button', { class: 'btn ghost', type: 'button' });
    const paint = () => {
      title.textContent = signup ? 'Créer un compte' : 'Connexion';
      go.textContent = signup ? 'CRÉER MON COMPTE' : 'ME CONNECTER';
      sw.textContent = signup ? 'J\\'ai déjà un compte' : 'Pas de compte ? En créer un';
      scField.classList.toggle('hidden', !(signup && cfg.signupCode));
    };
    sw.onclick = () => { signup = !signup; paint(); };
    const m = modal('👤 Compte animateur', h('div', {},
      h('p', { style: 'color:var(--text2);margin-bottom:8px', text: 'Un compte garde ton historique de parties et ton thème (logo, couleurs) sur tous tes appareils. Tu peux aussi animer sans compte.' }),
      title, field('Nom', user), field('Mot de passe', pw), scField, go, sw, err));
    go.onclick = async () => {
      err.textContent = '';
      try {
        const r = await api('/api/account/' + (signup ? 'signup' : 'login'), { method: 'POST', body: { username: user.value, password: pw.value, code: sc.value } });
        setAcctToken(r.token); account = r; draftTheme = { ...r.theme, logo: r.logo };
        applyTheme(r.theme, null, r.logo || '');
        renderAcctBar(); m.close(); toast('Bienvenue ' + r.name + ' !');
      } catch (e) { err.textContent = errText(e); }
    };
    paint();
  }

  /* ---------------- historique + récapitulatif ---------------- */
  const fmtDate = (ms) => new Date(ms).toLocaleString('fr-FR', { dateStyle: 'short', timeStyle: 'short' });
  async function openDashboard() {
    const box = h('div', {}, h('p', { text: 'Chargement…' }));
    modal('📊 Tableau de bord', box);
    try {
      const r = await api('/api/dashboard');
      box.innerHTML = '';
      if (!account) box.append(h('p', { style: 'color:var(--text2);margin-bottom:8px', text: 'Sans compte, les statistiques sont liées à cet appareil. Connecte-toi pour les retrouver partout.' }));
      if (!r.games.length) { box.append(h('p', { text: 'Aucune soirée à afficher pour l\\'instant : les parties vides (essais) ne sont pas comptées.' })); return; }
      const t = r.totals;
      box.append(h('div', { class: 'dash-tiles' }, [['Soirées', t.soirees], ['Joueurs (cumul)', t.joueurs], ['Cartons joués', t.cartons], ['Boules tirées', t.boules], ['Gains', t.gagnants], ['Cartons vendus', t.cartonsVendus]].map(([k, v]) => h('div', { class: 'dash-tile' }, h('b', { class: 'display', text: String(v) }), h('span', { class: 'tiny', text: k })))));
      const max = Math.max(1, ...r.games.map((g) => g.players));
      box.append(h('h3', { text: 'Joueurs par soirée', style: 'margin:14px 0 6px' }),
        h('div', { class: 'dash-bars' }, r.games.slice(-16).map((g) => h('div', { class: 'dash-col', title: \`\${fmtDate(g.createdAt)} · \${g.players} joueurs\` },
          h('span', { class: 'v', text: String(g.players) }), h('div', { class: 'bar', style: \`height:\${Math.max(4, Math.round(g.players / max * 100))}px\` }), h('span', { class: 'd', text: new Date(g.createdAt).toLocaleDateString('fr-FR', { day: '2-digit', month: '2-digit' }) })))));
      r.games.slice().reverse().forEach((g) => box.append(h('div', { class: 'hist-item', onclick: async () => { try { openRecap(await api('/api/history/' + g.code)); } catch (e) { toast(errText(e)); } } },
        h('b', { class: 'display', style: 'color:var(--gold)', text: g.code }),
        h('span', { style: 'flex:1', text: \`\${fmtDate(g.createdAt)} · \${g.mode === 'online' ? '📱' : '🎟️'} · \${g.players} joueur(s) · \${g.drawn} boules · \${g.wins} gain(s)\${g.parties > 1 ? ' · ' + g.parties + ' parties' : ''}\` }))));
    } catch (e) { box.textContent = errText(e); }
  }
  async function openHistory() {
    const list = h('div', {}, h('p', { text: 'Chargement…' }));
    modal('📜 Mes parties précédentes', list);
    try {
      const r = await api('/api/history');
      list.innerHTML = '';
      if (!account) list.append(h('p', { style: 'color:var(--text2);margin-bottom:8px', text: 'Sans compte, l\\'historique est lié à cet appareil. Connecte-toi pour le retrouver partout.' }));
      if (!r.games.length) list.append(h('p', { text: 'Aucune partie enregistrée pour l\\'instant.' }));
      r.games.forEach((g) => list.append(h('div', { class: 'hist-item', onclick: async () => {
        try { openRecap(await api('/api/history/' + g.code)); } catch (e) { toast(errText(e)); }
      } },
      h('b', { class: 'display', style: 'color:var(--gold)', text: g.code }),
      h('span', { style: 'flex:1', text: \`\${fmtDate(g.createdAt)} · \${g.mode === 'online' ? '📱' : '🎟️'} · \${g.players} joueur\${g.players > 1 ? 's' : ''} · \${g.results.length} gagnant(s) annoncé(s)\` }),
      h('span', { class: 'badge' + (g.state === 'ended' ? '' : ' green'), text: g.state === 'ended' ? 'terminée' : 'en cours' }))));
    } catch (e) { list.textContent = errText(e); }
  }

  function miniCarton(rows, marked) {
    return h('div', { class: 'mini-carton' }, rows.map((r) => h('div', { class: 'mr' }, r.map((n) => h('div', { class: 'mn' + (marked && marked.has(n) ? ' on' : ''), text: String(n) })))));
  }
  function recapSection(box, results, manches) {
    if (!results.length) box.append(h('p', { text: 'Aucun gagnant enregistré.' }));
    results.forEach((res, i) => {
      const man = manches.find((m) => m.manche === res.manche);
      const marked = new Set(man ? man.drawn.slice(0, res.atDraw) : []);
      const row = h('div', { class: 'res' }, h('b', { text: \`\${i + 1}. \${res.phase} (manche \${res.manche})\${res.prize ? ' · 🎁 ' + res.prize : ''}\` }),
        h('div', { class: 'tiny', text: \`gagnée au \${res.atDraw}ᵉ numéro tiré\` }));
      if (!res.winners.length) row.append(h('div', { text: 'Gagnant annoncé en salle (carton papier)' }));
      res.winners.forEach((w) => row.append(h('div', {}, h('span', { text: \`\${w.avatar} \${w.pseudo} — carton \${w.carton}\` }), w.rows ? miniCarton(w.rows, marked) : null)));
      box.append(row);
    });
    box.append(h('h3', { text: 'Numéros tirés, dans l\\'ordre' }));
    manches.forEach((m) => box.append(h('div', { class: 'drawn-list' }, h('b', { text: \`Manche \${m.manche} (\${m.drawn.length}) : \` }), m.drawn.join(' · '))));
  }
  function recapNode(r) {
    const box = h('div', { class: 'print-area recap' });
    box.append(h('h2', { text: \`Bilan de la soirée · partie \${r.code}\` }),
      h('div', { class: 'tiny', text: \`\${r.mode === 'online' ? 'En ligne' : 'En réel'} · \${fmtDate(r.createdAt)}\${r.endedAt ? ' → ' + fmtDate(r.endedAt) : ''} · \${r.players.length} joueur(s)\` }));
    const st = r.stats;
    if (st) {
      const f = [\`\${st.players} joueur\${st.players > 1 ? 's' : ''} · \${st.cartons} cartons\`, \`\${st.drawn} numéros tirés\`, \`\${st.wins} gagnant\${st.wins > 1 ? 's' : ''} annoncé\${st.wins > 1 ? 's' : ''}\`,
        st.fastest ? \`⚡ le plus rapide : \${st.fastest.phase} au \${st.fastest.atDraw}ᵉ numéro\${st.fastest.pseudo ? ' (' + st.fastest.pseudo + ')' : ''}\` : '',
        st.near ? \`😅 le plus souvent à 1 numéro : \${st.near.pseudo} (\${st.near.n} fois)\` : ''].filter(Boolean);
      box.append(h('p', { style: 'margin:6px 0', text: f.join(' · ') }));
    }
    if (r.teams && r.teams.length) {
      box.append(h('h3', { text: '🏅 Classement des tables' }));
      r.teams.forEach((t, i) => box.append(h('div', { text: \`\${i + 1}. \${t.name} : \${t.points} point\${t.points > 1 ? 's' : ''} · \${t.wins} gain\${t.wins > 1 ? 's' : ''} · \${t.members} joueur\${t.members > 1 ? 's' : ''}\` })));
    }
    const bd = (r.players || []).filter((p) => p.badges && p.badges.length);
    if (bd.length) {
      box.append(h('h3', { text: '🎖 Badges de la soirée' }));
      bd.forEach((p) => box.append(h('div', { text: \`\${p.avatar} \${p.pseudo} : \${p.badges.map((k) => BADGES[k][0] + ' ' + BADGES[k][1]).join(', ')}\` })));
    }
    (r.parties || []).forEach((p) => { box.append(h('h3', { text: \`Partie \${p.n}\` })); recapSection(box, p.results, p.manches); });
    if ((r.parties || []).length) box.append(h('h3', { text: \`Partie \${r.partie}\` }));
    recapSection(box, r.results, r.manches);
    if (r.tombolaLog && r.tombolaLog.length) {
      box.append(h('h3', { text: '🎁 Tombola' }));
      r.tombolaLog.forEach((t) => box.append(h('div', { text: \`\${t.prize || 'Lot'} → \${t.kind === 'player' ? t.avatar + ' ' + t.pseudo : 'carton ' + t.ref + (t.buyer ? ' (' + t.buyer + ')' : '')}\` })));
    }
    if (r.sales && r.sales.length) {
      const tot = r.sales.reduce((a, x) => a + x.to - x.from + 1, 0);
      box.append(h('h3', { text: \`🎟️ Ventes de cartons : \${tot}\` }));
      r.sales.forEach((x) => box.append(h('div', { text: \`\${x.buyer} : n° \${x.from}\${x.to > x.from ? ' à ' + x.to : ''} (\${x.to - x.from + 1})\` })));
    }
    return box;
  }
  function recapCsv(r) {
    const q = (v) => '"' + String(v).replace(/"/g, '""') + '"';
    const lines = [['Partie', 'Phase', 'Manche', 'Lot', 'Gagnant', 'Carton', 'Tirage n°', 'Table'].map(q).join(';')];
    const parts = [...(r.parties || []), { n: r.partie || 1, results: r.results, manches: r.manches }];
    parts.forEach((pt) => pt.results.forEach((res) => {
      if (!res.winners.length) lines.push([pt.n, res.phase, res.manche, res.prize || '', 'annoncé en salle', '', res.atDraw, ''].map(q).join(';'));
      res.winners.forEach((w) => lines.push([pt.n, res.phase, res.manche, res.prize || '', w.pseudo, w.carton, res.atDraw, w.team || ''].map(q).join(';')));
    }));
    lines.push('', ['Partie', 'Manche', 'Numéros tirés (dans l\\'ordre)'].map(q).join(';'));
    parts.forEach((pt) => pt.manches.forEach((m) => lines.push([pt.n, m.manche, m.drawn.join(' ')].map(q).join(';'))));
    const st = r.stats;
    if (st) { lines.push('', ['Statistiques', 'Valeur'].map(q).join(';')); [['Joueurs', st.players], ['Cartons en jeu', st.cartons], ['Parties', st.parties], ['Numéros tirés', st.drawn], ['Gains annoncés', st.wins], ['Cartons vendus (réel)', st.sales]].forEach((x) => lines.push(x.map(q).join(';'))); }
    if (r.teams && r.teams.length) { lines.push('', ['Table', 'Points', 'Gains', 'Joueurs'].map(q).join(';')); r.teams.forEach((t) => lines.push([t.name, t.points, t.wins, t.members].map(q).join(';'))); }
    if (r.players && r.players.length) { lines.push('', ['Joueur', 'Table', 'Cartons', 'Badges'].map(q).join(';')); r.players.forEach((p) => lines.push([p.pseudo, p.team || '', p.cartons, (p.badges || []).map((k) => BADGES[k][1]).join(' / ')].map(q).join(';'))); }
    if (r.tombolaLog && r.tombolaLog.length) { lines.push('', ['Tombola : lot', 'Gagnant'].map(q).join(';')); r.tombolaLog.forEach((t) => lines.push([t.prize || '', t.kind === 'player' ? t.pseudo : 'carton ' + t.ref + (t.buyer ? ' (' + t.buyer + ')' : '')].map(q).join(';'))); }
    if (r.sales && r.sales.length) {
      lines.push('', ['Acheteur', 'Du n°', 'Au n°', 'Nombre'].map(q).join(';'));
      r.sales.forEach((x) => lines.push([x.buyer, x.from, x.to, x.to - x.from + 1].map(q).join(';')));
    }
    return '﻿' + lines.join('\\r\\n');
  }
  function openRecap(r) {
    const csv = () => {
      const a = h('a', { href: URL.createObjectURL(new Blob([recapCsv(r)], { type: 'text/csv;charset=utf-8' })), download: \`loto-\${r.code}.csv\` });
      document.body.append(a); a.click(); a.remove();
    };
    modal('📄 Bilan de la soirée', h('div', {},
      h('div', { class: 'row no-print', style: 'margin-bottom:10px' },
        h('button', { class: 'btn green', type: 'button', text: '🖨 Imprimer / enregistrer en PDF', onclick: () => window.print() }),
        h('button', { class: 'btn ghost', type: 'button', text: '⬇ Exporter (CSV)', onclick: csv })),
      recapNode(r)));
  }

  /* ---------------- vérification d'un carton ---------------- */
  function openVerify() {
    const numIn = h('input', { type: 'number', min: 1, max: 99999, placeholder: 'N° imprimé sur le carton (ex : 42)', inputmode: 'numeric' });
    const numsIn = h('input', { type: 'text', placeholder: 'Les 15 numéros, séparés par des espaces' });
    const out = h('div', {});
    const phase = S.program[S.phaseIdx];
    const run = async (body) => {
      out.innerHTML = '';
      try {
        const { result: r } = await api(\`/api/games/\${code}/host/verify\`, { method: 'POST', body, hostToken: token });
        const marked = new Set(S.drawn);
        out.append(h('div', { class: 'verdict ' + (r.ok ? 'ok' : 'ko'), text: r.ok ? \`✅ VRAI GAGNANT · \${r.phase}\` : \`❌ PAS GAGNANT pour la \${r.phase}\` }),
          h('div', { style: 'text-align:center' }, miniCarton(r.rows, marked)),
          h('p', { style: 'text-align:center;margin-top:6px', text: \`\${r.ref ? 'Carton ' + r.ref + (r.buyer ? ' (acheté par ' + r.buyer + ')' : '') + ' · ' : ''}\${r.lines} ligne\${r.lines > 1 ? 's' : ''} complète\${r.lines > 1 ? 's' : ''} sur \${r.need} nécessaire\${r.need > 1 ? 's' : ''} · il manque \${r.missing} numéro\${r.missing > 1 ? 's' : ''} (sur \${r.drawnCount} tirés)\` }));
      } catch (e) { out.append(h('p', { style: 'color:#ff8a80;font-weight:700', text: errText(e) })); }
    };
    const sel = new Set(), vk = h('div', { class: 'vk-grid' });
    const syncNums = () => { numsIn.value = [...sel].sort((a, b) => a - b).join(' '); };
    for (let n = 1; n <= 90; n++) {
      const b = h('button', { class: 'vk', type: 'button', text: String(n), onclick: () => {
        if (sel.has(n)) { sel.delete(n); b.classList.remove('on'); } else if (sel.size < 15) { sel.add(n); b.classList.add('on'); }
        syncNums(); if (sel.size === 15) run({ numbers: [...sel] });
      } });
      vk.append(b);
    }
    modal('🔎 Vérifier un carton papier', h('div', {},
      h('p', { style: 'color:var(--text2);margin-bottom:10px', text: \`Phase en cours : \${phase}. Série des cartons : \${S.serie}.\` }),
      field('Par son numéro (cartons imprimés avec la série ' + S.serie + ')', h('div', { class: 'row' }, numIn,
        h('button', { class: 'btn green', type: 'button', style: 'flex:none;width:auto;margin:0', text: 'Vérifier', onclick: () => run({ num: numIn.value }) }))),
      field('Ou en tapant ses numéros', h('div', { class: 'row' }, numsIn,
        h('button', { class: 'btn green', type: 'button', style: 'flex:none;width:auto;margin:0', text: 'Vérifier', onclick: () => run({ numbers: (numsIn.value.match(/\\d+/g) || []).map(Number) }) }))),
      field('Ou en touchant ses 15 numéros (vérification automatique au 15ᵉ)', h('div', {}, vk,
        h('button', { class: 'btn ghost small', type: 'button', text: 'Effacer la sélection', onclick: () => { sel.clear(); vk.querySelectorAll('.on').forEach((x) => x.classList.remove('on')); syncNums(); } }))),
      out));
  }

  /* ---------------- outils : pause, messages, lots, voix, co-animateur ---------------- */
  const act = (name, body) => api(\`/api/games/\${code}/host/\${name}\`, { method: 'POST', body: body || {}, hostToken: token })
    .catch((e) => { toast(/fetch|load failed|network/i.test(e.message) ? 'Pas de connexion : réessaie dans un instant' : 'Erreur : ' + errText(e)); });

  function openRematch() {
    const inputs = S.program.map((p, i) => h('input', { type: 'text', maxlength: 60, value: (S.prizes && S.prizes[i]) || '', placeholder: 'Lot' }));
    const m = modal('🔁 Nouvelle partie, mêmes joueurs', h('div', {},
      h('p', { style: 'color:var(--text2);margin-bottom:8px', text: 'Les joueurs gardent leur téléphone, leur pseudo et leur nombre de cartons (les cartons sont retirés au sort). Les résultats de la partie actuelle restent dans le récapitulatif.' }),
      ...S.program.map((p, i) => field(\`\${i + 1}. \${p}\`, inputs[i])),
      h('button', { class: 'btn big', type: 'button', text: '🔁 Lancer la nouvelle partie', onclick: async () => { const r = await act('rematch', { prizes: inputs.map((x) => x.value) }); if (r) { m.close(); toast('Nouvelle partie prête ✔'); } } })));
  }

  function toolsMore(body, sec, isHost) {
    const btn = (text, onclick, cls = 'btn') => h('button', { class: cls, type: 'button', text, onclick });
    // tombola
    const kind = h('select', {}, h('option', { value: 'player', text: 'Un joueur connecté (en ligne)' }), h('option', { value: 'carton', text: 'Un numéro de carton papier' }));
    const from = h('input', { type: 'number', min: 1, value: 1 }), to = h('input', { type: 'number', min: 1, value: 200 });
    const tp = h('input', { type: 'text', maxlength: 60, placeholder: 'Lot de la tombola' });
    const rangeRow = h('div', { class: 'row' }, field('Du n°', from), field('Au n°', to));
    const tout = h('p', { style: 'font-weight:700;margin-top:6px' });
    kind.onchange = () => rangeRow.classList.toggle('hidden', kind.value !== 'carton'); kind.onchange();
    if (S.mode === 'online') kind.value = 'player'; else { kind.value = 'carton'; kind.onchange(); }
    body.append(sec('🎰 Tombola', field('Tirer au sort', kind), rangeRow, field('Lot', tp),
      h('div', { class: 'row' }, btn('🎰 Tirer au sort', async () => {
        const r = await act('tombola', { kind: kind.value, from: Number(from.value), to: Number(to.value), prize: tp.value });
        if (r && r.tombola) { const t = r.tombola; tout.textContent = t.kind === 'player' ? \`Gagnant : \${t.avatar} \${t.pseudo}\` : \`Carton \${t.ref}\${t.buyer ? ' · acheté par ' + t.buyer : ' · acheteur non enregistré'}\`; }
      }), btn('Effacer l\\'écran', () => act('tombola_clear'), 'btn ghost')), tout));

    // ventes de cartons
    const sBuyer = h('input', { type: 'text', maxlength: 40, placeholder: 'Acheteur (nom)' });
    const sFrom = h('input', { type: 'number', min: 1, placeholder: 'du n°' }), sTo = h('input', { type: 'number', min: 1, placeholder: 'au n° (vide = 1 seul)' });
    const sList = h('div', {}), sErr = h('p', { style: 'color:#ff8a80;font-weight:700' });
    const loadSales = async () => {
      try {
        const r = await api(\`/api/games/\${code}/host/sales\`, { hostToken: token });
        sList.innerHTML = '';
        const tot = r.sales.reduce((a, x) => a + x.to - x.from + 1, 0);
        sList.append(h('p', { class: 'tiny', text: \`\${tot} carton\${tot > 1 ? 's' : ''} vendu\${tot > 1 ? 's' : ''} · \${r.sales.length} vente\${r.sales.length > 1 ? 's' : ''}\` }));
        r.sales.slice().reverse().forEach((x) => sList.append(h('div', { class: 'sale-row' }, h('span', { text: \`\${x.buyer} : n° \${x.from}\${x.to > x.from ? ' à ' + x.to : ''}\` }),
          btn('✕', async () => { await act('unsale', { id: x.id }); loadSales(); }, 'btn ghost small'))));
      } catch (_) { /* hors ligne */ }
    };
    body.append(sec('🎟️ Ventes de cartons papier',
      h('p', { style: 'color:var(--text2);margin-bottom:6px', text: \`Note qui a acheté quels numéros (série \${S.serie}). Quand tu vérifies un carton ou fais une tombola, l'acheteur s'affiche.\` }),
      sBuyer, h('div', { class: 'row' }, sFrom, sTo),
      btn('➕ Enregistrer la vente', async () => {
        sErr.textContent = '';
        try {
          await api(\`/api/games/\${code}/host/sale\`, { method: 'POST', hostToken: token, body: { buyer: sBuyer.value, from: Number(sFrom.value), to: Number(sTo.value) || Number(sFrom.value) } });
          sBuyer.value = ''; sFrom.value = ''; sTo.value = ''; loadSales();
        } catch (e) { sErr.textContent = errText(e); }
      }), sErr, sList));
    loadSales();
    if (!isHost) return;

    // boule chance
    const ln = h('input', { type: 'number', min: 1, max: 90, placeholder: 'N° (vide = au hasard)' }), lp = h('input', { type: 'text', maxlength: 60, placeholder: 'Lot bonus' });
    const cur = h('p', { style: 'font-weight:700;margin-top:6px' });
    const paintL = (l) => { cur.textContent = l ? \`Boule chance secrète : n° \${l.n}\${l.prize ? ' · 🎁 ' + l.prize : ''}\` : 'Aucune boule chance.'; };
    api(\`/api/games/\${code}/host/role\`, { hostToken: token }).then((r) => paintL(r.lucky)).catch(() => {});
    body.append(sec('⭐ Boule chance', h('p', { style: 'color:var(--text2);margin-bottom:6px', text: 'Un numéro secret : quand il sort, l\\'écran fait une annonce spéciale et, en ligne, un joueur qui l\\'a sur un carton est tiré au sort pour le lot bonus.' }),
      h('div', { class: 'row' }, ln, lp),
      h('div', { class: 'row' }, btn('⭐ Enregistrer', async () => { const r = await act('lucky', { n: Number(ln.value), prize: lp.value }); if (r) paintL(r.lucky); }),
        btn('Supprimer', async () => { await act('lucky', { clear: true }); paintL(null); }, 'btn ghost')), cur));

    // ambiance : réactions + musique
    const mu = h('select', {}, h('option', { value: 'off', text: 'Pas de musique' }), h('option', { value: 'synth', text: 'Petite mélodie d\\'attente (intégrée)' }), h('option', { value: 'url', text: 'Mon fichier ou flux audio (adresse web)' }));
    mu.value = S.music;
    const mUrl = h('input', { type: 'text', placeholder: 'https://… (mp3, flux radio)', value: S.musicUrl || '' });
    const re = h('input', { type: 'checkbox', style: 'width:22px;height:22px;accent-color:var(--gold)' }); re.checked = S.reactions;
    body.append(sec('🎶 Musique et réactions', field('Musique pendant les pauses et avant le départ (écran projeté)', mu), field('Adresse du fichier ou du flux', mUrl),
      h('label', { style: 'display:flex;gap:10px;align-items:center;font-weight:600;margin-bottom:8px' }, re, 'Les joueurs peuvent envoyer des réactions (👏 😱 🎉) qui flottent sur l\\'écran'),
      btn('Enregistrer', () => act('settings', { music: mu.value, musicUrl: mUrl.value, reactions: re.checked }).then(() => toast('Enregistré ✔'))),
      h('p', { class: 'tiny', style: 'margin-top:6px', text: 'Les navigateurs exigent un clic sur l\\'écran projeté pour autoriser le son : clique une fois dessus avant de commencer.' })));

    // jeu sur téléphone : coche auto
    const am = h('select', {}, h('option', { value: 'player', text: 'Au choix de chaque joueur' }), h('option', { value: 'on', text: 'Toujours cocher automatiquement' }), h('option', { value: 'off', text: 'Jamais : le joueur coche lui-même' }));
    am.value = S.autoMark || 'player';
    body.append(sec('📱 Coche sur les téléphones', field('Quand un numéro sort…', am),
      h('p', { class: 'tiny', style: 'margin-bottom:6px', text: 'Avec « Jamais », le message « non tiré » reste actif si tu l\\'as laissé coché à la création.' }),
      btn('Enregistrer', () => act('settings', { autoMark: am.value }).then(() => toast('Enregistré ✔')))));

    // tables / équipes
    const tOn = h('input', { type: 'checkbox', style: 'width:22px;height:22px;accent-color:var(--gold)' }); tOn.checked = !!S.teams;
    const tNames = h('input', { type: 'text', maxlength: 300, placeholder: 'Table 1, Table 2, Table 3…', value: S.teams ? S.teams.names.join(', ') : 'Table 1, Table 2, Table 3, Table 4' });
    const tN = h('input', { type: 'number', min: 2, max: 12, value: 6, style: 'max-width:90px' });
    const tRank = h('div', {});
    const paintTeams = (st) => {
      tRank.innerHTML = '';
      if (!st.teams) return;
      st.teams.scores.forEach((t, i) => tRank.append(h('div', { class: 'team-row' }, h('span', { class: 'rk', text: String(i + 1) }), h('b', { text: t.name }), h('span', { class: 'tiny', text: \`\${t.members} joueur(s)\` }), h('span', { class: 'pts', text: \`\${t.points} pts\` }))));
      const none = st.players.filter((p) => !p.bot && !p.team).length;
      if (none) tRank.append(h('p', { class: 'tiny', style: 'margin-top:6px', text: \`\${none} joueur(s) sans table : ils sont invités à en choisir une sur leur téléphone.\` }));
    };
    paintTeams(S);
    body.append(sec('👥 Tables / équipes', h('p', { style: 'color:var(--text2);margin-bottom:6px', text: 'Chaque joueur choisit sa table en s\\'inscrivant. Une table marque 1 point pour une quine, 2 pour une double quine, 3 pour un carton plein, dès qu\\'un de ses joueurs gagne.' }),
      h('label', { style: 'display:flex;gap:10px;align-items:center;font-weight:600;margin-bottom:8px' }, tOn, 'Jouer par tables'),
      field('Noms des tables (séparés par des virgules)', tNames),
      h('div', { class: 'row', style: 'align-items:end' }, field('Générer', tN), btn('Table 1 … N', () => { tNames.value = Array.from({ length: Math.max(2, Math.min(12, Number(tN.value) || 6)) }, (_, i) => 'Table ' + (i + 1)).join(', '); }, 'btn ghost')),
      btn('Enregistrer', () => act('settings', { teams: { on: tOn.checked, names: tNames.value.split(',').map((x) => x.trim()).filter(Boolean) } }).then((r) => { if (r) { toast('Tables enregistrées ✔'); setTimeout(() => paintTeams(S), 400); } })), tRank));

    // points de reprise
    const cpBox = h('div', {});
    const paintCp = (list) => {
      cpBox.innerHTML = '';
      if (!list.length) { cpBox.append(h('p', { style: 'color:var(--text2)', text: 'Aucun point de reprise pour l\\'instant : il en est pris un automatiquement avant chaque « Phase suivante » et avant la fin de partie.' })); return; }
      list.slice().reverse().forEach((c) => cpBox.append(h('div', { class: 'hist-item' }, h('span', { style: 'flex:1', text: \`\${new Date(c.at).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' })} · \${c.label}\` }),
        h('button', { class: 'btn small red', type: 'button', style: 'flex:none;width:auto;margin:0', text: '⏪ Revenir ici', onclick: async () => {
          if (!confirm('Revenir à ce moment ? Les boules, gagnants et cartons seront remis comme ils étaient.')) return;
          const r = await act('restore', { id: c.id }); if (r) { paintCp(r.checkpoints); toast('Retour au point de reprise ✔'); }
        } }))));
    };
    api(\`/api/games/\${code}/host/role\`, { hostToken: token }).then((r) => paintCp(r.checkpoints || [])).catch(() => {});
    body.append(sec('⏪ Points de reprise (retour en arrière)', h('p', { style: 'color:var(--text2);margin-bottom:6px', text: 'Tu as cliqué « Phase suivante » trop vite, ou terminé la partie par erreur ? Reviens à l\\'état d\\'avant. Gardés en mémoire pendant la soirée seulement.' }), cpBox));

    // nouvelle partie
    body.append(sec('🔁 Nouvelle partie avec les mêmes joueurs', h('p', { style: 'color:var(--text2);margin-bottom:6px', text: 'Remet la partie au départ sans que personne ne rescanne le QR code.' }), btn('🔁 Préparer la nouvelle partie', () => { document.querySelectorAll('.overlay.modal').forEach((e) => e.remove()); openRematch(); })));

    // répétition à blanc
    const nb = h('input', { type: 'number', min: 1, max: 30, value: 8 });
    const list = [
      'Ouvre l\\'écran projeté sur l\\'ordinateur du projecteur, puis clique une fois dessus (autorise le son).',
      'Scanne le QR code avec 2 ou 3 téléphones (si possible un iPhone et un Android) et inscris-toi.',
      'Ajoute des joueurs fictifs (ci-dessus), démarre, tire une quinzaine de boules.',
      'Active la voix sur l\\'écran (🔊), vérifie que l\\'annonce se comprend depuis le fond de la salle.',
      'Mets en pause 1 minute avec un message, puis reprends.',
      'Crée un lien co-animateur, ouvre-le sur un second téléphone, tire une boule depuis celui-ci.',
      'Imprime une planche de cartons papier (série ' + S.serie + '), vérifie un carton par son numéro.',
      'Teste la sauvegarde (section ci-dessous) et, pour finir, coupe le wifi d\\'un téléphone 10 secondes : il doit se reconnecter seul.',
    ];
    body.append(sec('🧪 Répétition à blanc',
      S.mode === 'online' ? h('div', {}, h('p', { style: 'color:var(--text2);margin-bottom:6px', text: 'Des joueurs fictifs (« (test) ») permettent de répéter seul : cartons, suspense, gagnants, mur des gagnants.' }),
        h('div', { class: 'row' }, nb, btn('➕ Ajouter', async () => { const r = await act('bots', { count: Number(nb.value) }); if (r) toast(r.added + ' joueur(s) fictif(s) ajouté(s)'); }), btn('Retirer les fictifs', () => act('clearbots'), 'btn ghost'))) : null,
      h('p', { style: 'margin-top:8px;font-weight:700', text: 'Checklist avant la soirée' }), h('ol', { class: 'checklist' }, list.map((t) => h('li', { text: t })))));

    // sauvegarde
    const sv = h('p', {});
    const paintS = (i) => {
      if (!i) { sv.textContent = ''; return; }
      const where = i.storage === 'upstash' ? 'Upstash Redis (durable : survit aux redémarrages et redéploiements)' : 'fichier local (effacé à chaque redéploiement sur Render gratuit ; pour garder les parties, branche Upstash)';
      sv.className = i.ok === false ? 'save-ko' : 'save-ok';
      sv.textContent = \`Stockage : \${where}. \` + (i.ok === null ? 'Aucune sauvegarde faite depuis le démarrage.' : i.ok ? \`Dernière sauvegarde réussie à \${new Date(i.at).toLocaleTimeString('fr-FR')} (\${Math.round(i.bytes / 1024)} Ko)\${i.verified ? ', relue et vérifiée ✔' : ''}.\` : \`ÉCHEC : \${i.error}\`);
    };
    api(\`/api/games/\${code}/host/role\`, { hostToken: token }).then((r) => paintS(r.save)).catch(() => {});
    body.append(sec('💾 Sauvegarde', sv, btn('🔍 Tester maintenant', async () => { const r = await act('savetest'); if (r) paintS(r.save); }, 'btn ghost')));
  }

  async function openTools() {
    const sec = (title, ...kids) => { const d = h('details', { class: 'tools-sec' }, h('summary', { text: title }), ...kids); if (/Pause|Message/.test(title)) d.open = true; return d; };
    const isHost = role === 'host';
    const body = h('div', {});

    // pause
    const pMsg = h('input', { type: 'text', maxlength: 80, value: 'Pause', placeholder: 'Message affiché' });
    const pMin = h('input', { type: 'number', min: 0, max: 120, value: 10, placeholder: 'minutes' });
    body.append(sec('⏸ Pause', field('Message', pMsg), field('Durée en minutes (0 = jusqu\\'à ce que je reprenne)', pMin),
      h('div', { class: 'chips-row' },
        h('button', { class: 'btn ghost small', type: 'button', text: 'Pause 10 min', onclick: () => { pMsg.value = 'Pause de 10 minutes'; pMin.value = 10; } }),
        h('button', { class: 'btn ghost small', type: 'button', text: 'Buvette ouverte', onclick: () => { pMsg.value = 'Buvette ouverte ! 🍺'; pMin.value = 10; } })),
      h('div', { class: 'row' },
        h('button', { class: 'btn red', type: 'button', text: '⏸ Mettre en pause', onclick: () => act('pause', { msg: pMsg.value, minutes: Number(pMin.value) || 0 }) }),
        h('button', { class: 'btn green', type: 'button', text: '▶ Reprendre', onclick: () => act('resume') }))));

    // message
    const bTxt = h('input', { type: 'text', maxlength: 100, value: S.banner || '', placeholder: 'Message en bas de l\\'écran' });
    body.append(sec('📢 Message à l\\'écran', bTxt,
      h('div', { class: 'chips-row' }, ['Dernière chance pour rejoindre !', 'Buvette ouverte 🍺', 'Tombola à la fin de la partie 🎟️', 'Merci de faire moins de bruit 🤫'].map((t) =>
        h('button', { class: 'btn ghost small', type: 'button', text: t, onclick: () => { bTxt.value = t; } }))),
      h('div', { class: 'row' },
        h('button', { class: 'btn', type: 'button', text: '📢 Afficher', onclick: () => act('banner', { text: bTxt.value }) }),
        h('button', { class: 'btn ghost', type: 'button', text: 'Effacer', onclick: () => { bTxt.value = ''; act('banner', { text: '' }); } }))));

    if (isHost) {
      // lots
      const prizeIn = S.program.map((p, i) => h('input', { type: 'text', maxlength: 60, value: (S.prizes && S.prizes[i]) || '', placeholder: 'Ex : panier garni' }));
      body.append(sec('🎁 Lots', ...S.program.map((p, i) => field(\`\${i + 1}. \${p}\`, prizeIn[i])),
        h('button', { class: 'btn', type: 'button', text: 'Enregistrer les lots', onclick: () => act('settings', { prizes: prizeIn.map((x) => x.value) }).then(() => toast('Lots enregistrés ✔')) })));

      // voix + sons
      const vs = h('select', {}, h('option', { value: 'vivant', text: 'Vivante : « Le 47, quatre, sept » (comme un vrai loto)' }), h('option', { value: 'sobre', text: 'Sobre : juste le numéro, répété' }));
      vs.value = S.voiceStyle;
      const snd = h('input', { type: 'checkbox', style: 'width:22px;height:22px;accent-color:var(--gold)' });
      snd.checked = S.sound;
      body.append(sec('🔊 Voix et sons (écran projeté)', field('Style de l\\'annonce vocale', vs),
        h('label', { style: 'display:flex;gap:10px;align-items:center;font-weight:600;margin-bottom:8px' }, snd, 'Jingles et fanfare (tirage, gagnant, pause)'),
        h('div', { class: 'row' },
          h('button', { class: 'btn', type: 'button', text: 'Enregistrer', onclick: () => act('settings', { voiceStyle: vs.value, sound: snd.checked }).then(() => toast('Enregistré ✔')) }),
          h('button', { class: 'btn ghost', type: 'button', text: '▶ Essayer le son', onclick: () => { Sound.unlock(); const was = Sound.enabled; Sound.enabled = true; Sound.play('win'); Sound.enabled = was; } }))));

      // thème / série
      const serie = h('input', { type: 'text', maxlength: 6, value: S.serie, style: 'text-transform:uppercase' });
      body.append(sec('🎨 Thème et cartons papier',
        h('button', { class: 'btn ghost', type: 'button', text: '🎨 Nom, logo et couleurs', onclick: () => openTheme({ ...S.theme, logo: S.theme.logo ? \`/api/games/\${code}/logo?v=\${S.theme.logo}\` : '' }, async (th) => {
          const body = { name: th.name, c1: th.c1, c2: th.c2 };
          if (th.logo !== undefined) body.logo = th.logo && th.logo.startsWith('data:') ? th.logo : (th.logo ? undefined : '');
          if (body.logo === undefined) delete body.logo;
          await api(\`/api/games/\${code}/host/theme\`, { method: 'POST', body, hostToken: token });
        }) }),
        field('Série des cartons papier (à imprimer sur chaque carton)', serie),
        h('button', { class: 'btn ghost', type: 'button', text: 'Enregistrer la série', onclick: () => act('settings', { serie: serie.value }).then(() => toast('Série enregistrée ✔')) })));

      // co-animateur
      const coBox = h('div', {});
      const showCo = (tok) => {
        coBox.innerHTML = '';
        if (!tok) { coBox.append(h('p', { style: 'color:var(--text2)', text: 'Aucun co-animateur pour l\\'instant.' })); return; }
        const url = \`\${location.origin}/h/\${code}?co=\${tok}\`;
        const qr = h('div', {});
        coBox.append(h('p', { style: 'word-break:break-all;font-weight:700', text: url }), qr,
          h('div', { class: 'row' },
            h('button', { class: 'btn ghost', type: 'button', text: '📋 Copier le lien', onclick: async () => { try { await navigator.clipboard.writeText(url); toast('Lien copié ✔'); } catch (_) { prompt('Lien :', url); } } }),
            h('button', { class: 'btn red', type: 'button', text: 'Révoquer', onclick: async () => { await act('revoke'); showCo(''); } })));
        renderQR(qr, url, 150);
      };
      body.append(sec('🤝 Co-animateur', h('p', { style: 'color:var(--text2);margin-bottom:6px', text: 'Une autre personne peut tirer les boules et gérer pause et messages depuis son téléphone (sans pouvoir terminer la partie ni changer les réglages).' }),
        coBox, h('button', { class: 'btn', type: 'button', text: '🔗 Créer / renouveler le lien', onclick: async () => { const r = await act('cohost'); if (r) showCo(r.coToken); } })));
      api(\`/api/games/\${code}/host/role\`, { hostToken: token }).then((r) => showCo(r.coToken)).catch(() => {});

      body.append(sec('📄 Récapitulatif et historique',
        h('div', { class: 'row' },
          h('button', { class: 'btn ghost', type: 'button', text: '📄 Bilan de la soirée (PDF / CSV)', onclick: async () => { try { openRecap(await api(\`/api/games/\${code}/host/recap\`, { hostToken: token })); } catch (e) { toast(errText(e)); } } }),
          h('button', { class: 'btn ghost', type: 'button', text: '📜 Mes parties', onclick: openHistory }),
          h('button', { class: 'btn ghost', type: 'button', text: '📊 Tableau de bord', onclick: openDashboard }))));
    } else {
      body.append(sec('📄 Récapitulatif', h('button', { class: 'btn ghost', type: 'button', text: '📄 Récap de cette partie', onclick: async () => { try { openRecap(await api(\`/api/games/\${code}/host/recap\`, { hostToken: token })); } catch (e) { toast(errText(e)); } } })));
    }
    toolsMore(body, sec, isHost);
    const ib = installButton();
    if (ib) body.append(sec('📲 Appli', ib));
    modal('🧰 Outils', body);
  }

  /* ---------------- CONFIGURATION ---------------- */
  let mode = 'online';
  let program = ['QUINE', 'DOUBLE QUINE', 'CARTON PLEIN'];
  let prizes = ['', '', ''];
  const PHASE_OPTS = ['QUINE', 'DOUBLE QUINE', 'CARTON PLEIN'];

  function renderProgram() {
    const box = $('#programList');
    box.innerHTML = '';
    program.forEach((p, i) => {
      const sel = h('select', { onchange: (e) => { program[i] = e.target.value; } },
        PHASE_OPTS.map((o) => h('option', { value: o, selected: o === p, text: o })));
      const lot = h('input', { type: 'text', maxlength: 60, placeholder: '🎁 Lot (facultatif)', value: prizes[i] || '', oninput: (e) => { prizes[i] = e.target.value; } });
      box.append(h('div', { class: 'row', style: 'margin-bottom:6px;flex-wrap:wrap' },
        h('span', { class: 'badge', style: 'flex:none;width:34px;text-align:center', text: String(i + 1) }), sel, lot,
        h('button', { class: 'btn ghost small', style: 'flex:none', type: 'button', text: '✕', onclick: () => { if (program.length > 1) { program.splice(i, 1); prizes.splice(i, 1); renderProgram(); } } })));
    });
  }
  document.querySelectorAll('.mode-opt').forEach((el) => el.addEventListener('click', () => {
    mode = el.dataset.mode;
    document.querySelectorAll('.mode-opt').forEach((o) => o.classList.toggle('sel', o === el));
    $('#cppField').classList.toggle('hidden', mode === 'reel');
    $('#customField').classList.toggle('hidden', mode === 'reel');
    $('#checkField').classList.toggle('hidden', mode === 'reel');
    $('#serieField').classList.toggle('hidden', mode !== 'reel');
  }));
  $('#addPhase').addEventListener('click', () => { if (program.length < 12) { program.push('QUINE'); prizes.push(''); renderProgram(); } });
  $('#presetClassic').addEventListener('click', () => { program = ['QUINE', 'DOUBLE QUINE', 'CARTON PLEIN']; prizes = ['', '', '']; renderProgram(); });
  $('#themeSetupBtn').addEventListener('click', () => openTheme(draftTheme, async (th) => {
    draftTheme = th;
    if (account) { account = await api('/api/account/theme', { method: 'POST', body: th }); }
    else { try { localStorage.setItem('loto:draftTheme', JSON.stringify(th)); } catch (_) { /* trop gros */ } }
  }));
  $('#histBtn').addEventListener('click', openHistory);
  $('#dashBtn').addEventListener('click', openDashboard);
  $('#createBtn').addEventListener('click', async () => {
    $('#setupErr').textContent = '';
    try {
      const r = await api('/api/games', {
        method: 'POST',
        body: { mode, program, prizes, serie: $('#serie').value, theme: { name: draftTheme.name, c1: draftTheme.c1, c2: draftTheme.c2 },
          maxCartons: Number($('#cpp').value), allowCustom: $('#allowCustom').checked, checkMarks: $('#checkMarks').checked, suspense: Number($('#suspense').value), autoInterval: Number($('#auto').value) },
      });
      if (!account && draftTheme.logo) { try { await api(\`/api/games/\${r.code}/host/theme\`, { method: 'POST', hostToken: r.hostToken, body: draftTheme }); } catch (_) { /* logo ignoré */ } }
      sess = { code: r.code, token: r.hostToken };
      localStorage.setItem('loto:host', JSON.stringify(sess));
      history.replaceState(null, '', '/h/' + r.code);
      openConsole();
    } catch (e) {
      $('#setupErr').textContent = 'Impossible de créer la partie (' + e.message + ')';
    }
  });

  /* ---------------- CONSOLE ---------------- */
  async function openConsole() {
    code = sess.code; token = sess.token;
    try { role = (await api(\`/api/games/\${code}/host/role\`, { hostToken: token })).role; }
    catch (_) { toast('Accès refusé : lien révoqué ?'); if (sess.co) localStorage.removeItem('loto:cohost:' + code); else localStorage.removeItem('loto:host'); return showSetup(); }
    setupView.classList.add('hidden');
    consoleView.classList.remove('hidden');
    const co = role === 'co';
    ['endBtn', 'newBtn'].forEach((id) => $('#' + id).classList.toggle('hidden', co));
    $('#autoSel').disabled = co;
    $('#codeBig').textContent = code;
    $('#screenLink').href = screenUrl(code);
    board = makeBoard($('#board'));
    if (es) es.close();
    es = connectSSE(\`/api/games/\${code}/events?role=host\`, onState, (ok) => {
      $('#connDot').classList.toggle('on', ok);
      $('#connTxt').textContent = ok ? (co ? 'connecté · co-animateur' : 'connecté') : 'reconnexion…';
    });
  }
  function showSetup() { consoleView.classList.add('hidden'); setupView.classList.remove('hidden'); }

  $('#startBtn').addEventListener('click', () => act('start'));
  $('#drawBtn').addEventListener('click', () => act('draw'));
  $('#undoBtn').addEventListener('click', () => act('undo'));
  $('#announceBtn').addEventListener('click', () => act('announce'));
  $('#verifyBtn').addEventListener('click', () => { if (S) openVerify(); });
  $('#toolsBtn').addEventListener('click', () => { if (S) openTools(); });
  $('#nextBtn').addEventListener('click', () => {
    if (S.state === 'running' && !confirm('Passer à la phase suivante sans gagnant ?')) return;
    act('next');
  });
  $('#endBtn').addEventListener('click', () => { if (confirm('Terminer la partie pour tout le monde ?')) act('end'); });
  $('#newBtn').addEventListener('click', () => {
    if (!confirm('Quitter cette partie et en créer une nouvelle ?')) return;
    localStorage.removeItem('loto:host');
    location.href = '/host.html';
  });
  $('#autoSel').addEventListener('change', (e) => act('settings', { autoInterval: Number(e.target.value) }));
  $('#voiceBtn').addEventListener('click', () => { Voice.toggle(); renderVoice(); });
  $('#copyBtn').addEventListener('click', async () => {
    try { await navigator.clipboard.writeText(playUrl(code)); toast('Lien copié ✔'); } catch (_) { prompt('Lien :', playUrl(code)); }
  });
  function renderVoice() {
    $('#voiceBtn').textContent = Voice.enabled ? '🔊 Voix : activée' : '🔇 Voix : désactivée';
    if (!Voice.supported) $('#voiceBtn').classList.add('hidden');
  }
  const fmtT = (ms) => { const t = Math.max(0, Math.ceil(ms / 1000)); return Math.floor(t / 60) + ':' + String(t % 60).padStart(2, '0'); };

  function renderBars(s) {
    const box = $('#statusBars'); box.innerHTML = '';
    if (s.paused) {
      const left = s.paused.until ? ' · ' + fmtT(s.paused.until - (Date.now() + (s.now - Date.now()))) : '';
      box.append(h('div', { class: 'status-bar pause' }, h('span', { text: '⏸ ' + s.paused.msg + left }), h('button', { class: 'btn small green', text: '▶ Reprendre', onclick: () => act('resume') })));
    }
    if (s.banner) box.append(h('div', { class: 'status-bar banner' }, h('span', { text: '📢 ' + s.banner }), h('button', { class: 'btn small ghost', text: 'Effacer', onclick: () => act('banner', { text: '' }) })));
  }
  setInterval(() => { if (S && S.paused && S.paused.until) renderBars(S); }, 1000);

  let srvOff = 0;
  setInterval(() => {
    const el = $('#autoCount'); if (!el) return;
    if (!S || !S.autoAt || S.state !== 'running' || S.paused || S.drawing) { el.textContent = S && S.auto && S.state === 'running' ? (S.paused ? '⏸ tirage auto en pause' : '') : ''; return; }
    el.textContent = \`⏱ prochaine boule dans \${Math.max(0, Math.ceil((S.autoAt - (Date.now() + srvOff)) / 1000))} s\`;
  }, 250);

  function onState(s) {
    const prev = S;
    S = s; srvOff = s.now - Date.now();
    const phase = s.program[s.phaseIdx];
    const online = s.mode === 'online';
    const co = role === 'co';
    Voice.style = s.voiceStyle || 'vivant';
    applyTheme(s.theme, code);
    renderBars(s);

    $('#modeBadge').textContent = online ? '📱 EN LIGNE' : '🎟️ EN RÉEL';
    $('#papLink').href = '/cartons.html?serie=' + encodeURIComponent(s.serie);
    $('#verifyBtn').classList.toggle('hidden', online && false);

    // étapes
    const steps = $('#steps');
    steps.innerHTML = '';
    s.program.forEach((p, i) => steps.append(h('div', { class: 'step' + (i === s.phaseIdx && s.state !== 'ended' ? ' active' : '') + (i < s.phaseIdx || s.state === 'ended' ? ' done' : '') },
      \`PARTIE \${i + 1} · \${p}\` + (s.prizes && s.prizes[i] ? ' · 🎁 ' + s.prizes[i] : ''))));

    // boutons
    $('#startBtn').classList.toggle('hidden', s.state !== 'lobby');
    $('#nextBtn').classList.toggle('hidden', s.state === 'lobby' || s.state === 'ended');
    $('#nextBtn').classList.toggle('green', true);
    $('#announceBtn').classList.toggle('hidden', online || s.state !== 'running');
    $('#undoBtn').disabled = !(s.state === 'running' && !s.drawing && s.drawn.length > 0);
    $('#drawBtn').disabled = !(s.state === 'running' && !s.drawing && !s.paused && s.drawn.length < 90);
    $('#drawBtn').textContent = s.drawing ? '🌀 ...' : (s.paused && s.state === 'running' ? '⏸ En pause' : '🎲 TIRER');
    if (s.state === 'lobby') $('#drawBtn').textContent = '⏳ En attente du départ';
    if (s.state === 'won') $('#drawBtn').textContent = '🏆 Gagnant !';
    if (s.state === 'ended') $('#drawBtn').textContent = '🏁 Terminé';
    if (document.activeElement !== $('#autoSel')) $('#autoSel').value = String(s.auto);
    if (![...$('#autoSel').options].some((o) => o.value === String(s.auto))) {
      $('#autoSel').append(h('option', { value: s.auto, text: s.auto + ' s' })); $('#autoSel').value = String(s.auto);
    }

    // cage + grille
    const cage = $('#cage'), ball = $('#cageBall');
    cage.classList.toggle('spinning', s.drawing);
    const last = s.drawn[s.drawn.length - 1];
    if (s.drawing) ball.textContent = '';
    else ball.textContent = last || '--';
    if (!s.drawing && prev && prev.seq !== s.seq && last) {
      ball.classList.remove('pop'); void ball.offsetWidth; ball.classList.add('pop');
    }
    board.update(s.drawn);
    $('#count').textContent = s.drawn.length;
    const l3 = $('#last3'); l3.innerHTML = '';
    [1, 2, 3].forEach((k) => { const n = s.drawn[s.drawn.length - k]; l3.append(h('div', { class: 'h-ball' + (n ? '' : ' empty'), text: n || '-' })); });

    // voix à chaque nouveau tirage
    if (lastSeq !== null && s.seq !== lastSeq && last && !s.drawing && s.state !== 'lobby' && prev && s.drawn.length > prev.drawn.length) Voice.number(last);
    lastSeq = s.seq;

    // bandeau gagnant / fin
    const wb = $('#winBanner');
    const prize = s.prizes && s.prizes[s.phaseIdx];
    if (s.state === 'won') {
      wb.classList.remove('hidden'); wb.innerHTML = '';
      if (s.winners.length) {
        wb.append(h('b', { text: \`🎉 \${phase} !\${prize ? ' · 🎁 ' + prize : ''}\` }), ...winnersChips(s.winners));
        wb.append(h('div', { text: 'Vérifié automatiquement · clique « Phase suivante » pour continuer' }));
      } else {
        wb.append(h('b', { text: \`🎉 \${phase} annoncée !\${prize ? ' · 🎁 ' + prize : ''}\` }), h('div', { text: 'Vérifie le carton (bouton « Vérifier un carton »), puis clique « Phase suivante »' }));
      }
    } else if (s.state === 'ended') {
      wb.classList.remove('hidden'); wb.innerHTML = '';
      wb.append(h('b', { text: '🏁 Partie terminée' }));
      s.results.forEach((r) => wb.append(h('div', {}, \`\${r.phase}\${r.prize ? ' · 🎁 ' + r.prize : ''} : \`, r.winners.length ? winnersChips(r.winners) : 'gagnant annoncé en salle')));
      if (!co) wb.append(h('button', { class: 'btn small green', style: 'margin:8px 8px 0 0', text: '🔁 Nouvelle partie, mêmes joueurs', onclick: openRematch }));
      wb.append(h('button', { class: 'btn small ghost', style: 'margin-top:8px', text: '📄 Récap imprimable', onclick: async () => { try { openRecap(await api(\`/api/games/\${code}/host/recap\`, { hostToken: token })); } catch (e) { toast(errText(e)); } } }));
    } else wb.classList.add('hidden');

    // QR + lien
    if (!qrDone) {
      renderQR($('#qr'), playUrl(code), 150);
      qrDone = true;
    }
    $('#qrLabel').textContent = online ? 'Les joueurs scannent pour jouer' : 'Suivre depuis son téléphone';

    // joueurs
    $('#playersBlock').classList.toggle('hidden', !online);
    if (online) {
      const on = s.players.filter((p) => p.online).length;
      const totalC = s.players.reduce((a, p) => a + p.cartons, 0);
      $('#playersTitle').textContent = \`Joueurs · \${on} connecté\${on > 1 ? 's' : ''} / \${s.players.length} inscrit\${s.players.length > 1 ? 's' : ''} · \${totalC} cartons en jeu\`;
      const list = $('#players'); list.innerHTML = '';
      if (!s.players.length) list.append(h('div', { style: 'color:var(--text2);padding:8px', text: 'Personne pour l\\'instant… montre le QR code !' }));
      s.players.forEach((p) => list.append(h('div', { class: 'player click' + (p.online ? '' : ' off'), title: 'Voir ses cartons', onclick: () => openPlayer(p.pid) },
        h('span', { class: 'dot' + (p.online ? ' on' : '') }), h('span', { class: 'av', text: p.avatar }),
        h('span', { class: 'nm', title: (p.badges || []).map((k) => BADGES[k][1]).join(' · '), text: p.pseudo + (p.waiting ? ' (attend)' : '') + (p.badges && p.badges.length ? ' ' + badgeStr(p.badges) : '') + (p.team ? ' · ' + p.team : '') }),
        h('span', { class: 'go', text: p.waiting ? \`\${p.planned} 🎟️\` : \`\${p.cartons} 🎟️\` + (p.toGo != null ? \` · à \${p.toGo}\` : '') + (p.errors ? \` · ⚠️\${p.errors}\` : '') }),
        co ? null : h('button', { class: 'x', title: 'Retirer', text: '✕', onclick: (e) => { e.stopPropagation(); if (confirm('Retirer ' + p.pseudo + ' ?')) act('kick', { pid: p.pid }); } }))));
    }
    renderVoice();
    refreshView();
  }

  /* ---------------- CARTONS D'UN JOUEUR (suivi anti-triche) ---------------- */
  let viewPid = null, viewData = null;
  async function loadView() {
    try { viewData = await api(\`/api/games/\${code}/host/cartons?pid=\${viewPid}\`, { hostToken: token }); } catch (_) { viewData = null; }
  }
  async function openPlayer(pid) {
    viewPid = pid; await loadView();
    if (!viewData) { viewPid = null; return; }
    $('#pModal').classList.remove('hidden'); renderView();
  }
  function closeView() { viewPid = null; viewData = null; $('#pModal').classList.add('hidden'); }
  $('#pClose').addEventListener('click', closeView);
  function refreshView() {
    if (!viewPid) return;
    const pl = S.players.find((p) => p.pid === viewPid);
    if (!pl) return closeView();
    if (!viewData || viewData.manche !== S.manche || viewData.cartons.length !== pl.cartons) loadView().then(renderView); else renderView();
  }
  function renderView() {
    if (!viewPid || !viewData) return;
    const set = new Set(S.drawn);
    const phase = S.program[S.phaseIdx];
    const need = { 'QUINE': 1, 'DOUBLE QUINE': 2, 'CARTON PLEIN': 3 }[phase] || 1;
    const info = viewData.cartons.map((c, i) => {
      const m = c.map((r) => r.filter((n) => !set.has(n)).length);
      const sorted = [...m].sort((a, b) => a - b);
      let miss = 0; for (let k = 0; k < need; k++) miss += sorted[k];
      return { c, i, m, miss };
    }).sort((a, b) => a.miss - b.miss || a.i - b.i);
    const n = viewData.cartons.length;
    $('#pHead').innerHTML = '';
    $('#pHead').append(chip({ avatar: viewData.avatar, pseudo: viewData.pseudo }),
      h('div', { style: 'margin-top:6px;color:var(--text2)' }, \`\${n} carton\${n > 1 ? 's' : ''} · \${viewData.customCount} choisi\${viewData.customCount > 1 ? 's' : ''} par le joueur · triés du plus proche de la \${phase}\`));
    const box = $('#pCartons'); box.innerHTML = '';
    if (!n) box.append(h('div', { class: 'waiting', text: 'Ce joueur attend la prochaine manche pour recevoir ses cartons.' }));
    info.forEach(({ c, i, m, miss }) => box.append(h('div', { class: 'carton' },
      h('div', { class: 'carton-h' }, h('span', { text: \`CARTON \${i + 1} \${i < viewData.customCount ? '✍️' : '🎲'}\` }), h('span', { text: miss === 0 ? '✔ complet' : \`reste \${miss}\` })),
      c.map((r, ri) => h('div', { class: 'c-row' + (m[ri] === 0 ? ' full' : '') }, r.map((num) => h('div', { class: 'c-num ro' + (set.has(num) ? ' marked' : ''), text: String(num) })))))));
  }

  document.addEventListener('keydown', (e) => {
    if (!S || consoleView.classList.contains('hidden') || e.ctrlKey || e.metaKey || e.altKey) return;
    if (['INPUT', 'SELECT', 'TEXTAREA'].includes(e.target.tagName) || document.querySelector('.overlay.modal')) return;
    const k = e.key.toLowerCase();
    const run = (fn) => { e.preventDefault(); if (document.activeElement && document.activeElement.blur) document.activeElement.blur(); fn(); };
    if (k === ' ') run(() => { if (!$('#drawBtn').disabled) act('draw'); });
    else if (k === 'a') run(() => { if (role !== 'co') act('settings', { autoInterval: S.auto ? 0 : 8 }).then(() => toast(S.auto ? 'Tirage auto : 8 s' : 'Tirage auto coupé')); });
    else if (k === 'p') run(() => (S.paused ? act('resume') : act('pause', { msg: 'Pause', minutes: 0 })));
    else if (k === 'u') run(() => { if (!$('#undoBtn').disabled) act('undo'); });
    else if (k === 'n') run(() => { if (!$('#nextBtn').classList.contains('hidden')) $('#nextBtn').click(); });
    else if (k === 'v') run(openVerify);
    else if (k === 'o') run(openTools);
  });

  /* ---------------- DÉMARRAGE ---------------- */
  (async function init() {
    try { cfg = await api('/api/config'); } catch (_) { cfg = {}; }
    await loadAccount();
    if (account) draftTheme = { ...account.theme, logo: account.logo };
    renderAcctBar();
    renderProgram();
    renderVoice();
    applyTheme(draftTheme, null, draftTheme.logo || '');
    { const ib = installButton(); if (ib) $('#installHost').append(ib); }

    const wanted = getCode();
    const coParam = new URLSearchParams(location.search).get('co');
    if (coParam && wanted) { localStorage.setItem('loto:cohost:' + wanted, coParam); history.replaceState(null, '', '/h/' + wanted); }
    const hs = readJSON('loto:host');
    const ct = wanted && localStorage.getItem('loto:cohost:' + wanted);
    if (wanted && ct && (coParam || !hs || hs.code !== wanted)) sess = { code: wanted, token: ct, co: true };
    else if (hs && (!wanted || wanted === hs.code)) sess = hs;
    if (sess) {
      try { await api('/api/games/' + sess.code); await openConsole(); return; }
      catch (_) { if (sess.co) localStorage.removeItem('loto:cohost:' + sess.code); else localStorage.removeItem('loto:host'); sess = null; }
    }
    setupView.classList.remove('hidden');
  })();
})();
`,
  },
  '/js/screen.js': {
    type: 'text/javascript; charset=utf-8',
    body: `(function () {
  const { $, h, api, getCode, playUrl, connectSSE, renderQR, makeBoard, Voice, Sound, applyTheme, confetti, Music, A11y } = Loto;
  const code = getCode();

  if (!code) {
    document.body.innerHTML = '';
    document.body.append(h('div', { class: 'page' }, h('div', { class: 'card' },
      h('h2', { text: 'Code de la partie ?' }),
      h('form', { onsubmit: (e) => { e.preventDefault(); location.href = '/s/' + e.target.c.value.trim().toUpperCase(); } },
        h('input', { type: 'text', name: 'c', placeholder: 'CODE', style: 'margin:12px 0;text-align:center;font-size:1.6rem' }),
        h('button', { class: 'btn big', text: 'AFFICHER' })))));
    return;
  }

  const board = makeBoard($('#board'));
  const overlay = $('#overlay');
  let S = null, lastSeq = null, lastLen = 0, wasDrawing = false, overlayKey = '', celebrated = '', hypeKey = '', pauseKey = '', qrBuilt = false, offset = 0;
  let muted = localStorage.getItem('loto:mute') === '1';

  A11y.apply();
  $('#a11yBtn').style.opacity = A11y.on ? 1 : .55;
  $('#a11yBtn').addEventListener('click', () => { A11y.set(!A11y.on); $('#a11yBtn').style.opacity = A11y.on ? 1 : .55; renderVoiceBtn(); });
  A11y.repeat(() => S && S.drawn[S.drawn.length - 1], 15);
  $('#code').textContent = code;
  $('#joinUrl').textContent = playUrl(code).replace(/^https?:\\/\\//, '');

  function renderVoiceBtn() { $('#voiceBtn').textContent = Voice.enabled ? '🔊' : '🔇'; $('#voiceBtn').style.opacity = Voice.enabled ? 1 : .55; }
  $('#voiceBtn').addEventListener('click', () => { Voice.toggle(); renderVoiceBtn(); });
  renderVoiceBtn();
  if (!Voice.supported) $('#voiceBtn').classList.add('hidden');
  function renderSoundBtn() { $('#soundBtn').style.opacity = muted ? .35 : 1; $('#soundBtn').textContent = muted ? '🔕' : '🎵'; }
  $('#soundBtn').addEventListener('click', () => { muted = !muted; localStorage.setItem('loto:mute', muted ? '1' : '0'); Sound.enabled = !muted && !(S && S.sound === false); renderSoundBtn(); if (!muted) Sound.play('ball'); });
  renderSoundBtn();

  function setOverlay(key, build) {
    if (!key) { overlay.classList.add('hidden'); overlayKey = ''; overlay.innerHTML = ''; return; }
    overlay.classList.remove('hidden');
    if (key === overlayKey) return;
    overlayKey = key;
    overlay.innerHTML = '';
    build(overlay);
  }

  // Mur des gagnants : avatars en grand, un par joueur
  function wall(winners, prize) {
    const by = new Map();
    winners.forEach((w) => { const e = by.get(w.pid) || { ...w, cartons: [] }; e.cartons.push(w.carton); by.set(w.pid, e); });
    const list = [...by.values()];
    const box = h('div', { class: 'wall' + (list.length > 4 ? ' many' : '') + (list.length > 9 ? ' lots' : '') });
    list.slice(0, 16).forEach((w, i) => box.append(h('div', { class: 'wcard', style: \`animation-delay:\${i * 0.18}s\` },
      h('div', { class: 'wav', text: w.avatar }),
      h('div', { class: 'wname', text: w.pseudo }),
      h('div', { class: 'wsub', text: w.cartons.length > 1 ? \`cartons \${w.cartons.join(', ')}\` : \`carton \${w.cartons[0]}\` }),
      w.team ? h('div', { class: 'wsub', text: '🏅 ' + w.team }) : null,
      prize ? h('div', { class: 'wprize', text: '🎁 ' + prize }) : null)));
    if (list.length > 16) box.append(h('div', { class: 'orb', text: \`+ \${list.length - 16} autres gagnants\` }));
    return box;
  }
  const names = (ws) => [...new Set(ws.map((w) => w.pseudo))].join(', ');
  const fmt = (ms) => { const t = Math.max(0, Math.ceil(ms / 1000)); return Math.floor(t / 60) + ':' + String(t % 60).padStart(2, '0'); };
  const remaining = (until) => until - (Date.now() + offset);

  function onState(s) {
    const first = S === null;
    S = s;
    offset = s.now - Date.now();
    const online = s.mode === 'online';
    const phase = s.program[s.phaseIdx];
    const prize = s.prizes && s.prizes[s.phaseIdx];
    const last = s.drawn[s.drawn.length - 1];
    Voice.style = s.voiceStyle || 'vivant';
    Sound.enabled = s.sound !== false && !muted;
    applyTheme(s.theme, code);

    $('#phase').textContent = s.state === 'lobby' ? 'EN ATTENTE…' : s.state === 'ended' ? 'FIN DE PARTIE' : phase;
    const pz = $('#prize');
    pz.classList.toggle('hidden', !prize || s.state === 'ended');
    pz.textContent = prize ? '🎁 ' + prize : '';
    $('#count').textContent = s.drawn.length;
    $('#joinLabel').textContent = online ? '📱 Rejoins la partie' : '📱 Suis la partie sur ton téléphone';

    // bandeau d'annonces
    const rb = $('#ribbon');
    rb.textContent = s.banner || '';
    rb.classList.toggle('hidden', !s.banner);
    document.body.classList.toggle('has-ribbon', !!s.banner);

    // cage + sons + voix
    $('#cage').classList.toggle('spinning', s.drawing);
    const ball = $('#ball');
    ball.textContent = s.drawing ? '' : (last || '--');
    if (!first && s.drawing && !wasDrawing) Sound.play('draw');
    if (!first && s.seq !== lastSeq && !s.drawing && last && s.drawn.length > lastLen) {
      ball.classList.remove('pop'); void ball.offsetWidth; ball.classList.add('pop');
      if (s.state !== 'lobby') { Sound.play('ball'); Voice.number(last); }
    } else if (lastSeq !== null && s.seq !== lastSeq && !s.drawing) {
      ball.classList.remove('pop'); void ball.offsetWidth; ball.classList.add('pop');
    }
    lastSeq = s.seq; lastLen = s.drawn.length; wasDrawing = s.drawing;

    board.update(s.drawn);
    const lb = $('#lastBalls'); lb.innerHTML = '';
    for (let k = 2; k <= 6; k++) { const n = s.drawn[s.drawn.length - k]; lb.append(h('div', { class: 'h-ball' + (n ? '' : ' empty'), text: n || '-' })); }

    // suspense anonyme : personne n'est nommé
    const hy = $('#hype');
    const dz = online && s.state === 'running' && !s.paused && !s.drawing && s.danger && s.danger.length ? s.danger : [];
    const hot = online && s.state === 'running' && !s.paused && !s.drawing && (dz.length || (s.closest !== null && s.closest <= 2));
    hy.classList.toggle('hidden', !hot);
    if (hot) {
      const wait = (d) => \`\${d.count} joueur\${d.count > 1 ? 's attendent' : ' attend'} le \${d.n}\`;
      let txt, one = false;
      if (dz.length) { one = true; txt = '🔥 ' + dz.map(wait).join(' · ') + ' !'; }
      else txt = \`👀 \${s.closestCount > 1 ? s.closestCount + ' joueurs sont' : 'Un joueur est'} à 2 numéros de la \${phase}…\`;
      hy.textContent = txt;
      hy.classList.toggle('hot', one);
      const key = s.seq + ':' + (dz.length ? dz.map((d) => d.n + 'x' + d.count).join(',') : 'c' + s.closest);
      if (one && hypeKey !== key && !first) { hypeKey = key; Sound.play('hype'); Voice.hype(\`Attention ! \${wait(dz[0])} !\`); }
    }
    renderTeamBoard(s);

    // musique d'attente (pauses et avant le départ), tombola, boule chance
    const wantMusic = s.music !== 'off' && Sound.enabled && (s.paused || s.state === 'lobby') && s.state !== 'ended';
    if (wantMusic) Music.start(s.music, s.musicUrl); else Music.stop();
    if (s.tombola) { if (tombolaSeen !== null && s.tombola.id !== tombolaSeen) showTombola(s.tombola); tombolaSeen = s.tombola.id; }
    else { tombolaSeen = tombolaSeen === null ? '' : ''; tombolaTimers.forEach(clearTimeout); $('#tombolaBox').classList.add('hidden'); }
    if (s.luckyHit) { if (luckySeen !== null && s.luckyHit.id !== luckySeen) showLucky(s.luckyHit); luckySeen = s.luckyHit.id; }
    else { luckySeen = ''; }

    // QR (petit, à droite)
    if (!qrBuilt) { renderQR($('#qr'), playUrl(code), 150); qrBuilt = true; }

    // joueurs
    const pl = $('#players'); pl.innerHTML = '';
    $('#playersTitle').textContent = online ? \`\${s.players.filter((p) => p.online).length} joueur(s) connecté(s)\` : '';
    if (online) s.players.slice(0, 80).forEach((p) => pl.append(h('span', { class: 'chip' + (p.online ? '' : ' off') }, h('span', { class: 'av', text: p.avatar }), p.pseudo)));

    // écrans plein cadre
    if (s.state === 'ended') {
      setOverlay('ended-' + s.results.length + '-' + s.partie, (o) => {
        o.append(h('h1', { text: '🏁 MERCI À TOUS !' }));
        const list = h('div', { class: 'results-list' });
        s.results.forEach((r) => list.append(h('div', {}, \`\${r.phase}\${r.prize ? ' · 🎁 ' + r.prize : ''} : \`,
          r.winners.length ? [...new Map(r.winners.map((w) => [w.pid, w])).values()].map((w) => h('span', { class: 'chip' }, h('span', { class: 'av', text: w.avatar }), w.pseudo)) : '🎟️')));
        o.append(list);
        const st = s.stats;
        if (st) {
          const facts = [
            st.players ? \`\${st.players} joueur\${st.players > 1 ? 's' : ''} · \${st.cartons} cartons\` : '',
            \`\${st.drawn} numéros tirés\${st.parties > 1 ? ' en ' + st.parties + ' parties' : ''}\`,
            st.fastest ? \`⚡ Gain le plus rapide : \${st.fastest.phase} au \${st.fastest.atDraw}ᵉ numéro\${st.fastest.pseudo ? ' (' + st.fastest.pseudo + ')' : ''}\` : '',
            st.near ? \`😅 Le plus souvent à 1 numéro : \${st.near.avatar} \${st.near.pseudo} (\${st.near.n} fois)\` : '',
            topTeam(s) ? \`🏅 Table gagnante : \${topTeam(s).name} (\${topTeam(s).points} pts)\` : '',
            s.players.find((p) => (p.badges || []).includes('first')) ? \`🥇 Premier gagnant de la soirée : \${s.players.find((p) => (p.badges || []).includes('first')).avatar} \${s.players.find((p) => (p.badges || []).includes('first')).pseudo}\` : '',
            s.players.filter((p) => (p.badges || []).includes('loyal')).length ? \`⭐ \${s.players.filter((p) => (p.badges || []).includes('loyal')).length} joueur(s) fidèle(s) depuis la première partie\` : '',
          ].filter(Boolean);
          o.append(h('div', { class: 'facts' }, facts.map((f) => h('div', { text: f }))));
        }
        confetti(100);
      });
    } else if (s.state === 'won') {
      const key = 'won-' + s.results.length;
      setOverlay(key, (o) => {
        o.append(h('h1', { text: \`🎉 \${phase} !\` }));
        if (s.winners.length) o.append(wall(s.winners, prize));
        else {
          o.append(h('div', { class: 'orb', style: 'font-size:2rem', text: 'Vérification du carton…' }));
          if (prize) o.append(h('div', { class: 'wprize', style: 'font-size:2rem', text: '🎁 ' + prize }));
        }
        if (celebrated !== key) {
          celebrated = key; confetti(120); Sound.play('win');
          if (!first) Voice.winner(s.winners.length ? \`\${phase} ! Bravo \${names(s.winners)} !\` : \`\${phase} ! On vérifie le carton.\`);
        }
      });
    } else if (s.paused) {
      const pk = 'pause-' + s.paused.msg + '-' + s.paused.until;
      setOverlay(pk, (o) => {
        o.append(h('h1', { text: '⏸ ' + s.paused.msg }), h('div', { class: 'big-timer', id: 'pauseTime' }));
        if (pauseKey !== pk) { pauseKey = pk; Sound.play('pause'); if (!first) Voice.speak(s.paused.msg); }
      });
      tickPause();
    } else if (s.state === 'lobby') {
      setOverlay('lobby', (o) => {
        o.append(h('h1', { text: online ? 'REJOINS LA PARTIE !' : 'LOTO !' }),
          h('div', { class: 's-lobby-qr', id: 'bigQr' }),
          h('div', { class: 'code-big', style: 'font-size:3rem', text: code }),
          h('div', { class: 'orb', style: 'color:var(--text2);font-size:1.2rem', text: playUrl(code).replace(/^https?:\\/\\//, '') }),
          h('div', { class: 'avatar-wall', id: 'lobbyPlayers', style: 'justify-content:center;max-width:90vw;max-height:25vh' }));
        renderQR($('#bigQr', o), playUrl(code), Math.min(300, Math.floor(innerHeight * 0.38)));
      });
      const lp = $('#lobbyPlayers');
      if (lp) { lp.innerHTML = ''; if (online) s.players.slice(0, 60).forEach((p) => lp.append(h('span', { class: 'chip' }, h('span', { class: 'av', text: p.avatar }), p.pseudo))); }
      if (online && lp && !s.players.length) lp.append(h('span', { class: 'orb', style: 'color:var(--text2)', text: 'Scanne le QR code avec ton téléphone' }));
    } else {
      setOverlay(null);
    }
  }

  const topTeam = (s) => (s.teams && s.teams.scores.length && s.teams.scores[0].points > 0 ? s.teams.scores[0] : null);
  function renderTeamBoard(s) {
    const box = $('#teamBoard');
    box.classList.toggle('hidden', !s.teams);
    if (!s.teams) { box.dataset.k = ''; return; }
    const k = JSON.stringify(s.teams.scores); if (box.dataset.k === k) return; box.dataset.k = k;
    box.innerHTML = ''; box.append(h('div', { class: 'tiny', text: '🏅 Classement des tables' }));
    s.teams.scores.slice(0, 8).forEach((t, i) => box.append(h('div', { class: 'team-row' }, h('span', { class: 'rk', text: String(i + 1) }), h('b', { text: t.name }), h('span', { class: 'pts', text: \`\${t.points} pts\` }))));
  }
  function tickAuto() {
    const el = $('#autoTimer');
    if (!S || !S.autoAt || S.state !== 'running' || S.paused || S.drawing) { el.classList.add('hidden'); return; }
    const sec = Math.max(0, Math.ceil((S.autoAt - (Date.now() + offset)) / 1000));
    el.classList.remove('hidden'); el.textContent = \`⏱ Prochaine boule dans \${sec} s\`;
  }
  setInterval(tickAuto, 250);
  function floatEmoji(r) {
    const box = $('#reacts');
    if (box.children.length > 40) return;
    const el = h('span', { class: 'float-emoji', text: r.e, style: \`left:\${5 + Math.random() * 90}%;animation-duration:\${3 + Math.random() * 2}s\` });
    box.append(el); setTimeout(() => el.remove(), 5200);
  }
  let tombolaSeen = null, luckySeen = null, tombolaTimers = [], luckyTimer = null;
  function showTombola(t) {
    const box = $('#tombolaBox'); box.innerHTML = ''; box.classList.remove('hidden');
    tombolaTimers.forEach(clearTimeout); tombolaTimers = [];
    const name = h('div', { class: 'big-name', text: '…' });
    const extra = h('div', { class: 'orb', style: 'font-size:clamp(1.2rem,3vw,2.2rem)' });
    box.append(h('h1', { text: '🎁 TOMBOLA' }), t.prize ? h('div', { class: 'wprize', style: 'font-size:clamp(1.4rem,3.5vw,2.6rem)', text: t.prize }) : null, name, extra);
    Sound.play('draw');
    const pool = t.kind === 'player' ? (t.names.length ? t.names : [t.pseudo]) : null;
    const spin = setInterval(() => { name.textContent = pool ? pool[Math.floor(Math.random() * pool.length)] : 'N° ' + String(1 + Math.floor(Math.random() * 9999)).padStart(4, '0'); }, 70);
    tombolaTimers.push(setTimeout(() => {
      clearInterval(spin);
      if (t.kind === 'player') { box.insertBefore(h('div', { class: 'big-av', text: t.avatar }), name); name.textContent = t.pseudo; }
      else { name.textContent = 'N° ' + String(t.num).padStart(4, '0'); extra.textContent = t.buyer ? 'Acheté par ' + t.buyer : t.ref; }
      confetti(120); Sound.play('win');
      Voice.winner(t.kind === 'player' ? \`Tombola ! Bravo \${t.pseudo} !\` : \`Tombola ! Le carton numéro \${t.num} !\`);
    }, 3200));
    tombolaTimers.push(setTimeout(() => box.classList.add('hidden'), 17000));
  }
  function showLucky(l) {
    const box = $('#luckyBox'); box.innerHTML = ''; box.classList.remove('hidden');
    box.append(h('h1', { text: '⭐ BOULE CHANCE !' }), h('div', { class: 'lucky-ball', text: String(l.n) }),
      l.prize ? h('div', { class: 'wprize', style: 'font-size:clamp(1.6rem,4vw,3rem)', text: '🎁 ' + l.prize }) : null,
      h('div', { class: 'orb', style: 'font-size:clamp(1.4rem,3.5vw,2.6rem)', text: l.winner ? \`🍀 \${l.winner.avatar} \${l.winner.pseudo}\` : \`Qui a le \${l.n} sur son carton ? Criez !\` }));
    confetti(100); Sound.play('win');
    Voice.winner(l.winner ? \`Boule chance ! Le \${l.n} ! Bravo \${l.winner.pseudo} !\` : \`Boule chance ! Le \${l.n} ! Qui l'a sur son carton ?\`);
    clearTimeout(luckyTimer); luckyTimer = setTimeout(() => box.classList.add('hidden'), 10000);
  }
  function tickPause() {
    const el = $('#pauseTime');
    if (!el || !S || !S.paused) return;
    el.textContent = S.paused.until ? fmt(remaining(S.paused.until)) : '';
  }
  setInterval(tickPause, 1000);

  api('/api/games/' + code).then(() => {
    connectSSE(\`/api/games/\${code}/events?role=screen\`, onState, (ok) => $('#connBadge').classList.toggle('hidden', ok), { react: floatEmoji });
  }).catch(() => {
    overlay.classList.remove('hidden');
    overlay.append(h('h1', { text: 'Partie introuvable' }), h('p', { class: 'orb', text: 'Le code est faux ou le serveur a redémarré.' }));
  });
})();
`,
  },
  '/js/play.js': {
    type: 'text/javascript; charset=utf-8',
    body: `(function () {
  const { $, h, api, getCode, connectSSE, makeBoard, Voice, toast, confetti, winnersChips, applyTheme, installButton, I18n, A11y, badgeStr, BADGES } = Loto;
  const code = getCode();
  I18n.init(); A11y.apply();
  const views = ['errorView', 'joinView', 'cartonsView', 'gameView', 'specView'];
  const show = (id) => { views.forEach((v) => $('#' + v).classList.toggle('hidden', v !== id)); document.body.classList.toggle('in-game', id === 'gameView' || id === 'specView'); };
  document.querySelectorAll('.langSlot').forEach((el) => el.append(Loto.I18n.makeSelect('lang-in')));
  const fail = (title, msg) => { $('#errTitle').textContent = title; $('#errMsg').textContent = msg; show('errorView'); };

  if (!code) { location.href = '/'; return; }

  const sessKey = 'loto:player:' + code;
  let sess = null;
  try { sess = JSON.parse(localStorage.getItem(sessKey) || 'null'); } catch (_) {}
  let me = null, S = null, es = null, marks = new Set(), cartonEls = [], gameInit = false, board = null;
  const opt = {
    hint: localStorage.getItem('loto:optHint') !== '0',
    auto: localStorage.getItem('loto:optAuto') === '1',
  };
  let wonSeen = '', joinTeams = null;
  const autoOn = (s) => (s.autoMark === 'on' ? true : s.autoMark === 'off' ? false : opt.auto);

  /* ============ INIT ============ */
  (async function init() {
    let info;
    try { info = await api('/api/games/' + code); } catch (_) {
      return fail('Partie introuvable', 'Vérifie le code. Si la partie date un peu, le serveur a peut-être redémarré : demande à l\\'animateur d\\'en créer une nouvelle.');
    }
    applyTheme(info.theme, code); joinTeams = info.teams;
    { const ib = installButton(); if (ib) { $('#installJoin').append(ib.cloneNode(true)); $('#installJoin').firstChild.onclick = ib.onclick; } }
    if (info.mode === 'reel') return startSpectator();
    if (sess) {
      try { me = await api(\`/api/games/\${code}/me?pid=\${sess.pid}&token=\${sess.token}\`); return startGame(); }
      catch (_) { localStorage.removeItem(sessKey); sess = null; }
    }
    if (info.state === 'ended') return fail('Partie terminée', 'Cette partie est finie. Merci d\\'avoir joué !');
    showJoin();
  })();

  /* ============ INSCRIPTION (pseudo + avatar) ============ */
  async function showJoin() {
    show('joinView');
    $('#joinCode').textContent = code;
    $('#pseudo').value = localStorage.getItem('loto:pseudo') || '';
    let avatars = ['🦊', '🐼', '🐯', '🦁'];
    try { avatars = (await api('/api/config')).avatars; } catch (_) {}
    let chosen = localStorage.getItem('loto:avatar');
    if (!avatars.includes(chosen)) chosen = avatars[Math.floor(Math.random() * avatars.length)];
    const grid = $('#avatars'); grid.innerHTML = '';
    avatars.forEach((a) => grid.append(h('div', {
      class: 'avatar-opt' + (a === chosen ? ' sel' : ''), text: a,
      onclick: (e) => { chosen = a; grid.querySelectorAll('.avatar-opt').forEach((x) => x.classList.toggle('sel', x === e.currentTarget)); },
    })));
    const tf = $('#teamField'); tf.classList.toggle('hidden', !joinTeams);
    if (joinTeams) { const ts = $('#teamSel'); ts.innerHTML = ''; ts.append(h('option', { value: '', text: 'Choisis ta table…' }), ...joinTeams.map((n) => h('option', { value: n, text: n }))); ts.value = localStorage.getItem('loto:team:' + code) || ''; }
    const join = async () => {
      const pseudo = $('#pseudo').value.trim();
      $('#joinErr').textContent = '';
      if (!pseudo) { $('#joinErr').textContent = 'Choisis un pseudo !'; return; }
      const team = joinTeams ? $('#teamSel').value : '';
      if (joinTeams && !team) { $('#joinErr').textContent = 'Choisis ta table !'; return; }
      $('#joinBtn').disabled = true;
      try {
        const r = await api(\`/api/games/\${code}/join\`, { method: 'POST', body: { pseudo, avatar: chosen, team } });
        if (team) localStorage.setItem('loto:team:' + code, team);
        localStorage.setItem('loto:pseudo', pseudo); localStorage.setItem('loto:avatar', chosen);
        sess = { pid: r.pid, token: r.token };
        localStorage.setItem(sessKey, JSON.stringify(sess));
        me = r;
        showCartons(true);
      } catch (e) {
        $('#joinErr').textContent = ({
          pseudo_taken: 'Ce pseudo est déjà pris. Si c\\'est toi, ouvre « J\\'ai déjà rejoint cette partie » plus bas.',
          ended: 'Cette partie est terminée.', full: 'La partie est pleine.', team_required: 'Choisis ta table !',
        })[e.message] || 'Impossible de rejoindre (' + e.message + ')';
        if (e.message === 'pseudo_taken') { $('#recoverBox').open = true; $('#rcPseudo').value = pseudo; }
        $('#joinBtn').disabled = false;
      }
    };
    $('#rcBtn').onclick = async () => {
      $('#rcErr').textContent = '';
      try {
        const r = await api(\`/api/games/\${code}/recover\`, { method: 'POST', body: { pseudo: $('#rcPseudo').value, pin: $('#rcPin').value } });
        sess = { pid: r.pid, token: r.token };
        localStorage.setItem(sessKey, JSON.stringify(sess));
        localStorage.setItem('loto:pseudo', r.pseudo); localStorage.setItem('loto:avatar', r.avatar);
        me = r;
        if (me.cartons.length) backToGame(); else showCartons(true);
      } catch (e) {
        $('#rcErr').textContent = e.message === 'locked_pin' ? \`Trop d'essais : réessaie dans \${e.data && e.data.wait || 60} s.\`
          : e.message === 'unknown_player' ? 'Aucun joueur avec ce pseudo.' : 'Code incorrect.';
      }
    };
    $('#joinBtn').onclick = join;
    $('#pseudo').onkeydown = (e) => { if (e.key === 'Enter') join(); };
  }

  /* ============ CHOIX DES CARTONS ============ */
  let draft = null;
  const remaining = () => me.maxCartons - draft.custom.length;

  function showCartons(first) {
    show('cartonsView');
    $('#pinVal').textContent = me.pin || '';
    $('#pinBox').classList.toggle('hidden', !me.pin);
    draft = { random: me.plan.random, custom: me.plan.custom.map((c) => c.map((r) => r.slice())) };
    $('#maxC').textContent = me.maxCartons;
    $('#customCard').classList.toggle('hidden', !me.allowCustom);
    $('#cancelCartons').classList.toggle('hidden', first);
    $('#cartonsErr').textContent = '';
    renderDraft();
  }
  function renderDraft() {
    draft.random = Math.max(0, Math.min(draft.random, remaining()));
    $('#rVal').textContent = draft.random;
    const q = $('#quick'); q.innerHTML = '';
    [1, 2, 3, 5, 10, 20, 30, 50].filter((n) => n <= remaining()).forEach((n) =>
      q.append(h('button', { type: 'button', class: 'btn small ' + (n === draft.random ? 'green' : 'ghost'), text: String(n), onclick: () => { draft.random = n; renderDraft(); } })));
    const list = $('#customList'); list.innerHTML = '';
    draft.custom.forEach((c, i) => list.append(h('div', { class: 'cust' },
      h('div', { class: 'mini' }, c.map((r) => h('div', { text: r.slice().sort((a, b) => a - b).join(' · ') }))),
      h('button', { type: 'button', class: 'btn red small', text: '✕', onclick: () => { draft.custom.splice(i, 1); renderDraft(); } }))));
    const total = draft.random + draft.custom.length;
    $('#totalLine').textContent = \`Total : \${total} carton\${total > 1 ? 's' : ''} / \${me.maxCartons}\`;
    $('#saveCartons').disabled = total < 1;
    $('#rerollCartons').disabled = total < 1;
    $('#addCustom').disabled = total >= me.maxCartons;
  }
  $('#rMinus').onclick = () => { draft.random--; renderDraft(); };
  $('#rPlus').onclick = () => { draft.random++; renderDraft(); };
  $('#cancelCartons').onclick = () => backToGame();

  async function saveCartons(reroll) {
    $('#cartonsErr').textContent = '';
    try {
      me = await api(\`/api/games/\${code}/cartons\`, { method: 'POST', body: { pid: sess.pid, token: sess.token, random: draft.random, custom: draft.custom, reroll } });
      backToGame();
    } catch (e) {
      $('#cartonsErr').textContent = ({
        locked: 'Trop tard : les cartons sont verrouillés une fois la partie commencée.',
        need_one: 'Prends au moins un carton.', too_many: 'Trop de cartons.', bad_carton: 'Un de tes cartons est invalide.',
      })[e.message] || 'Erreur (' + e.message + ')';
    }
  }
  $('#saveCartons').onclick = () => saveCartons(false);
  $('#rerollCartons').onclick = () => saveCartons(true);

  /* ---------- éditeur d'un carton ---------- */
  let slots = [], cur = 0;
  $('#addCustom').onclick = () => { slots = Array(15).fill(null); cur = 0; $('#editorView').classList.remove('hidden'); renderEditor(); };
  $('#edCancel').onclick = () => $('#editorView').classList.add('hidden');
  $('#edRandom').onclick = () => {
    const used = new Set(slots.filter(Boolean));
    const pool = []; for (let n = 1; n <= 90; n++) if (!used.has(n)) pool.push(n);
    for (let i = pool.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [pool[i], pool[j]] = [pool[j], pool[i]]; }
    slots = slots.map((v) => v || pool.pop());
    renderEditor();
  };
  $('#edOk').onclick = () => {
    draft.custom.push([0, 1, 2].map((r) => slots.slice(r * 5, r * 5 + 5).sort((a, b) => a - b)));
    $('#editorView').classList.add('hidden');
    renderDraft();
  };
  function pick(n) {
    const at = slots.indexOf(n);
    if (at >= 0) { slots[at] = null; cur = at; }
    else {
      slots[cur] = n;
      const next = slots.findIndex((v, i) => v === null && i > cur);
      const any = slots.findIndex((v) => v === null);
      cur = next >= 0 ? next : (any >= 0 ? any : cur);
    }
    renderEditor();
  }
  function renderEditor() {
    const rows = $('#edRows'); rows.innerHTML = '';
    for (let r = 0; r < 3; r++) {
      rows.append(h('div', { class: 'c-row' }, [0, 1, 2, 3, 4].map((k) => {
        const i = r * 5 + k;
        return h('div', { class: 'c-num' + (slots[i] ? ' marked' : '') + (i === cur ? ' hint' : ''), text: slots[i] ? String(slots[i]) : '', onclick: () => { cur = i; renderEditor(); } });
      })));
    }
    const pk = $('#picker'); pk.innerHTML = '';
    const used = new Set(slots.filter(Boolean));
    for (let n = 1; n <= 90; n++) pk.append(h('button', { type: 'button', class: 'pk' + (used.has(n) ? ' used' : ''), text: String(n), onclick: () => pick(n) }));
    const done = slots.filter(Boolean).length;
    $('#edCount').textContent = \`\${done} / 15\`;
    $('#edOk').disabled = done < 15;
  }

  /* ============ JEU (en ligne) ============ */
  const marksKey = () => \`loto:marks:\${code}:\${sess.pid}:\${me.manche}\`;
  function loadMarks() { try { marks = new Set(JSON.parse(localStorage.getItem(marksKey()) || '[]')); } catch (_) { marks = new Set(); } }
  function saveMarks() { localStorage.setItem(marksKey(), JSON.stringify([...marks])); }
  const isCompact = () => {
    const p = localStorage.getItem('loto:optCompact');
    return p === null ? me.cartons.length > 8 : p === '1';
  };

  function backToGame() {
    loadMarks();
    startGame();
  }

  function startGame() {
    show('gameView');
    $('#meAv').textContent = me.avatar;
    $('#mePseudo').textContent = me.pseudo;
    $('#pinVal2').textContent = me.pin || '----';
    if (!gameInit) {
      gameInit = true;
      { const ib = installButton(); if (ib) $('#installBox').append(ib); }
      board = makeBoard($('#board'));
      $('#optHint').checked = opt.hint; $('#optAuto').checked = opt.auto; $('#optVoice').checked = Voice.enabled; $('#optA11y').checked = A11y.on;
      $('#optA11y').onchange = (e) => { A11y.set(e.target.checked); $('#optVoice').checked = Voice.enabled; };
      A11y.repeat(() => S && S.drawn[S.drawn.length - 1], 15);
      if (!Voice.supported) $('#optVoiceRow').classList.add('hidden');
      $('#optHint').onchange = (e) => { opt.hint = e.target.checked; localStorage.setItem('loto:optHint', opt.hint ? '1' : '0'); refresh(); };
      $('#optAuto').onchange = (e) => { opt.auto = e.target.checked; localStorage.setItem('loto:optAuto', opt.auto ? '1' : '0'); if (opt.auto) autoMark(); refresh(); };
      $('#optVoice').onchange = (e) => { if (e.target.checked !== Voice.enabled) Voice.toggle(); };
      $('#optCompact').onchange = (e) => { localStorage.setItem('loto:optCompact', e.target.checked ? '1' : '0'); $('#cartons').classList.toggle('compact', e.target.checked); };
      $('#editBtn').onclick = () => showCartons(false);
      document.querySelectorAll('.tab').forEach((t) => t.onclick = () => {
        document.querySelectorAll('.tab').forEach((x) => x.classList.toggle('sel', x === t));
        $('#p-cartons-view').classList.toggle('hidden', t.dataset.tab !== 'cartons');
        $('#p-board-view').classList.toggle('hidden', t.dataset.tab !== 'board');
        $('#p-teams-view').classList.toggle('hidden', t.dataset.tab !== 'teams');
      });
      loadMarks();
      es = connectSSE(\`/api/games/\${code}/events?role=player&pid=\${sess.pid}&token=\${sess.token}\`, onState, (ok) => $('#connDot').classList.toggle('on', ok));
    }
    buildCartons();
    if (S) onState(S);
  }

  function buildCartons() {
    const box = $('#cartons'); box.innerHTML = ''; cartonEls = [];
    const compact = isCompact();
    $('#optCompact').checked = compact;
    box.classList.toggle('compact', compact);
    const n = me.cartons.length;
    $('#cartonCount').textContent = n ? \`🎟️ \${n} carton\${n > 1 ? 's' : ''} en jeu\` : '';
    me.cartons.forEach((c, ci) => {
      const rows = c.map((row) => h('div', { class: 'c-row' }, row.map((num) => {
        const el = h('div', { class: 'c-num', 'data-n': num, 'data-c': ci, text: String(num) });
        el.addEventListener('click', () => {
          const k = ci + ':' + num;
          if (marks.has(k)) marks.delete(k);
          else if (S && S.checkMarks && !S.drawn.includes(num)) { wrongMark(num, el); return; } // numéro pas encore tiré
          else marks.add(k);
          saveMarks(); refresh();
          if (navigator.vibrate) navigator.vibrate(12);
        });
        return el;
      })));
      const card = h('div', { class: 'carton' }, h('div', { class: 'carton-h' }, h('span', { text: \`CARTON \${ci + 1}\${ci < me.customCount ? ' ✍️' : ''}\` }), h('span', { class: 'cnt', text: '' })), rows);
      cartonEls.push({ card, rows, cnt: card.querySelector('.cnt') });
      box.append(card);
    });
  }

  // Le joueur coche un numéro qui n'est pas sorti : message, et avertissement toutes les 3 erreurs
  async function wrongMark(num, el) {
    el.classList.remove('wrong'); void el.offsetWidth; el.classList.add('wrong');
    setTimeout(() => el.classList.remove('wrong'), 600);
    toast(\`❌ Le \${num} n'a pas été tiré !\`);
    if (navigator.vibrate) navigator.vibrate([80, 60, 80]);
    try {
      const r = await api(\`/api/games/\${code}/mark\`, { method: 'POST', body: { pid: sess.pid, token: sess.token, n: num } });
      if (r.warn) {
        const ov = $('#warnOv'); ov.innerHTML = ''; ov.classList.remove('hidden');
        ov.append(h('h1', { text: '⚠️ ATTENTION' }),
          h('div', { class: 'display', style: 'font-size:1.5rem;color:var(--text);max-width:420px', text: \`\${r.errors} numéros cochés alors qu'ils n'ont pas été tirés. Vérifie bien tes cartons !\` }),
          h('button', { class: 'btn big', style: 'max-width:320px', text: "J'AI COMPRIS", onclick: () => ov.classList.add('hidden') }));
      }
    } catch (_) { /* hors ligne : le message local suffit */ }
  }

  function autoMark() {
    if (!S) return;
    const set = new Set(S.drawn);
    me.cartons.forEach((c, ci) => c.flat().forEach((n) => { if (set.has(n)) marks.add(ci + ':' + n); }));
    saveMarks();
  }

  function refresh() {
    if (!S) return;
    const set = new Set(S.drawn);
    cartonEls.forEach((ce, ci) => {
      let left = 0;
      ce.rows.forEach((rowEl, ri) => {
        const row = me.cartons[ci][ri];
        rowEl.classList.toggle('full', opt.hint && row.every((n) => set.has(n)));
        [...rowEl.children].forEach((el, k) => {
          const n = row[k];
          el.classList.toggle('marked', marks.has(ci + ':' + n));
          el.classList.toggle('hint', opt.hint && set.has(n) && !marks.has(ci + ':' + n));
          if (!set.has(n)) left++;
        });
      });
      ce.cnt.textContent = opt.hint && S.drawn.length ? \`reste \${left}\` : '';
    });
  }

  async function onState(s) {
    const prev = S; S = s;
    Voice.style = s.voiceStyle || 'vivant';
    applyTheme(s.theme, code);
    msgBar($('#msgBar'), s);
    renderReacts(s); notifyWins(s);
    const prize = (s.prizes && s.prizes[s.phaseIdx]) || '';
    // retiré de la partie ?
    const mine = s.players.find((p) => p.pid === me.pid);
    if (!mine) {
      localStorage.removeItem(sessKey); if (es) es.close();
      return fail('Retiré de la partie', 'L\\'animateur t\\'a retiré de la partie.');
    }
    // nouvelle manche / cartons distribués ?
    if (s.manche !== me.manche || (me.waiting && !mine.waiting)) {
      try { me = await api(\`/api/games/\${code}/me?pid=\${sess.pid}&token=\${sess.token}\`); loadMarks(); buildCartons(); } catch (_) {}
    }
    const phase = s.program[s.phaseIdx];
    const last = s.drawn[s.drawn.length - 1];
    $('#phase').textContent = s.state === 'lobby' ? 'EN ATTENTE' : s.state === 'ended' ? 'TERMINÉ' : phase;
    $('#count').textContent = s.drawn.length;
    const big = $('#bigBall');
    big.textContent = s.drawing ? '…' : (last || '--');
    if (!s.drawing && prev && prev.seq !== s.seq && last) {
      big.classList.remove('pop'); void big.offsetWidth; big.classList.add('pop');
      if (navigator.vibrate) navigator.vibrate(60);
      Voice.number(last);
    }
    $('#optAuto').parentElement.classList.toggle('hidden', s.autoMark !== 'player');
    if (autoOn(s) && (!prev || prev.seq !== s.seq || prev.autoMark !== s.autoMark)) autoMark();
    $('#meBadges').textContent = ' ' + badgeStr(mine.badges); $('#meBadges').title = (mine.badges || []).map((k) => Loto.I18n.tr(BADGES[k][1])).join(' · ');
    renderTeams(s, mine); renderMyPrizes(s);
    const hist = $('#hist'); hist.innerHTML = '';
    for (let k = 2; k <= 6; k++) { const n = s.drawn[s.drawn.length - k]; if (n) hist.append(h('div', { class: 'h-ball', text: n })); }
    board.update(s.drawn);

    $('#waiting').classList.toggle('hidden', !mine.waiting);
    $('#lobbyMsg').classList.toggle('hidden', !(s.state === 'lobby' && !mine.waiting));
    $('#editBtn').classList.toggle('hidden', !(s.state !== 'ended' && (s.drawn.length === 0 || mine.waiting)));

    // gagnants
    const bar = $('#winBar');
    if (s.state === 'won' && s.winners.length) {
      const key = 'w' + s.results.length;
      const iWon = s.winners.some((w) => w.pid === me.pid);
      bar.classList.remove('hidden'); bar.innerHTML = '';
      bar.append(\`🎉 \${phase}\${prize ? ' (🎁 ' + prize + ')' : ''} : \`, ...winnersChips(s.winners).map((c) => { c.style.color = 'var(--text)'; return c; }));
      if (wonSeen !== key) {
        wonSeen = key;
        if (iWon) {
          confetti(130);
          const ov = $('#overlay'); ov.innerHTML = ''; ov.classList.remove('hidden');
          ov.append(h('h1', { text: '🏆 BRAVO !' }), h('div', { class: 'display', style: 'font-size:2rem;color:var(--text)', text: \`Tu as gagné la \${phase} !\` }), prize ? h('div', { class: 'orb', style: 'font-size:1.4rem', text: '🎁 ' + prize }) : null,
            h('button', { class: 'btn big', style: 'max-width:320px', text: 'SUPER !', onclick: () => ov.classList.add('hidden') }));
          if (navigator.vibrate) navigator.vibrate([200, 100, 200, 100, 400]);
        } else toast(\`🎉 \${phase} gagnée !\`);
      }
    } else {
      bar.classList.add('hidden');
      if (s.state === 'ended') {
        if (wonSeen !== 'end') {
          wonSeen = 'end';
          const ov = $('#overlay'); ov.innerHTML = ''; ov.classList.remove('hidden');
          ov.append(h('h1', { text: '🏁 MERCI !' }));
          const list = h('div', { class: 'results-list', style: 'font-size:1.2rem' });
          s.results.forEach((r) => list.append(h('div', {}, \`\${r.phase}\${r.prize ? ' · 🎁 ' + r.prize : ''} : \`, r.winners.length ? winnersChips(r.winners) : '—')));
          ov.append(list, h('button', { class: 'btn big', style: 'max-width:320px', text: 'FERMER', onclick: () => ov.classList.add('hidden') }));
        }
      } else if (wonSeen.startsWith('w')) { wonSeen = ''; $('#overlay').classList.add('hidden'); }
    }
    refresh();
  }

  /* ============ TABLES / ÉQUIPES, MES LOTS ============ */
  let askedTeam = false;
  function renderTeams(s, mine) {
    const tab = $('#teamTab'); tab.classList.toggle('hidden', !s.teams);
    if (!s.teams) { $('#teamBox').innerHTML = ''; if (tab.classList.contains('sel')) document.querySelector('.tab[data-tab="cartons"]').click(); return; }
    const box = $('#teamBox'), key = JSON.stringify([s.teams, mine.team]);
    if (box.dataset.k === key) return; box.dataset.k = key;
    box.innerHTML = '';
    const sel = h('select', { onchange: async (e) => { try { await api(\`/api/games/\${code}/team\`, { method: 'POST', body: { pid: sess.pid, token: sess.token, team: e.target.value } }); localStorage.setItem('loto:team:' + code, e.target.value); } catch (_) { toast('…'); } } },
      ...s.teams.names.map((n) => h('option', { value: n, text: n })));
    if (!mine.team) sel.prepend(h('option', { value: '', text: 'Choisis ta table…' }));
    sel.value = mine.team || '';
    if (!mine.team) { box.append(h('p', { style: 'color:var(--gold);font-weight:700;margin-bottom:8px', text: 'Tu n\\'as pas encore de table : choisis-en une ci-dessous.' })); if (!askedTeam) { askedTeam = true; toast('🏅 Choisis ta table dans l\\'onglet Tables'); } }
    box.append(h('h3', { text: '🏅 Classement des tables', style: 'margin-bottom:8px' }));
    s.teams.scores.forEach((t, i) => box.append(h('div', { class: 'team-row' + (t.name === mine.team ? ' me' : '') },
      h('span', { class: 'rk', text: String(i + 1) }), h('b', { text: t.name }), h('span', { class: 'tiny', text: \`\${t.members} joueurs\` }), h('span', { class: 'pts', text: \`\${t.points} pts\` }))));
    box.append(h('div', { class: 'field', style: 'margin-top:12px' }, h('label', { text: 'Changer de table :' }), sel));
  }
  function renderMyPrizes(s) {
    const el = $('#myPrizes');
    const mineWon = (s.results || []).filter((r) => r.prize && r.winners.some((w) => w.pid === me.pid));
    el.classList.toggle('hidden', !mineWon.length);
    if (!mineWon.length) return;
    const txt = mineWon.map((r) => \`\${r.prize} (\${r.phase})\`).join(' · ');
    if (el.dataset.k === txt) return; el.dataset.k = txt;
    el.innerHTML = ''; el.append(h('b', { text: '🎁 Mes lots :' }), ' ' + txt);
  }

  /* ============ RÉACTIONS, BOULE CHANCE, TOMBOLA ============ */
  let reactBuilt = false, reactWait = false, seenLucky = null, seenTombola = null;
  function renderReacts(s) {
    const row = $('#reactRow'); row.classList.toggle('hidden', !s.reactions);
    if (reactBuilt) return; reactBuilt = true;
    ['👏', '😱', '🎉', '❤️', '😂', '🍀'].forEach((e) => row.append(h('button', { class: 'react-btn', text: e, onclick: async () => {
      if (reactWait) return; reactWait = true; setTimeout(() => { reactWait = false; }, 1200);
      try { await api(\`/api/games/\${code}/react\`, { method: 'POST', body: { pid: sess.pid, token: sess.token, e } }); } catch (_) { /* trop rapide ou désactivé */ }
    } })));
  }
  function notifyWins(s) {
    const lid = s.luckyHit ? s.luckyHit.id : '', tid = s.tombola ? s.tombola.id : '';
    if (seenLucky !== null && lid && lid !== seenLucky) {
      const w = s.luckyHit.winner;
      toast(w && me && w.pseudo === me.pseudo ? \`🍀 Boule chance \${s.luckyHit.n} : c'est pour toi !\` : \`⭐ Boule chance : le \${s.luckyHit.n} !\`);
      if (navigator.vibrate) navigator.vibrate(200);
    }
    if (seenTombola !== null && tid && tid !== seenTombola && s.tombola.kind === 'player' && me && s.tombola.pseudo === me.pseudo) toast('🎁 Tu as gagné la tombola !');
    seenLucky = lid; seenTombola = tid;
  }

  /* ============ MESSAGES DE L'ANIMATEUR (annonce + pause) ============ */
  const barState = new Map();
  function msgBar(el, s) {
    barState.set(el, s);
    const rem = s.paused && s.paused.until ? s.paused.until - (Date.now() + (s.now - Date.now())) : 0;
    const parts = [];
    if (s.paused) parts.push('⏸ ' + s.paused.msg + (s.paused.until ? ' · ' + fmtT(s.paused.until - (Date.now() + (s.now - Date.now()))) : ''));
    if (s.banner) parts.push('📢 ' + s.banner);
    el.textContent = parts.join('   ');
    el.classList.toggle('hidden', !parts.length);
    void rem;
  }
  const fmtT = (ms) => { const t = Math.max(0, Math.ceil(ms / 1000)); return Math.floor(t / 60) + ':' + String(t % 60).padStart(2, '0'); };
  setInterval(() => { for (const [el, s] of barState) if (s.paused && s.paused.until) msgBar(el, s); }, 1000);

  /* ============ SUIVI (partie en réel) ============ */
  function startSpectator() {
    show('specView');
    const board = makeBoard($('#specBoard'));
    $('#specVoice').checked = Voice.enabled;
    if (!Voice.supported) $('#specVoice').parentElement.classList.add('hidden');
    $('#specVoice').onchange = (e) => { if (e.target.checked !== Voice.enabled) Voice.toggle(); };
    $('#specA11y').checked = A11y.on; $('#specA11y').onchange = (e) => { A11y.set(e.target.checked); $('#specVoice').checked = Voice.enabled; };
    let specLast = 0; A11y.repeat(() => specLast, 15);
    let prevSeq = null;
    { const ib = installButton(); if (ib) $('#installSpec').append(ib); }
    connectSSE(\`/api/games/\${code}/events?role=spectator\`, (s) => {
      Voice.style = s.voiceStyle || 'vivant';
      applyTheme(s.theme, code);
      msgBar($('#specMsg'), s);
      const phase = s.program[s.phaseIdx];
      const last = s.drawn[s.drawn.length - 1]; specLast = last || 0;
      $('#specPhase').textContent = s.state === 'lobby' ? 'EN ATTENTE' : s.state === 'ended' ? 'TERMINÉ' : phase;
      $('#specCount').textContent = s.drawn.length;
      const big = $('#specBall');
      big.textContent = s.drawing ? '…' : (last || '--');
      if (!s.drawing && prevSeq !== null && prevSeq !== s.seq && last) {
        big.classList.remove('pop'); void big.offsetWidth; big.classList.add('pop');
        if (navigator.vibrate) navigator.vibrate(60);
        Voice.number(last);
      }
      prevSeq = s.seq;
      const hist = $('#specHist'); hist.innerHTML = '';
      for (let k = 2; k <= 6; k++) { const n = s.drawn[s.drawn.length - k]; if (n) hist.append(h('div', { class: 'h-ball', text: n })); }
      board.update(s.drawn);
      const bar = $('#specWinBar');
      if (s.state === 'won') { bar.classList.remove('hidden'); bar.textContent = \`🎉 \${phase} annoncée ! L'animateur vérifie…\`; }
      else bar.classList.add('hidden');
    }, (ok) => $('#specDot').classList.toggle('on', ok));
  }
})();
`,
  },
};

/* ---------- fichiers statiques (servis depuis la mémoire) ---------- */
function serveStatic(req, res, p) {
  let rel = p;
  if (p === '/') rel = '/index.html';
  else if (/^\/j\/[A-Za-z0-9]+\/?$/.test(p)) rel = '/play.html';
  else if (/^\/s\/[A-Za-z0-9]+\/?$/.test(p)) rel = '/screen.html';
  else if (/^\/h\/[A-Za-z0-9]+\/?$/.test(p)) rel = '/host.html';
  const f = FILES[rel];
  if (!f) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('404'); }
  res.writeHead(200, { 'Content-Type': f.type, 'Cache-Control': 'no-cache' });
  res.end(req.method === 'HEAD' ? undefined : f.body);
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname === '/healthz') return send(res, 200, { ok: true, games: games.size });
    if (servePwa(req, res, url.pathname)) return;
    if (url.pathname.startsWith('/api/')) return await handleApi(req, res, url);
    return serveStatic(req, res, url.pathname);
  } catch (e) {
    if (e.message !== 'too_big') console.error(e);
    if (!res.headersSent) send(res, e instanceof SyntaxError ? 400 : 500, { error: 'server' }); else res.end();
  }
});

// Heartbeat SSE (évite la coupure des connexions inactives par le proxy) + nettoyage des vieilles parties
setInterval(() => { for (const g of games.values()) for (const c of g.clients) { try { c.res.write(': ping\n\n'); } catch (_) {} } }, 15000).unref();
setInterval(() => {
  const now = Date.now();
  for (const [code, g] of games) {
    const idle = now - g.lastActivity;
    if ((g.state !== 'ended' && idle > 12 * 3600e3) || (g.state === 'ended' && idle > 7 * 24 * 3600e3)) { clearTimers(g); games.delete(code); scheduleSave(); }
  }
}, 10 * 60e3).unref();

loadSaved().then(() => server.listen(PORT, () => console.log(`Loto Live prêt sur http://localhost:${PORT}`)));
process.on('SIGTERM', async () => { try { await flushSave(); } catch (_) {} server.close(() => process.exit(0)); setTimeout(() => process.exit(0), 3000).unref(); });
