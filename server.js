'use strict';
/**
 * LOTO LIVE — UN SEUL FICHIER (serveur + toutes les pages), sans dépendance (Node >= 18)
 * Lancer : node server.js
 * - API REST + Server-Sent Events (temps réel, compatible Render)
 * - 2 modes : "online" (joueurs connectés, cartons numériques) et "reel" (cartons papier)
 * - Tout est en mémoire : une partie disparaît si le serveur redémarre.
 */
const http = require('http');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;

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
function readBody(req) {
  return new Promise((resolve, reject) => {
    let d = '';
    req.on('data', (c) => { d += c; if (d.length > 20000) { reject(new Error('too_big')); req.destroy(); } });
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

function publicState(g) {
  return {
    code: g.code,
    mode: g.mode,
    state: g.state,
    drawing: g.drawing,
    program: g.program,
    phaseIdx: g.phaseIdx,
    manche: g.manche,
    drawn: g.drawn,
    seq: g.seq,
    winners: g.winners,
    results: g.results,
    auto: g.autoInterval,
    suspense: g.suspense,
    maxCartons: g.maxCartons,
    allowCustom: g.allowCustom,
    checkMarks: g.checkMarks,
    players: [...g.players.values()].map((p) => ({
      pid: p.pid, pseudo: p.pseudo, avatar: p.avatar,
      online: p.conns > 0, waiting: p.waiting, cartons: p.cartons.length,
      planned: p.plan.random + p.plan.custom.length, toGo: progress(g, p), errors: p.errors,
    })),
  };
}

function broadcast(g) {
  const msg = `event: state\ndata: ${JSON.stringify(publicState(g))}\n\n`;
  for (const c of g.clients) { try { c.res.write(msg); } catch (_) { /* fermé */ } }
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
  if (g.state !== 'running' || g.drawing || g.pool.length === 0) return false;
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
  if (g.mode === 'online') checkWinners(g);
  broadcast(g);
  scheduleAuto(g);
}
function scheduleAuto(g) {
  clearTimeout(g.autoTimer); g.autoTimer = null;
  if (g.autoInterval > 0 && g.state === 'running' && !g.drawing && g.pool.length > 0) {
    g.autoTimer = setTimeout(() => requestDraw(g), g.autoInterval * 1000);
  }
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
        w.push({ pid: p.pid, pseudo: p.pseudo, avatar: p.avatar, carton: i + 1 });
      }
    });
  }
  if (w.length) {
    g.winners = w;
    g.state = 'won';
    g.results.push({ phase, manche: g.manche, winners: w, atDraw: g.drawn.length });
    clearTimeout(g.autoTimer); g.autoTimer = null;
  }
}
function newManche(g) {
  g.manche++;
  g.pool = Array.from({ length: 90 }, (_, i) => i + 1);
  g.drawn = [];
  g.seq++;
  g.sigs.clear();
  for (const p of g.players.values()) buildCartons(g, p, false);
}
function nextPhase(g) {
  if (g.state !== 'running' && g.state !== 'won') return;
  clearTimers(g);
  g.winners = [];
  if (g.phaseIdx >= g.program.length - 1) { g.state = 'ended'; return; }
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
    maxCartons: g.maxCartons, allowCustom: g.allowCustom,
  };
}
function authPlayer(g, pid, token) {
  const p = g.players.get(String(pid || ''));
  return p && safeEq(p.token, String(token || '')) ? p : null;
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
  if (seg[1] === 'config') return send(res, 200, { avatars: AVATARS });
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
    });
    return send(res, 201, { code: g.code, hostToken: g.hostToken });
  }

  const code = (seg[2] || '').toUpperCase();
  const g = games.get(code);
  if (!g) return send(res, 404, { error: 'not_found' });
  g.lastActivity = Date.now();
  const sub = seg[3];

  if (!sub && req.method === 'GET') return send(res, 200, { code: g.code, mode: g.mode, state: g.state });
  if (sub === 'events' && req.method === 'GET') return openSSE(req, res, g, url);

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
    if ([...g.players.values()].some((p) => p.pseudo.toLowerCase() === low)) return send(res, 409, { error: 'pseudo_taken' });
    const avatar = AVATARS.includes(b.avatar) ? b.avatar : AVATARS[crypto.randomInt(AVATARS.length)];
    const p = {
      pid: rand(6), token: rand(16), pseudo, avatar, conns: 0, cartons: [], rand: [], waiting: false, errors: 0,
      plan: { random: Math.min(3, g.maxCartons), custom: [] }, // par défaut : 3 cartons au sort, modifiable ensuite
    };
    if (g.drawn.length === 0) buildCartons(g, p, false); else p.waiting = true; // arrivée en cours de manche : on attend la prochaine
    g.players.set(p.pid, p);
    broadcast(g);
    return send(res, 201, { ...meView(g, p), token: p.token });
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

  // L'animateur consulte les cartons d'un joueur (transparence : pas de triche possible)
  if (sub === 'host' && seg[4] === 'cartons' && req.method === 'GET') {
    if (!safeEq(g.hostToken, req.headers['x-host-token'] || '')) return send(res, 403, { error: 'forbidden' });
    const p = g.players.get(String(url.searchParams.get('pid') || ''));
    if (!p) return send(res, 404, { error: 'unknown_player' });
    return send(res, 200, { pid: p.pid, pseudo: p.pseudo, avatar: p.avatar, cartons: p.cartons, customCount: p.plan.custom.length, waiting: p.waiting, manche: g.manche });
  }

  if (sub === 'host' && req.method === 'POST') {
    if (!safeEq(g.hostToken, req.headers['x-host-token'] || '')) return send(res, 403, { error: 'forbidden' });
    const b = await readBody(req);
    switch (seg[4]) {
      case 'start':
        if (g.state === 'lobby') { g.state = 'running'; scheduleAuto(g); }
        break;
      case 'draw':
        requestDraw(g);
        break;
      case 'undo':
        if (g.state === 'running' && !g.drawing && g.drawn.length) {
          g.pool.push(g.drawn.pop()); g.seq++;
        }
        break;
      case 'next':
        nextPhase(g);
        break;
      case 'announce': // mode réel : "Quine !" annoncé à voix haute, on met en pause le temps de vérifier
        if (g.mode === 'reel' && g.state === 'running' && !g.drawing) {
          g.state = 'won'; g.winners = [];
          g.results.push({ phase: g.program[g.phaseIdx], manche: g.manche, winners: [], atDraw: g.drawn.length });
          clearTimeout(g.autoTimer); g.autoTimer = null;
        }
        break;
      case 'kick': {
        const p = g.players.get(String(b.pid || ''));
        if (p) g.players.delete(p.pid);
        break;
      }
      case 'settings':
        if (b.autoInterval !== undefined) g.autoInterval = Math.round(Math.min(60, Math.max(0, Number(b.autoInterval) || 0)));
        if (b.suspense !== undefined) g.suspense = Math.min(6, Math.max(0, Number(b.suspense) || 0));
        scheduleAuto(g);
        break;
      case 'end':
        clearTimers(g); g.state = 'ended';
        break;
      default:
        return send(res, 404, { error: 'unknown_action' });
    }
    broadcast(g);
    return send(res, 200, { ok: true });
  }

  return send(res, 404, { error: 'not_found' });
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

    <div class="card">
      <h2 style="margin-bottom:12px">🖨 Cartons papier</h2>
      <a class="btn ghost" href="/cartons.html">Générer des cartons à imprimer (PDF)</a>
    </div>
  </div>
  <script>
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
  <link rel="stylesheet" href="/css/style.css">
  <script src="https://cdnjs.cloudflare.com/ajax/libs/qrcodejs/1.0.0/qrcode.min.js"></script>
</head>
<body>

<!-- ============ CONFIGURATION ============ -->
<div id="setupView" class="page hidden">
  <h1 style="text-align:center;font-size:2.4rem;margin-bottom:16px">🎤 NOUVELLE PARTIE</h1>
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
        <select id="auto"><option value="0" selected>Non (clic à chaque boule)</option><option value="5">Toutes les 5 s</option><option value="8">Toutes les 8 s</option><option value="10">Toutes les 10 s</option><option value="15">Toutes les 15 s</option></select></div>
    </div>
    <label id="customField" style="display:flex;gap:10px;align-items:center;margin-bottom:14px;font-weight:600"><input type="checkbox" id="allowCustom" checked style="width:22px;height:22px;accent-color:var(--gold)"> Les joueurs peuvent aussi choisir eux-mêmes les numéros de leurs cartons</label>
    <label id="checkField" style="display:flex;gap:10px;align-items:center;margin-bottom:14px;font-weight:600"><input type="checkbox" id="checkMarks" checked style="width:22px;height:22px;accent-color:var(--gold)"> Contrôler les cochages : message « non tiré » si un joueur coche un numéro pas encore sorti, avertissement toutes les 3 erreurs</label>
    <button class="btn big" id="createBtn">🚀 CRÉER LA PARTIE</button>
    <p id="setupErr" style="color:#ff8a80;font-weight:700;text-align:center"></p>
  </div>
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
    <div class="spacer"></div>
    <a class="btn blue" id="screenLink" href="#" target="_blank" rel="noopener">📺 Ouvrir l'écran projeté</a>
    <a class="btn ghost" href="/cartons.html" target="_blank" rel="noopener">🖨 Cartons papier (PDF)</a>
    <button class="btn ghost" id="endBtn">⏹ Terminer la partie</button>
    <button class="btn ghost" id="newBtn">🏠 Nouvelle partie</button>
    <div style="text-align:center"><span class="dot" id="connDot"></span> <span class="tiny" id="connTxt">connexion…</span></div>
  </aside>

  <section class="center">
    <div class="cage-area">
      <div id="cage" class="lottery-cage"><div id="cageBall" class="cage-ball">--</div></div>
    </div>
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
      <select id="autoSel"><option value="0">Désactivé</option><option value="5">5 s</option><option value="8">8 s</option><option value="10">10 s</option><option value="15">15 s</option></select></div>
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
  <link rel="stylesheet" href="/css/style.css">
  <script src="https://cdnjs.cloudflare.com/ajax/libs/qrcodejs/1.0.0/qrcode.min.js"></script>
</head>
<body class="screen">
  <div class="s-wrap">
    <header class="s-top">
      <div class="title">🎰 LOTO</div>
      <div class="phase" id="phase">…</div>
      <div class="cnt"><span id="count">0</span> / 90</div>
    </header>
    <main class="s-main">
      <section class="s-left">
        <div id="cage" class="lottery-cage"><div id="ball" class="cage-ball">--</div></div>
        <div class="last-balls" id="lastBalls"></div>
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
      </aside>
    </main>
  </div>

  <div id="overlay" class="overlay hidden"></div>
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
    <h1 style="text-align:center;font-size:2.2rem;margin-bottom:6px">🎰 LOTO</h1>
    <p class="orb" style="text-align:center;color:var(--text2);margin-bottom:14px">Partie <b id="joinCode" style="color:var(--gold)"></b></p>
    <div class="card">
      <div class="field"><label for="pseudo">Ton pseudo</label><input type="text" id="pseudo" maxlength="16" placeholder="Ex : Marie" autocomplete="nickname"></div>
      <div class="field"><span class="label">Ton avatar</span><div class="avatar-grid" id="avatars"></div></div>
      <button class="btn big" id="joinBtn">🎟️ REJOINDRE LA PARTIE</button>
      <p id="joinErr" style="color:#ff8a80;font-weight:700;text-align:center"></p>
    </div>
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
      <div class="me"><span class="av" id="meAv"></span><span id="mePseudo" style="overflow:hidden;text-overflow:ellipsis"></span><span class="dot" id="connDot"></span></div>
      <div class="phase" id="phase"></div>
    </div>
    <div id="winBar" class="p-win-bar hidden"></div>
    <div class="p-live">
      <div class="cage-ball big" id="bigBall">--</div>
      <div style="flex:none"><div class="tiny">Tirages</div><div class="display" style="color:var(--gold);font-size:1.5rem"><span id="count">0</span>/90</div></div>
      <div class="hist" id="hist"></div>
    </div>
    <div class="tabs"><div class="tab sel" data-tab="cartons">🎟️ Mes cartons</div><div class="tab" data-tab="board">🔢 Tableau</div></div>
    <div class="p-body">
      <div id="p-cartons-view">
        <div id="waiting" class="waiting hidden">⏳ La partie est déjà commencée.<br>Tu recevras tes cartons à la prochaine manche !</div>
        <div id="lobbyMsg" class="waiting hidden">⏳ En attente du départ de l'animateur…</div>
        <div id="cartons"></div>
        <button class="btn ghost hidden" id="editBtn" style="margin-top:10px">✏️ Modifier mes cartons</button>
        <div class="tiny" id="cartonCount" style="text-align:center;margin-bottom:8px"></div>
        <div class="p-opts" style="margin-top:10px">
          <label><input type="checkbox" id="optHint" checked> Surligner les numéros sortis</label>
          <label><input type="checkbox" id="optAuto"> Cocher automatiquement</label>
          <label><input type="checkbox" id="optCompact"> Affichage compact (2 cartons par ligne)</label>
          <label id="optVoiceRow"><input type="checkbox" id="optVoice"> Annoncer les numéros à voix haute</label>
        </div>
        <p style="text-align:center;color:var(--text2);margin-top:10px;font-size:.9rem">Touche un numéro pour le cocher. Les gagnants sont détectés automatiquement par le serveur 🏆</p>
      </div>
      <div id="p-board-view" class="hidden"><div class="grid" id="board"></div></div>
    </div>
  </div>

  <!-- Suivi (partie en réel) -->
  <div id="specView" class="hidden">
    <div class="p-top"><div class="me"><span class="av">🎟️</span><span>Suivi en direct</span><span class="dot" id="specDot"></span></div><div class="phase" id="specPhase"></div></div>
    <div id="specWinBar" class="p-win-bar hidden"></div>
    <div class="p-live">
      <div class="cage-ball big" id="specBall">--</div>
      <div style="flex:none"><div class="tiny">Tirages</div><div class="display" style="color:var(--gold);font-size:1.5rem"><span id="specCount">0</span>/90</div></div>
      <div class="hist" id="specHist"></div>
    </div>
    <div class="p-body">
      <div class="grid" id="specBoard"></div>
      <p style="text-align:center;color:var(--text2);margin-top:12px">Coche tes cartons papier en suivant les numéros ici ou sur l'écran 👀</p>
      <div class="p-opts" style="margin-top:10px"><label><input type="checkbox" id="specVoice"> Annoncer les numéros à voix haute</label></div>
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
            <label>TOTAL CARTONS</label>
            <div class="badge" id="totalBadge" style="font-size:2.2rem;">12</div>
        </div>
    </div>

    <div class="actions">
        <button class="btn" id="generateBtn">GENERER PDF</button>
        <button class="btn" id="refreshBtn">MELANGER</button>
    </div>
    <div id="statusMessage"></div>
    <div class="footer">Tous les cartons sont uniques · Impression immédiate<br><a href="/" style="color:#ffd966">← Retour à LOTO LIVE</a></div>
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
    }

    // Génération d'un carton (3 lignes de 5 numéros)
    function genererCarton() {
        const tous = Array.from({ length: 90 }, (_, i) => i + 1);
        for (let i = tous.length - 1; i > 0; i--) {
            const j = Math.floor(Math.random() * (i + 1));
            [tous[i], tous[j]] = [tous[j], tous[i]];
        }
        const nums = tous.slice(0, 15);
        return [0, 5, 10].map(d => nums.slice(d, d + 5).sort((a, b) => a - b));
    }

    // Génère tous les cartons
    function genererTousCartons(nbFeuilles, nbCartonsParFeuille) {
        const toutes = [];
        for (let f = 0; f < nbFeuilles; f++) {
            const cartonsFeuille = [];
            for (let c = 0; c < nbCartonsParFeuille; c++) {
                cartonsFeuille.push(genererCarton());
            }
            toutes.push(cartonsFeuille);
        }
        return toutes;
    }

    // Fonction mélanger
    function melangerCartons() {
        const nbFeuilles = parseInt(feuillesInput.value) || 1;
        const nbCartons = parseInt(cartonsInput.value) || 6;
        derniersCartons = genererTousCartons(nbFeuilles, nbCartons);
        statusMessage.innerHTML = '✓ Nouveaux cartons générés (' + (nbFeuilles * nbCartons) + ' cartons)';
        setTimeout(() => { statusMessage.innerHTML = ''; }, 2500);
    }

    // Fonction principale de génération PDF
    function genererPDF() {
        try {
            const nbFeuilles = parseInt(feuillesInput.value) || 1;
            const nbCartons = parseInt(cartonsInput.value) || 6;

            // Vérification ou génération des cartons
            if (!derniersCartons || derniersCartons.length !== nbFeuilles || 
                (derniersCartons[0] && derniersCartons[0].length !== nbCartons)) {
                derniersCartons = genererTousCartons(nbFeuilles, nbCartons);
            }

            const toutesFeuilles = derniersCartons;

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
                    const carton = cartons[idx];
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

                    // === NUMERO DE CARTON PARFAITEMENT CENTRE DANS SON CERCLE ===
                    const centreX = x + 9;
                    const centreY = y + 8;
                    const rayon = 4;
                    
                    // Cercle
                    doc.setFillColor(200, 150, 40);
                    doc.setDrawColor(255, 215, 100);
                    doc.circle(centreX, centreY, rayon, 'FD');
                    
                    // Numéro centré
                    doc.setTextColor(255, 255, 255);
                    doc.setFontSize(9);
                    doc.setFont('helvetica', 'bold');
                    const texte = String(idx + 1);
                    // Calcul pour centrer parfaitement
                    doc.text(texte, centreX, centreY, { align: 'center', baseline: 'middle' });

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
            doc.save('Loto_' + nbFeuilles + '_feuilles_' + nbCartons + '_cartons.pdf');
            
            statusMessage.innerHTML = '✓ PDF généré avec succès (' + (nbFeuilles * nbCartons) + ' cartons)';
            setTimeout(() => { statusMessage.innerHTML = ''; }, 3000);
            
        } catch (error) {
            console.error('Erreur PDF:', error);
            statusMessage.innerHTML = '✗ Erreur : ' + error.message;
        }
    }

    // Event listeners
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
    melangerCartons();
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

  async function api(path, opt = {}) {
    const headers = {};
    if (opt.body) headers['Content-Type'] = 'application/json';
    if (opt.hostToken) headers['x-host-token'] = opt.hostToken;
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

  function connectSSE(url, onState, onConn) {
    const es = new EventSource(url);
    es.addEventListener('state', (e) => { try { onState(JSON.parse(e.data)); } catch (err) { console.error(err); } });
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

  // Voix (Web Speech API) — nécessite un clic de l'utilisateur pour être activée
  const Voice = {
    enabled: localStorage.getItem('loto:voice') === '1',
    repeat: localStorage.getItem('loto:voiceRepeat') !== '0',
    supported: 'speechSynthesis' in window,
    toggle() {
      this.enabled = !this.enabled;
      localStorage.setItem('loto:voice', this.enabled ? '1' : '0');
      if (this.enabled) this.say('Voix activée', true);
      return this.enabled;
    },
    say(text, once) {
      if (!this.supported || !this.enabled) return;
      const mk = () => {
        const u = new SpeechSynthesisUtterance(String(text));
        u.lang = 'fr-FR'; u.rate = 0.95;
        const v = speechSynthesis.getVoices().find((x) => x.lang && x.lang.toLowerCase().startsWith('fr'));
        if (v) u.voice = v;
        return u;
      };
      speechSynthesis.cancel();
      speechSynthesis.speak(mk());
      if (this.repeat && !once) speechSynthesis.speak(mk());
    },
  };
  if (Voice.supported) speechSynthesis.getVoices();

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

  return { $, h, api, getCode, playUrl, screenUrl, connectSSE, renderQR, makeBoard, Voice, toast, confetti, chip, winnersChips };
})();
`,
  },
  '/js/host.js': {
    type: 'text/javascript; charset=utf-8',
    body: `(function () {
  const { $, h, api, getCode, playUrl, screenUrl, connectSSE, renderQR, makeBoard, Voice, toast, chip, winnersChips } = Loto;

  const setupView = $('#setupView'), consoleView = $('#consoleView');
  let session = null;
  try { session = JSON.parse(localStorage.getItem('loto:host') || 'null'); } catch (_) {}
  let code = null, token = null, S = null, board = null, es = null, lastSeq = null, qrDone = false;

  /* ---------------- CONFIGURATION ---------------- */
  let mode = 'online';
  let program = ['QUINE', 'DOUBLE QUINE', 'CARTON PLEIN'];
  const PHASE_OPTS = ['QUINE', 'DOUBLE QUINE', 'CARTON PLEIN'];

  function renderProgram() {
    const box = $('#programList');
    box.innerHTML = '';
    program.forEach((p, i) => {
      const sel = h('select', { onchange: (e) => { program[i] = e.target.value; } },
        PHASE_OPTS.map((o) => h('option', { value: o, selected: o === p, text: o })));
      box.append(h('div', { class: 'row', style: 'margin-bottom:6px' },
        h('span', { class: 'badge', style: 'flex:none;width:34px;text-align:center', text: String(i + 1) }), sel,
        h('button', { class: 'btn ghost small', style: 'flex:none', type: 'button', text: '✕', onclick: () => { if (program.length > 1) { program.splice(i, 1); renderProgram(); } } })));
    });
  }
  document.querySelectorAll('.mode-opt').forEach((el) => el.addEventListener('click', () => {
    mode = el.dataset.mode;
    document.querySelectorAll('.mode-opt').forEach((o) => o.classList.toggle('sel', o === el));
    $('#cppField').classList.toggle('hidden', mode === 'reel');
    $('#customField').classList.toggle('hidden', mode === 'reel');
    $('#checkField').classList.toggle('hidden', mode === 'reel');
  }));
  $('#addPhase').addEventListener('click', () => { if (program.length < 12) { program.push('QUINE'); renderProgram(); } });
  $('#presetClassic').addEventListener('click', () => { program = ['QUINE', 'DOUBLE QUINE', 'CARTON PLEIN']; renderProgram(); });
  $('#createBtn').addEventListener('click', async () => {
    $('#setupErr').textContent = '';
    try {
      const r = await api('/api/games', {
        method: 'POST',
        body: { mode, program, maxCartons: Number($('#cpp').value), allowCustom: $('#allowCustom').checked, checkMarks: $('#checkMarks').checked, suspense: Number($('#suspense').value), autoInterval: Number($('#auto').value) },
      });
      session = { code: r.code, token: r.hostToken };
      localStorage.setItem('loto:host', JSON.stringify(session));
      history.replaceState(null, '', '/h/' + r.code);
      openConsole();
    } catch (e) {
      $('#setupErr').textContent = 'Impossible de créer la partie (' + e.message + ')';
    }
  });

  /* ---------------- CONSOLE ---------------- */
  function act(name, body) {
    return api(\`/api/games/\${code}/host/\${name}\`, { method: 'POST', body: body || {}, hostToken: token })
      .catch((e) => { toast('Erreur : ' + e.message); });
  }

  function openConsole() {
    code = session.code; token = session.token;
    setupView.classList.add('hidden');
    consoleView.classList.remove('hidden');
    $('#codeBig').textContent = code;
    $('#screenLink').href = screenUrl(code);
    board = makeBoard($('#board'));
    if (es) es.close();
    es = connectSSE(\`/api/games/\${code}/events?role=host\`, onState, (ok) => {
      $('#connDot').classList.toggle('on', ok);
      $('#connTxt').textContent = ok ? 'connecté' : 'reconnexion…';
    });
  }

  $('#startBtn').addEventListener('click', () => act('start'));
  $('#drawBtn').addEventListener('click', () => act('draw'));
  $('#undoBtn').addEventListener('click', () => act('undo'));
  $('#announceBtn').addEventListener('click', () => act('announce'));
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

  function onState(s) {
    const prev = S;
    S = s;
    const phase = s.program[s.phaseIdx];
    const online = s.mode === 'online';

    $('#modeBadge').textContent = online ? '📱 EN LIGNE' : '🎟️ EN RÉEL';

    // étapes
    const steps = $('#steps');
    steps.innerHTML = '';
    s.program.forEach((p, i) => steps.append(h('div', { class: 'step' + (i === s.phaseIdx && s.state !== 'ended' ? ' active' : '') + (i < s.phaseIdx || s.state === 'ended' ? ' done' : '') },
      \`PARTIE \${i + 1} · \${p}\`)));

    // boutons
    $('#startBtn').classList.toggle('hidden', s.state !== 'lobby');
    $('#nextBtn').classList.toggle('hidden', s.state === 'lobby' || s.state === 'ended');
    $('#nextBtn').classList.toggle('green', true);
    $('#announceBtn').classList.toggle('hidden', online || s.state !== 'running');
    $('#undoBtn').disabled = !(s.state === 'running' && !s.drawing && s.drawn.length > 0);
    $('#drawBtn').disabled = !(s.state === 'running' && !s.drawing && s.drawn.length < 90);
    $('#drawBtn').textContent = s.drawing ? '🌀 ...' : '🎲 TIRER';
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
    if (lastSeq !== null && s.seq !== lastSeq && last && !s.drawing && s.state !== 'lobby') Voice.say(last);
    lastSeq = s.seq;

    // bandeau gagnant / fin
    const wb = $('#winBanner');
    if (s.state === 'won') {
      wb.classList.remove('hidden'); wb.innerHTML = '';
      if (s.winners.length) {
        wb.append(h('b', { text: \`🎉 \${phase} !\` }), ...winnersChips(s.winners));
        wb.append(h('div', { text: 'Vérifié automatiquement · clique « Phase suivante » pour continuer' }));
      } else {
        wb.append(h('b', { text: \`🎉 \${phase} annoncée !\` }), h('div', { text: 'Vérifie le carton, puis clique « Phase suivante »' }));
      }
    } else if (s.state === 'ended') {
      wb.classList.remove('hidden'); wb.innerHTML = '';
      wb.append(h('b', { text: '🏁 Partie terminée' }));
      s.results.forEach((r) => wb.append(h('div', {}, \`\${r.phase} (manche \${r.manche}) : \`, r.winners.length ? winnersChips(r.winners) : 'gagnant annoncé en salle')));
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
        h('span', { class: 'nm', text: p.pseudo + (p.waiting ? ' (attend)' : '') }),
        h('span', { class: 'go', text: p.waiting ? \`\${p.planned} 🎟️\` : \`\${p.cartons} 🎟️\` + (p.toGo != null ? \` · à \${p.toGo}\` : '') + (p.errors ? \` · ⚠️\${p.errors}\` : '') }),
        h('button', { class: 'x', title: 'Retirer', text: '✕', onclick: (e) => { e.stopPropagation(); if (confirm('Retirer ' + p.pseudo + ' ?')) act('kick', { pid: p.pid }); } }))));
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

  /* ---------------- DÉMARRAGE ---------------- */
  (async function init() {
    renderProgram();
    renderVoice();
    const wanted = getCode();
    if (session && (!wanted || wanted === session.code)) {
      try { await api('/api/games/' + session.code); openConsole(); return; } catch (_) { localStorage.removeItem('loto:host'); session = null; }
    }
    setupView.classList.remove('hidden');
  })();
})();
`,
  },
  '/js/screen.js': {
    type: 'text/javascript; charset=utf-8',
    body: `(function () {
  const { $, h, api, getCode, playUrl, connectSSE, renderQR, makeBoard, Voice, confetti, winnersChips } = Loto;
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
  let S = null, lastSeq = null, overlayKey = '', celebrated = '', qrBuilt = false, bigQrBuilt = false;

  $('#code').textContent = code;
  $('#joinUrl').textContent = playUrl(code).replace(/^https?:\\/\\//, '');

  function renderVoiceBtn() { $('#voiceBtn').textContent = Voice.enabled ? '🔊' : '🔇'; $('#voiceBtn').style.opacity = Voice.enabled ? 1 : .55; }
  $('#voiceBtn').addEventListener('click', () => { Voice.toggle(); renderVoiceBtn(); });
  renderVoiceBtn();
  if (!Voice.supported) $('#voiceBtn').classList.add('hidden');

  function setOverlay(key, build) {
    if (!key) { overlay.classList.add('hidden'); overlayKey = ''; overlay.innerHTML = ''; return; }
    overlay.classList.remove('hidden');
    if (key === overlayKey) return;
    overlayKey = key;
    overlay.innerHTML = '';
    build(overlay);
  }

  function onState(s) {
    S = s;
    const online = s.mode === 'online';
    const phase = s.program[s.phaseIdx];
    const last = s.drawn[s.drawn.length - 1];

    $('#phase').textContent = s.state === 'lobby' ? 'EN ATTENTE…' : s.state === 'ended' ? 'FIN DE PARTIE' : phase;
    $('#count').textContent = s.drawn.length;
    $('#joinLabel').textContent = online ? '📱 Rejoins la partie' : '📱 Suis la partie sur ton téléphone';

    // cage
    $('#cage').classList.toggle('spinning', s.drawing);
    const ball = $('#ball');
    ball.textContent = s.drawing ? '' : (last || '--');
    if (lastSeq !== null && s.seq !== lastSeq && !s.drawing && last) {
      ball.classList.remove('pop'); void ball.offsetWidth; ball.classList.add('pop');
      if (s.state !== 'lobby') Voice.say(last);
    }
    lastSeq = s.seq;

    board.update(s.drawn);
    const lb = $('#lastBalls'); lb.innerHTML = '';
    for (let k = 2; k <= 6; k++) { const n = s.drawn[s.drawn.length - k]; lb.append(h('div', { class: 'h-ball' + (n ? '' : ' empty'), text: n || '-' })); }

    // QR (petit, à droite)
    if (!qrBuilt) { renderQR($('#qr'), playUrl(code), 150); qrBuilt = true; }

    // joueurs
    const pl = $('#players'); pl.innerHTML = '';
    $('#playersTitle').textContent = online ? \`\${s.players.filter((p) => p.online).length} joueur(s) connecté(s)\` : '';
    if (online) s.players.slice(0, 80).forEach((p) => pl.append(h('span', { class: 'chip' + (p.online ? '' : ' off') }, h('span', { class: 'av', text: p.avatar }), p.pseudo)));

    // overlays
    if (s.state === 'lobby') {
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
    } else if (s.state === 'won') {
      const key = 'won-' + s.results.length;
      setOverlay(key, (o) => {
        o.append(h('h1', { text: \`🎉 \${phase} !\` }));
        if (s.winners.length) o.append(h('div', { class: 'winners' }, winnersChips(s.winners)));
        else o.append(h('div', { class: 'orb', style: 'font-size:2rem', text: 'Vérification du carton…' }));
        if (celebrated !== key) { celebrated = key; confetti(120); }
      });
    } else if (s.state === 'ended') {
      setOverlay('ended-' + s.results.length, (o) => {
        o.append(h('h1', { text: '🏁 MERCI À TOUS !' }));
        const list = h('div', { class: 'results-list' });
        s.results.forEach((r) => list.append(h('div', {}, \`\${r.phase} : \`, r.winners.length ? winnersChips(r.winners) : '🎟️')));
        o.append(list);
        confetti(100);
      });
    } else {
      setOverlay(null);
    }
  }

  api('/api/games/' + code).then(() => {
    connectSSE(\`/api/games/\${code}/events?role=screen\`, onState);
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
  const { $, h, api, getCode, connectSSE, makeBoard, Voice, toast, confetti, winnersChips } = Loto;
  const code = getCode();
  const views = ['errorView', 'joinView', 'cartonsView', 'gameView', 'specView'];
  const show = (id) => views.forEach((v) => $('#' + v).classList.toggle('hidden', v !== id));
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
  let wonSeen = '';

  /* ============ INIT ============ */
  (async function init() {
    let info;
    try { info = await api('/api/games/' + code); } catch (_) {
      return fail('Partie introuvable', 'Vérifie le code. Si la partie date un peu, le serveur a peut-être redémarré : demande à l\\'animateur d\\'en créer une nouvelle.');
    }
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
    const join = async () => {
      const pseudo = $('#pseudo').value.trim();
      $('#joinErr').textContent = '';
      if (!pseudo) { $('#joinErr').textContent = 'Choisis un pseudo !'; return; }
      $('#joinBtn').disabled = true;
      try {
        const r = await api(\`/api/games/\${code}/join\`, { method: 'POST', body: { pseudo, avatar: chosen } });
        localStorage.setItem('loto:pseudo', pseudo); localStorage.setItem('loto:avatar', chosen);
        sess = { pid: r.pid, token: r.token };
        localStorage.setItem(sessKey, JSON.stringify(sess));
        me = r;
        showCartons(true);
      } catch (e) {
        $('#joinErr').textContent = ({
          pseudo_taken: 'Ce pseudo est déjà pris, choisis-en un autre.',
          ended: 'Cette partie est terminée.', full: 'La partie est pleine.',
        })[e.message] || 'Impossible de rejoindre (' + e.message + ')';
        $('#joinBtn').disabled = false;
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
    if (!gameInit) {
      gameInit = true;
      board = makeBoard($('#board'));
      $('#optHint').checked = opt.hint; $('#optAuto').checked = opt.auto; $('#optVoice').checked = Voice.enabled;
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
      Voice.say(last);
    }
    if (opt.auto && prev && prev.seq !== s.seq) autoMark();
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
      bar.append(\`🎉 \${phase} : \`, ...winnersChips(s.winners).map((c) => { c.style.color = 'var(--text)'; return c; }));
      if (wonSeen !== key) {
        wonSeen = key;
        if (iWon) {
          confetti(130);
          const ov = $('#overlay'); ov.innerHTML = ''; ov.classList.remove('hidden');
          ov.append(h('h1', { text: '🏆 BRAVO !' }), h('div', { class: 'display', style: 'font-size:2rem;color:var(--text)', text: \`Tu as gagné la \${phase} !\` }),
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
          s.results.forEach((r) => list.append(h('div', {}, \`\${r.phase} : \`, r.winners.length ? winnersChips(r.winners) : '—')));
          ov.append(list, h('button', { class: 'btn big', style: 'max-width:320px', text: 'FERMER', onclick: () => ov.classList.add('hidden') }));
        }
      } else if (wonSeen.startsWith('w')) { wonSeen = ''; $('#overlay').classList.add('hidden'); }
    }
    refresh();
  }

  /* ============ SUIVI (partie en réel) ============ */
  function startSpectator() {
    show('specView');
    const board = makeBoard($('#specBoard'));
    $('#specVoice').checked = Voice.enabled;
    if (!Voice.supported) $('#specVoice').parentElement.classList.add('hidden');
    $('#specVoice').onchange = (e) => { if (e.target.checked !== Voice.enabled) Voice.toggle(); };
    let prevSeq = null;
    connectSSE(\`/api/games/\${code}/events?role=spectator\`, (s) => {
      const phase = s.program[s.phaseIdx];
      const last = s.drawn[s.drawn.length - 1];
      $('#specPhase').textContent = s.state === 'lobby' ? 'EN ATTENTE' : s.state === 'ended' ? 'TERMINÉ' : phase;
      $('#specCount').textContent = s.drawn.length;
      const big = $('#specBall');
      big.textContent = s.drawing ? '…' : (last || '--');
      if (!s.drawing && prevSeq !== null && prevSeq !== s.seq && last) {
        big.classList.remove('pop'); void big.offsetWidth; big.classList.add('pop');
        if (navigator.vibrate) navigator.vibrate(60);
        Voice.say(last);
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
    if (idle > 12 * 3600e3 || (g.state === 'ended' && idle > 3 * 3600e3)) { clearTimers(g); games.delete(code); }
  }
}, 10 * 60e3).unref();

server.listen(PORT, () => console.log(`Loto Live prêt sur http://localhost:${PORT}`));
process.on('SIGTERM', () => server.close(() => process.exit(0)));
