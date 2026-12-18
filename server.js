'use strict';
/* =====================================================================
 * RIVAL BLOCKS — multiplayer server (Node + Socket.io)
 *
 * Model: "validated relay".
 *  - Clients own their own movement (low latency) and send ~20 Hz state.
 *  - The SERVER owns: rooms, teams, round state machine, HP, damage
 *    numbers, kills, scores and win conditions.
 *  - Clients report hits ("I hit X with weapon W"). The server validates:
 *      * round is live, both players alive, different teams
 *      * weapon is in the attacker's declared loadout
 *      * distance between last-known positions <= weapon range (+ slack)
 *      * fire-rate via a token bucket (stops "infinite fire rate" cheats)
 *    and then computes the damage itself from its own weapon table.
 *  - Known limits: headshot flag and exact aim are client-reported, ammo
 *    is not tracked server-side. Fine for a friends/duel game; a ranked
 *    game would need server-side raycasts against map geometry.
 *
 * Run:  npm install && npm start     (http://localhost:3000)
 * ===================================================================== */
const http = require('http');
const fs = require('fs');
const path = require('path');
const { Server } = require('socket.io');

const crypto = require('crypto');
const PORT = process.env.PORT || 3000;
/* Admin credentials: override with ADMIN_USER / ADMIN_PASS env vars in production. */
const ADMIN_USER = (process.env.ADMIN_USER || 'sonic_132917').toLowerCase();
const ADMIN_PASS = process.env.ADMIN_PASS || 'Sonicimr_Admin2';
const sha = (v) => crypto.createHash('sha256').update(String(v)).digest();
const safeEq = (a, b) => crypto.timingSafeEqual(sha(a), sha(b));
const FX_CMDS = new Set(['bombbox', 'nukebox', 'blockrain', 'grow', 'giant', 'shrink', 'size', 'normal', 'rainbowify', 'unrainbow', 'fire', 'sparkles', 'unfx', 'fling', 'explode', 'jail', 'unjail', 'speed', 'jump', 'fly', 'nuke', 'gravity', 'boombox', 'float', 'unfloat', 'crops', 'sky', 'disco', 'shockwave', 'burst', 'mutate']);
const INDEX = path.join(__dirname, 'index.html');

/* ---------- tiny static server (index.html only, no path traversal) ---------- */
const httpServer = http.createServer((req, res) => {
  const url = (req.url || '/').split('?')[0];
  if (url === '/' || url === '/index.html') {
    fs.readFile(INDEX, (err, buf) => {
      if (err) { res.writeHead(500); return res.end('index.html missing next to server.js'); }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
      res.end(buf);
    });
  } else if (url === '/health') {
    res.writeHead(200); res.end('ok');
  } else {
    res.writeHead(404); res.end('Not found');
  }
});

const io = new Server(httpServer, {
  cors: { origin: '*' },          // tighten this to your domain in production
  pingInterval: 10000,
  pingTimeout: 8000,
});

/* ---------- shared rules (KEEP IN SYNC with WEAPONS in index.html) ---------- */
const WEAPONS = {
  ar:       { dmg: 17, head: 1.6, interval: 0.095, range: 90 },
  burst:    { dmg: 24, head: 1.7, interval: 0.065, range: 100 },
  sniper:   { dmg: 78, head: 2.2, interval: 1.15,  range: 200 },
  revolver: { dmg: 46, head: 1.8, interval: 0.42,  range: 70 },
  uzi:      { dmg: 10, head: 1.5, interval: 0.052, range: 45 },
  katana:   { dmg: 48, head: 1.0, interval: 0.55,  range: 8 },   // range includes the dash-lunge
  /* weapon-crate weapons */
  carbine:  { dmg: 15, head: 1.6, interval: 0.085, range: 80 },
  dmr:      { dmg: 36, head: 1.9, interval: 0.3,   range: 130 },
  lmg:      { dmg: 14, head: 1.5, interval: 0.075, range: 85 },
  railgun:  { dmg: 95, head: 1.5, interval: 1.5,   range: 220 },
  voidburst:{ dmg: 30, head: 1.7, interval: 0.05,  range: 110 },
  tacpistol:{ dmg: 22, head: 1.6, interval: 0.16,  range: 55 },
  mpistol:  { dmg: 9,  head: 1.5, interval: 0.045, range: 38 },
  handcannon:{ dmg: 62, head: 1.9, interval: 0.55, range: 75 },
  goldeagle:{ dmg: 54, head: 1.8, interval: 0.3,   range: 80 },
  plasma:   { dmg: 20, head: 1.5, interval: 0.11,  range: 70 },
};
const PRIMARY = ['ar', 'burst', 'sniper', 'carbine', 'dmr', 'lmg', 'railgun', 'voidburst'];
const SECONDARY = ['revolver', 'uzi', 'tacpistol', 'mpistol', 'handcannon', 'goldeagle', 'plasma'];
const MAPS = ['neon', 'sunset', 'yard', 'frozen', 'lava', 'desert', 'jungle', 'candy', 'space', 'haunted', 'reef', 'toxic', 'cloud', 'arcade', 'city', 'autumn', 'palace', 'crystal', 'west'];
const WIN_SCORE = 5;
const COUNTDOWN_MS = 3200;
const COUNTDOWN_FIRST_MS = 8000;   // longer first countdown so the spawn cutscene can play
const LIVE_MS = 75000;
const ROUND_END_MS = 3200;
const SPAWNS = { 0: [[-5, 17], [5, 17]], 1: [[5, -17], [-5, -17]] };

/* ---------- state ---------- */
const rooms = new Map();

const num = (v, d = 0) => (typeof v === 'number' && isFinite(v) ? v : d);
const clampN = (v, a, b) => Math.max(a, Math.min(b, v));
const cleanName = (n) => String(n || 'Player').replace(/[^\w \-]/g, '').trim().slice(0, 14) || 'Player';

function makeCode() {
  const letters = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  for (let tries = 0; tries < 50; tries++) {
    let c = '';
    for (let i = 0; i < 4; i++) c += letters[(Math.random() * letters.length) | 0];
    if (!rooms.has(c)) return c;
  }
  return null;
}
const cap = (r) => (r.mode === 'arcade' ? r.max : r.mode === '2v2' ? 4 : 2);
/* ---------------- arcade rooms (real players, no bots): Bomb Tag · Floor Is Lava · Spleef · Battle Royale ----------------
   Bomb/Lava/Spleef: the HOST's client runs the rules and reports kills (arcKill/arcWin) + visual state (arc relay).
   Battle Royale: fully server-side (storm + damage), players fight with their normal loadouts. */
const ARCS = ['bomb', 'lava', 'spleef', 'br'];
const ARC_LIVE_MS = { bomb: 90000, lava: 90000, spleef: 120000, br: 480000 };
const ARC_MAXP = { bomb: 16, lava: 16, spleef: 16, br: 24 };
const ARC_AX = 600, BR_C = { x: 1500, z: 0 }, BR_HALF = 300;
const mulb = (a) => () => { a |= 0; a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
/* storm schedule, identical to the client's: [hold s, shrink s, end radius, damage per second] */
function brStages(seed) {
  const rng = mulb(seed || 1), plan = [[45, 40, 170, 1], [35, 30, 95, 2], [25, 25, 45, 4], [20, 20, 18, 7], [15, 15, 0, 10]], out = []; let c = { x: 0, z: 0 }, rad = 285, t = 0;
  plan.forEach((p) => { const nr = p[2], ang = rng() * Math.PI * 2, d = Math.max(0, rad - nr) * 0.8 * Math.sqrt(rng()), nc = { x: c.x + Math.cos(ang) * d, z: c.z + Math.sin(ang) * d }; out.push({ t0: t, t1: t + p[0], t2: t + p[0] + p[1], c0: c, r0: rad, c1: nc, r1: nr, dps: p[3] }); t += p[0] + p[1]; c = nc; rad = nr; });
  return out;
}
function brStorm(st, t) {
  for (let i = 0; i < st.length; i++) { const s = st[i]; if (t < s.t1) return { x: s.c0.x, z: s.c0.z, r: s.r0, dps: s.dps, i }; if (t < s.t2) { const k = (t - s.t1) / (s.t2 - s.t1); return { x: s.c0.x + (s.c1.x - s.c0.x) * k, z: s.c0.z + (s.c1.z - s.c0.z) * k, r: s.r0 + (s.r1 - s.r0) * k, dps: s.dps, i }; } }
  const l = st[st.length - 1]; return { x: l.c1.x, z: l.c1.z, r: 0, dps: 12, i: st.length };
}

function cleanLoadout(l) {
  const p = Array.isArray(l) ? l : [];
  return [PRIMARY.includes(p[0]) ? p[0] : 'ar', SECONDARY.includes(p[1]) ? p[1] : 'revolver', 'katana'];
}

/* ---------- cosmetics (colours / pattern / accessories) are validated, then relayed so everyone sees them ---------- */
const HEXRE = /^#[0-9a-fA-F]{6}$/, COS_PATS = ['solid', 'stripes', 'carbon', 'glitch', 'lava'], COS_ACCS = ['headband', 'headphones', 'halo', 'crown'];
function cleanCos(c) {
  c = c && typeof c === 'object' ? c : {};
  const hx = (v, d) => (typeof v === 'string' && HEXRE.test(v) ? v.toLowerCase() : d);
  return {
    a: hx(c.a, null), b: hx(c.b, null), s: hx(c.s, '#f1c27d'), t: hx(c.t, null),
    p: COS_PATS.includes(c.p) ? c.p : 'solid',
    x: (Array.isArray(c.x) ? c.x : []).filter((v, i, ar) => COS_ACCS.includes(v) && ar.indexOf(v) === i).slice(0, 3),
  };
}

/* ---------------- VIP list (admin-managed by username) ----------------
   VIP players get a mini panel in online matches: god mode (enforced here), infinite ammo / flight (client side),
   and may host ONE "VIP Event" (key rain) at a time. Saved to vips.json (ephemeral on free Render disks).
   NOTE: names are not authenticated in this game, so anyone could type a VIP's name; fine for friends, not for strangers. */
const VIP_FILE = path.join(__dirname, 'vips.json');
let VIPS = new Map();
try { const a = JSON.parse(fs.readFileSync(VIP_FILE, 'utf8')); if (Array.isArray(a)) a.slice(0, 200).forEach((v) => { if (v && typeof v.name === 'string' && v.name) VIPS.set(v.name.toLowerCase(), { name: v.name.slice(0, 14), gifted: !!v.gifted }); }); } catch (e) { VIPS = new Map(); }
let vipTimer = null;
const saveVips = () => { clearTimeout(vipTimer); vipTimer = setTimeout(() => { try { fs.writeFileSync(VIP_FILE, JSON.stringify([...VIPS.values()])); } catch (e) { /* read-only disk: memory only */ } }, 600); };
const VIP_GIFT = 500000, isVipName = (n) => VIPS.has(String(n || '').toLowerCase());
function vipStatus(socket, p) {
  if (!socket || !p) return; let gift = 0; const v = VIPS.get(p.name.toLowerCase());
  if (p.vip && v && !v.gifted) { v.gifted = true; gift = VIP_GIFT; saveVips(); }
  socket.emit('vipStatus', { vip: !!p.vip, gift });
}

/* ---------------- username ownership ----------------
   A registered account "claims" its name (claimName) and the server remembers WHICH browser owns it (token hash only).
   Nobody else can join/create a room under a claimed name, nobody can use a name another player is using right now,
   and VIP perks are only given to the browser that owns the VIP name. */
const NAMES_FILE = path.join(__dirname, 'names.json');
let NAMES = {};
try { NAMES = JSON.parse(fs.readFileSync(NAMES_FILE, 'utf8')) || {}; } catch (e) { NAMES = {}; }
let namesTimer = null;
const saveNames = () => { clearTimeout(namesTimer); namesTimer = setTimeout(() => { try { fs.writeFileSync(NAMES_FILE, JSON.stringify(NAMES)); } catch (e) { /* read-only disk: memory only */ } }, 600); };
const NAME_RESERVED = new Set(['sonic_132917', 'admin', 'administrator', 'server']), NAME_DEFAULT = new Set(['guest', 'player']);
function nameInUse(socket, nm) {
  const l = nm.toLowerCase();
  for (const r of rooms.values()) for (const p of r.players.values()) { if (p.id === socket.id || p.name.toLowerCase() !== l) continue; if (socket.data.lb && p.lb === socket.data.lb) continue; return true; }
  return false;
}
function nameGate(socket, raw) {
  let nm = cleanName(raw); const l = nm.toLowerCase();
  if (socket.data.admin) return { ok: true, name: nm };
  if (NAME_RESERVED.has(l)) return { ok: false, error: 'That username is reserved — pick a different name.' };
  const own = NAMES[l];
  if (own && own !== socket.data.lb) return { ok: false, error: 'Username "' + nm + '" is taken — it belongs to another player. Pick a different name.' };
  if (NAME_DEFAULT.has(l)) { let n = 1, cand = nm; while (nameInUse(socket, cand)) { n++; cand = (nm + n).slice(0, 14); } return { ok: true, name: cand }; }
  if (!own && nameInUse(socket, nm)) return { ok: false, error: 'Username "' + nm + '" is already being used by someone in a match. Pick a different name.' };
  return { ok: true, name: nm };
}
const isVipFor = (name, lb) => { const l = String(name || '').toLowerCase(); return !!(lb && VIPS.has(l) && NAMES[l] === lb); };

/* ---------------- feedback inbox (players send, only the admin reads) ---------------- */
const FB_FILE = path.join(__dirname, 'feedback.json');
let FB = [];
try { FB = JSON.parse(fs.readFileSync(FB_FILE, 'utf8')) || []; if (!Array.isArray(FB)) FB = []; } catch (e) { FB = []; }
let fbTimer = null;
const saveFB = () => { clearTimeout(fbTimer); fbTimer = setTimeout(() => { try { fs.writeFileSync(FB_FILE, JSON.stringify(FB)); } catch (e) { /* read-only disk: memory only */ } }, 800); };
const FB_CATS = ['bug', 'idea', 'weapon', 'other'];

function newPlayer(socket, name, team, loadout, cos) {
  return {
    id: socket.id, name: cleanName(name), vip: isVipFor(cleanName(name), socket.data.lb), team, loadout: cleanLoadout(loadout), cos: cleanCos(cos), lb: socket.data.lb || null, vipUntil: 0,
    hp: 100, alive: true, god: false, kills: 0, deaths: 0, dmg: 0,
    x: 0, y: 0, z: 0, yaw: 0, pitch: 0, w: 0, f: 0,
    bucket: {}, // per-weapon token bucket {tokens,last}
  };
}

function publicRoom(r) {
  return {
    code: r.code, name: r.name, hostId: r.hostId, mode: r.mode, map: r.map, phase: r.phase, arc: r.arc || null, max: cap(r),
    players: [...r.players.values()].map((p) => ({ id: p.id, name: p.name, team: p.team, cos: p.cos })),
  };
}
const emitRoom = (r) => io.to(r.code).emit('room', publicRoom(r));

function pickTeam(r) {
  if (r.mode === 'arcade') return r.tc++;
  let a = 0, b = 0;
  r.players.forEach((p) => (p.team === 0 ? a++ : b++));
  return a <= b ? 0 : 1;
}


function arcSpawns(r) {
  const out = {}, list = [...r.players.values()], n = list.length;
  if (r.arc === 'br') { const rng = mulb((r.seed || 1) + 77); list.forEach((p) => { const a = rng() * Math.PI * 2, d = 215 + rng() * 40; p.x = BR_C.x + Math.cos(a) * d; p.z = BR_C.z + Math.sin(a) * d; p.y = 110; out[p.id] = { x: p.x, y: 110, z: p.z, yaw: Math.atan2(-(BR_C.x - p.x), -(BR_C.z - p.z)) }; }); return out; }
  list.forEach((p, i) => {
    const a = (i / n) * Math.PI * 2 + 0.4; let x, z, yaw;
    if (r.arc === 'bomb') { x = ARC_AX + Math.cos(a) * 9; z = Math.sin(a) * 9; yaw = Math.atan2(-(ARC_AX - x), -(0 - z)); }
    else if (r.arc === 'lava') { x = ARC_AX + Math.cos(a) * 4.5; z = Math.sin(a) * 4.5; yaw = Math.atan2(-(ARC_AX + 11 - x), -(0 - z)); }
    else { x = ARC_AX + Math.cos(a) * 5; z = Math.sin(a) * 5; yaw = Math.atan2(-(ARC_AX - x), -(0 - z)); }
    p.x = x; p.y = 0; p.z = z; out[p.id] = { x, y: 0, z, yaw };
  });
  return out;
}
function arcStartRound(r) {
  r.round = 1; r.phase = 'countdown'; r.matchOver = false; r.arcWinner = null; r.stormT = 0;
  const cd = r.arc === 'br' ? 12000 : 8000; r.deadline = Date.now() + cd;
  r.players.forEach((p) => { p.hp = 100; p.alive = true; p.god = false; });
  io.to(r.code).emit('roundStart', { round: 1, scores: [0, 0], spawns: arcSpawns(r), cd: cd / 1000, arc: r.arc, seed: r.seed });
}
function arcFinish(r, winId, reason) {
  if (r.phase === 'roundEnd' || r.phase === 'lobby') return;
  r.phase = 'roundEnd'; r.deadline = Date.now() + ROUND_END_MS + 800; r.matchOver = true; r.arcWinner = winId || null;
  io.to(r.code).emit('roundEnd', { win: -1, scores: [0, 0], reason, winner: winId || null });
}
function arcCheck(r) {
  if (r.mode !== 'arcade' || r.phase !== 'live') return;
  const al = [...r.players.values()].filter((p) => p.alive);
  if (al.length <= 1) arcFinish(r, al.length ? al[0].id : null, 'elim');
}
function finishArcade(r) {
  const stats = [...r.players.values()].map((p) => ({ id: p.id, name: p.name, team: p.team, k: p.kills, d: p.deaths, dmg: p.dmg }));
  if (r.players.size >= 2) r.players.forEach((p) => { lbAdd(p, 'm'); if (p.id === r.arcWinner) lbAdd(p, 'w'); });
  io.to(r.code).emit('matchEnd', { win: -1, scores: [0, 0], stats, arcWinner: r.arcWinner });
  r.phase = 'lobby'; r.matchOver = false; r.players.forEach((p) => { p.alive = true; p.hp = 100; p.god = false; }); emitRoom(r);
}
function brTick(r, now) {
  if (r.arc !== 'br' || r.phase !== 'live') return;
  const t = (now - r.liveAt) / 1000, s = brStorm(r.stages, t);
  if (now - (r.stormLast || 0) < 1000) return; r.stormLast = now;
  r.players.forEach((p) => {
    if (!p.alive || p.y > 60) return;           // still gliding down from the drop
    if (Math.hypot(p.x - BR_C.x - s.x, p.z - BR_C.z - s.z) <= s.r) return;
    if (p.god) return; const amt = Math.round(s.dps); p.hp = Math.max(0, p.hp - amt);
    io.to(r.code).emit('dmg', { t: p.id, a: p.id, hp: p.hp, amt, h: 0, w: 'storm' });
    if (p.hp <= 0) { p.alive = false; p.deaths++; lbAdd(p, 'd'); io.to(r.code).emit('kill', { v: p.id, a: null, w: 'STORM', h: 0 }); arcCheck(r); }
  });
}

/* ---------- round state machine ---------- */
function startRound(r) {
  r.round++;
  r.phase = 'countdown';
  const cd = r.round === 1 ? COUNTDOWN_FIRST_MS : COUNTDOWN_MS;
  r.deadline = Date.now() + cd;
  const spawns = {};
  [0, 1].forEach((team) => {
    let i = 0;
    r.players.forEach((p) => {
      if (p.team !== team) return;
      const s = SPAWNS[team][i % SPAWNS[team].length];
      i++;
      p.hp = 100; p.alive = true;
      p.x = s[0]; p.y = 0; p.z = s[1];
      spawns[p.id] = { x: s[0], y: 0, z: s[1], yaw: team === 0 ? 0 : Math.PI };
    });
  });
  io.to(r.code).emit('roundStart', { round: r.round, scores: r.scores.slice(), spawns, cd: cd / 1000 });
}

function endRound(r, win, reason) {
  if (r.phase === 'roundEnd' || r.phase === 'lobby') return;
  r.phase = 'roundEnd';
  r.deadline = Date.now() + ROUND_END_MS;
  if (win >= 0) {
    r.scores[win]++;
    if (r.scores[win] >= WIN_SCORE) r.matchOver = true;
  }
  io.to(r.code).emit('roundEnd', { win, scores: r.scores.slice(), reason });
}

function checkRoundEnd(r) {
  if (r.mode === 'arcade') return arcCheck(r);
  if (r.phase !== 'live') return;
  const alive = [0, 0];
  r.players.forEach((p) => { if (p.alive) alive[p.team]++; });
  if (alive[0] === 0 && alive[1] === 0) endRound(r, -1, 'draw');
  else if (alive[0] === 0) endRound(r, 1, 'elim');
  else if (alive[1] === 0) endRound(r, 0, 'elim');
}

function timeoutRound(r) {
  if (r.mode === 'arcade') { const al = [...r.players.values()].filter((p) => p.alive).sort((a, b) => b.hp - a.hp); return arcFinish(r, r.arc === 'br' && al.length ? al[0].id : null, 'time'); }
  const hp = [0, 0];
  r.players.forEach((p) => { if (p.alive) hp[p.team] += p.hp; });
  endRound(r, hp[0] === hp[1] ? -1 : hp[0] > hp[1] ? 0 : 1, 'time');
}

function finishMatch(r) {
  const stats = [...r.players.values()].map((p) => ({
    id: p.id, name: p.name, team: p.team, k: p.kills, d: p.deaths, dmg: p.dmg,
  }));
  { const wt = r.scores[0] > r.scores[1] ? 0 : 1; if (r.players.size >= 2) r.players.forEach((p) => { lbAdd(p, 'm'); if (p.team === wt) lbAdd(p, 'w'); }); }
  io.to(r.code).emit('matchEnd', { win: r.scores[0] > r.scores[1] ? 0 : 1, scores: r.scores.slice(), stats });
  r.phase = 'lobby';
  r.matchOver = false;
  emitRoom(r);
}

function applyDamage(r, a, v, wid, head, lunge) {
  if (v.god || (v.vipUntil && Date.now() < v.vipUntil)) return;   // admin god mode / VIP event god mode
  const W = WEAPONS[wid];
  const amt = Math.round(W.dmg * (head ? W.head : 1) * (lunge ? 1.35 : 1));
  v.hp = Math.max(0, v.hp - amt);
  a.dmg += amt;
  io.to(r.code).emit('dmg', { t: v.id, a: a.id, hp: v.hp, amt, h: head ? 1 : 0, w: wid });
  if (v.hp <= 0) {
    v.alive = false; v.deaths++; a.kills++;
    if (a.id !== v.id) lbAdd(a, 'k'); lbAdd(v, 'd');
    io.to(r.code).emit('kill', { v: v.id, a: a.id, w: wid, h: head ? 1 : 0 });
    checkRoundEnd(r);
  }
}

/* ---- awakening abilities (V18): server checks range, cooldown and team before any damage ---- */
const ABIL = { surge: { dmg: 22, range: 14, cd: 12, max: 8 }, cannon: { dmg: 55, range: 50, cd: 7, max: 3 }, barrage: { dmg: 7, range: 26, cd: 11, max: 18 }, rocket: { dmg: 40, range: 12, cd: 9, max: 6 }, axe: { dmg: 60, range: 6.5, cd: 5, max: 3 } };
function abilityDamage(r, a, v, k, amt) {
  if (v.god || (v.vipUntil && Date.now() < v.vipUntil)) return;
  v.hp = Math.max(0, v.hp - amt); a.dmg += amt;
  io.to(r.code).emit('dmg', { t: v.id, a: a.id, hp: v.hp, amt, h: 0, w: k });
  if (v.hp <= 0) { v.alive = false; v.deaths++; a.kills++; if (a.id !== v.id) lbAdd(a, 'k'); lbAdd(v, 'd'); io.to(r.code).emit('kill', { v: v.id, a: a.id, w: k, h: 0 }); checkRoundEnd(r); }
}

/* token bucket: allows small network bursts but caps sustained fire rate */
function allowShot(p, wid) {
  const W = WEAPONS[wid];
  const now = Date.now();
  const b = p.bucket[wid] || (p.bucket[wid] = { tokens: 3, last: now });
  b.tokens = Math.min(3, b.tokens + (now - b.last) / (W.interval * 800));
  b.last = now;
  if (b.tokens < 1) return false;
  b.tokens -= 1;
  return true;
}

function removePlayer(socket) {
  const code = socket.data.room;
  if (!code) return;
  socket.leave(code);
  socket.data.room = null;
  const r = rooms.get(code);
  if (!r) return;
  const leaving = r.players.get(socket.id), wasHost = r.hostId === socket.id;
  r.players.delete(socket.id);
  if (r.players.size === 0) { rooms.delete(code); return; }
  if (r.hostId === socket.id) r.hostId = r.players.keys().next().value;
  io.to(code).emit('playerLeft', { id: socket.id });
  if (r.mode === 'arcade' && r.phase !== 'lobby') {
    if (leaving && leaving.alive) { leaving.alive = false; io.to(code).emit('kill', { v: socket.id, a: null, w: 'LEFT', h: 0 }); }
    if (r.phase === 'live' || r.phase === 'countdown') {
      if (r.players.size < 2) arcFinish(r.phase === 'live' ? r : Object.assign(r, { phase: 'live' }), r.players.keys().next().value, 'forfeit');
      else if (wasHost && r.arc !== 'br') arcFinish(Object.assign(r, { phase: 'live' }), null, 'host left');
      else arcCheck(r);
    }
    emitRoom(r); return;
  }
  if (r.phase !== 'lobby') {
    const teams = [0, 0];
    r.players.forEach((p) => teams[p.team]++);
    if (teams[0] === 0 || teams[1] === 0) {
      r.scores[teams[0] === 0 ? 1 : 0] = WIN_SCORE; // remaining team wins by forfeit
      finishMatch(r);
      return;
    }
    checkRoundEnd(r);
  }
  emitRoom(r);
}

/* ---------- public room list (server browser) ---------- */

/* ---------------- community games (published Studio places) ----------------
   Stored in memory and mirrored to games.json. NOTE: on hosts with an ephemeral disk (Render free tier)
   the file is wiped on redeploy/restart; attach a persistent disk or move this to a database for permanence. */
const GAMES_FILE = path.join(__dirname, 'games.json');
let GAMES = [];
try { GAMES = JSON.parse(fs.readFileSync(GAMES_FILE, 'utf8')); if (!Array.isArray(GAMES)) GAMES = []; } catch (e) { GAMES = []; }
let gamesTimer = null;
const saveGames = () => { clearTimeout(gamesTimer); gamesTimer = setTimeout(() => { try { fs.writeFileSync(GAMES_FILE, JSON.stringify(GAMES)); } catch (e) { /* read-only disk: keep going in memory */ } }, 800); };
const G_TYPES = ['block', 'cyl', 'ramp', 'sphere', 'pad', 'spawn', 'hazard', 'goal', 'dummy'];
const G_BEH = ['Normal', 'BouncePad', 'KillBrick', 'Checkpoint', 'SpeedBoost', 'StealObjective', 'Goal'];
const G_MODES = ['duel', 'obby', 'survive', 'steal'];
const gnum = (v, d, lo, hi) => { v = parseFloat(v); if (!isFinite(v)) v = d; return Math.min(hi, Math.max(lo, v)); };
const gtxt = (s, n) => String(s || '').replace(/[^\w \-!'.,?]/g, '').trim().slice(0, n);
const gHash = (tok) => crypto.createHash('sha256').update('rb:' + String(tok)).digest('hex').slice(0, 24);
/* strict re-validation: never trust the client, and never store anything but plain numbers/strings from a whitelist */
function cleanPlace(d) {
  if (!d || typeof d !== 'object' || !Array.isArray(d.parts) || d.parts.length < 1 || d.parts.length > 600) return null;
  const v3 = (a, dd, lo, hi) => [0, 1, 2].map((i) => gnum(a && a[i], dd[i], lo, hi));
  const mids = new Set(), models = [];
  (Array.isArray(d.models) ? d.models : []).slice(0, 200).forEach((m) => { if (m && /^m\d{1,6}$/.test(m.id)) { mids.add(m.id); models.push({ id: m.id, name: gtxt(m.name, 40) || 'Model', locked: false, hidden: !!m.hidden }); } });
  const seen = new Set(), parts = [];
  d.parts.forEach((p) => {
    if (!p || !G_TYPES.includes(p.type) || !/^p\d{1,6}$/.test(p.id) || seen.has(p.id)) return; seen.add(p.id);
    parts.push({ id: p.id, name: gtxt(p.name, 40) || p.type, type: p.type, pos: v3(p.pos, [0, 0, 0], -500, 500), size: v3(p.size, [1, 1, 1], 0.05, 200), rot: v3(p.rot, [0, 0, 0], -360, 360), color: /^#[0-9a-f]{6}$/i.test(p.color) ? p.color.toLowerCase() : '#8a93a6', glow: gnum(p.glow, 0, 0, 3), tr: gnum(p.tr, 0, 0, 0.95), anch: p.anch !== false, solid: p.solid !== false, beh: G_BEH.includes(p.beh) ? p.beh : 'Normal', team: p.team === 1 ? 1 : 0, parent: mids.has(p.parent) ? p.parent : null, locked: false, hidden: !!p.hidden });
  });
  if (!parts.length) return null;
  const r = d.rules || {};
  return { v: 1, parts, models: models.filter((m) => parts.some((p) => p.parent === m.id)), rules: { mode: G_MODES.includes(r.mode) ? r.mode : 'duel', win: Math.round(gnum(r.win, 5, 1, 9999)), time: Math.round(gnum(r.time, 0, 0, 9999)), grav: gnum(r.grav, 1, 0.2, 2.5), speed: gnum(r.speed, 1, 0.4, 2.5), admin: r.admin !== false, spawns: r.spawns !== false } };
}
const gameSummary = (g, ownerHash, isAdmin) => ({ id: g.id, name: g.name, desc: g.desc, author: g.author, mode: g.data.rules.mode, parts: g.data.parts.length, plays: g.plays, likes: g.voters.length, ts: g.ts, liked: !!ownerHash && g.voters.includes(ownerHash), mine: !!ownerHash && g.owner === ownerHash, canDel: isAdmin || (!!ownerHash && g.owner === ownerHash) });

/* ---------------- leaderboard (server-tallied from real online matches) ----------------
   Identity = a random per-browser token (sent once with 'identify'); only its hash is stored. Mirrored to leaderboard.json
   (ephemeral on hosts with a temporary disk, like games.json). */
const LB_FILE = path.join(__dirname, 'leaderboard.json');
let LB = {};
try { LB = JSON.parse(fs.readFileSync(LB_FILE, 'utf8')) || {}; } catch (e) { LB = {}; }
let lbTimer = null;
const saveLB = () => { clearTimeout(lbTimer); lbTimer = setTimeout(() => { try { fs.writeFileSync(LB_FILE, JSON.stringify(LB)); } catch (e) { /* read-only disk */ } }, 1500); };
function lbAdd(p, field) {
  if (!p || !p.lb) return; let rec = LB[p.lb];
  if (!rec) { rec = LB[p.lb] = { n: p.name, k: 0, d: 0, w: 0, m: 0, ts: 0 }; const ks = Object.keys(LB); if (ks.length > 3000) { ks.sort((a, b) => (LB[a].k + LB[a].w * 5) - (LB[b].k + LB[b].w * 5)); for (let i = 0; i < 300; i++) delete LB[ks[i]]; } }
  rec.n = p.name; rec[field]++; rec.ts = Date.now(); saveLB();
}
function lbBoards(h) {
  const all = Object.keys(LB).map((k) => Object.assign({ id: k }, LB[k])), row = (x) => ({ n: x.n, k: x.k, d: x.d, w: x.w, m: x.m, me: x.id === h });
  const top = (arr, f, n) => arr.sort(f).slice(0, n).map(row);
  const kd = (x) => x.k / Math.max(1, x.d);
  const out = { kills: top(all.filter((x) => x.k > 0), (a, b) => b.k - a.k || a.d - b.d, 50), wins: top(all.filter((x) => x.w > 0), (a, b) => b.w - a.w || b.k - a.k, 50), kd: top(all.filter((x) => x.k + x.d >= 10), (a, b) => kd(b) - kd(a) || b.k - a.k, 50), players: all.length, me: null };
  const mine = LB[h]; if (mine) out.me = Object.assign({ rk: all.filter((x) => x.k > mine.k).length + 1, rw: all.filter((x) => x.w > mine.w).length + 1 }, { n: mine.n, k: mine.k, d: mine.d, w: mine.w, m: mine.m });
  return out;
}
const cleanRoomName = (n) => String(n || '').replace(/[^\w \-!'.]/g, '').trim().slice(0, 24);
function roomSummary(r) {
  const host = r.players.get(r.hostId);
  return { code: r.code, name: r.name, players: r.players.size, max: cap(r), map: r.map, mode: r.mode, arc: r.arc || null, phase: r.phase, host: host ? host.name : '?', pub: r.pub };
}
const roomListPublic = () => [...rooms.values()].filter((r) => r.pub).map(roomSummary);
const roomListAll = () => [...rooms.values()].map(roomSummary);
let lastRoomSig = '';
setInterval(() => {                       // push the list to browsing clients only when it changes
  const list = roomListPublic(), sig = JSON.stringify(list);
  if (sig !== lastRoomSig) { lastRoomSig = sig; io.to('__browser').emit('roomList', list); }
}, 1000);

/* ---------- sockets ---------- */
/* ---------- friends & presence (in-memory; a server restart clears pending requests) ---------- */
const users = new Map();     // friend code -> socket id
const inbox = new Map();     // friend code -> requests / acceptances waiting for them to come online
const watchers = new Map();  // friend code -> Set(socket ids that want its presence)
const lastPres = new Map();  // friend code -> last presence JSON, for change detection
const FCODE = /^[A-Z0-9]{6}$/;
function sockOf(code) { const id = users.get(code); return id ? io.sockets.sockets.get(id) : null; }
function presenceOf(code) {
  const s = sockOf(code);
  if (!s) return { code, st: 'offline' };
  const r = rooms.get(s.data.room);
  if (!r) return { code, name: s.data.fname, st: 'menu' };
  return { code, name: s.data.fname, st: r.phase === 'lobby' ? 'lobby' : 'match', room: r.code, join: r.phase === 'lobby' && r.players.size < cap(r) };
}
function setWatch(socket, list) {
  (socket.data.watch || []).forEach((c) => { const w = watchers.get(c); if (w) w.delete(socket.id); });
  socket.data.watch = (Array.isArray(list) ? list : []).map((c) => String(c).toUpperCase()).filter((c) => FCODE.test(c)).slice(0, 100);
  socket.data.watch.forEach((c) => { if (!watchers.has(c)) watchers.set(c, new Set()); watchers.get(c).add(socket.id); });
}
function dropUser(socket) {
  const c = socket.data.fcode;
  if (c && users.get(c) === socket.id) users.delete(c);
  setWatch(socket, []);
}
function queueInbox(code, rec) {
  const q = inbox.get(code) || [];
  if (!q.some((x) => x.t === rec.t && x.from.code === rec.from.code)) q.push(rec);
  inbox.set(code, q.slice(-50));
}

io.on('connection', (socket) => {
  socket.data.room = null; socket.data.admin = false; socket.data.tries = 0; socket.data.lastChat = 0;

  socket.on('create', (data, cb) => {
    if (typeof cb !== 'function') return;
    data = data || {};
    const gate = nameGate(socket, data.name); if (!gate.ok) return cb({ ok: false, error: gate.error }); data.name = gate.name;
    removePlayer(socket);
    const code = makeCode();
    if (!code) return cb({ ok: false, error: 'Server busy, try again' });
    const r = {
      code, hostId: socket.id,
      name: cleanRoomName(data.room) || (cleanName(data.name) + "'s room"), pub: data.pub !== false,
      mode: data.mode === '2v2' ? '2v2' : data.mode === 'arcade' ? 'arcade' : '1v1',
      map: MAPS.includes(data.map) ? data.map : 'neon',
      players: new Map(), phase: 'lobby', round: 0, scores: [0, 0], deadline: 0, matchOver: false,
    };
    if (r.mode === 'arcade') { r.arc = ARCS.includes(data.arc) ? data.arc : 'bomb'; r.max = Math.max(2, Math.min(ARC_MAXP[r.arc], (data.max | 0) || 8)); r.tc = 1; }
    r.players.set(socket.id, newPlayer(socket, data.name, 0, data.loadout, data.cos));
    rooms.set(code, r);
    socket.join(code);
    socket.data.room = code;
    cb({ ok: true, id: socket.id, room: publicRoom(r) });
    vipStatus(socket, r.players.get(socket.id));
  });

  socket.on('join', (data, cb) => {
    if (typeof cb !== 'function') return;
    data = data || {};
    const code = String(data.code || '').toUpperCase().trim();
    const r = rooms.get(code);
    if (!r) return cb({ ok: false, error: 'Room not found' });
    if (r.phase !== 'lobby') return cb({ ok: false, error: 'Match already in progress' });
    if (r.players.size >= cap(r)) return cb({ ok: false, error: 'Room is full' });
    const gate = nameGate(socket, data.name); if (!gate.ok) return cb({ ok: false, error: gate.error }); data.name = gate.name;
    removePlayer(socket);
    r.players.set(socket.id, newPlayer(socket, data.name, pickTeam(r), data.loadout, data.cos));
    socket.join(code);
    socket.data.room = code;
    cb({ ok: true, id: socket.id, room: publicRoom(r) });
    vipStatus(socket, r.players.get(socket.id));
    emitRoom(r);
  });

  socket.on('config', (data) => {
    const r = rooms.get(socket.data.room);
    if (!r || r.hostId !== socket.id || r.phase !== 'lobby' || !data) return;
    if (MAPS.includes(data.map)) r.map = data.map;
    const oldMode = r.mode;
    if (r.mode !== 'arcade' && (data.mode === '1v1' || data.mode === '2v2') && (data.mode === '2v2' || r.players.size <= 2)) {
      r.mode = data.mode;
    }
    if (r.mode === 'arcade') { if (ARCS.includes(data.arc)) r.arc = data.arc; const mx = Math.max(2, r.players.size, Math.min(ARC_MAXP[r.arc], (data.max | 0) || r.max)); r.max = Math.min(mx, ARC_MAXP[r.arc]); }
    if (r.mode === '1v1' && oldMode !== '1v1') { let n = 0; r.players.forEach((p) => { p.team = n++ % 2; }); }
    emitRoom(r);
  });

  socket.on('team', (tm) => {
    const r = rooms.get(socket.data.room), p = r && r.players.get(socket.id);
    if (!p || r.phase !== 'lobby') return;
    tm = tm === 1 ? 1 : 0;
    const lim = r.mode === '2v2' ? 2 : 1;
    let n = 0; r.players.forEach((q) => { if (q.id !== p.id && q.team === tm) n++; });
    if (n >= lim) { socket.emit('err', 'That team is full'); return; }
    p.team = tm; emitRoom(r);
  });

  socket.on('cos', (c) => {
    const r = rooms.get(socket.data.room), p = r && r.players.get(socket.id);
    if (p && r.phase === 'lobby') { p.cos = cleanCos(c); emitRoom(r); }
  });

  socket.on('loadout', (l) => {
    const r = rooms.get(socket.data.room);
    const p = r && r.players.get(socket.id);
    if (p && r.phase === 'lobby') p.loadout = cleanLoadout(l);
  });

  socket.on('start', () => {
    const r = rooms.get(socket.data.room);
    if (!r || r.hostId !== socket.id || r.phase !== 'lobby') return;
    if (r.mode === 'arcade') {
      if (r.players.size < 2) { socket.emit('err', 'Need at least 2 players to start — wait for people to join.'); return; }
      r.scores = [0, 0]; r.round = 0; r.matchOver = false; r.seed = (Math.random() * 1e9) | 0; r.stages = brStages(r.seed);
      r.players.forEach((p) => { p.kills = 0; p.deaths = 0; p.dmg = 0; p.bucket = {}; });
      io.to(r.code).emit('start', { map: r.map, mode: 'arcade', arc: r.arc, seed: r.seed, players: [...r.players.values()].map((p) => ({ id: p.id, name: p.name, team: p.team, cos: p.cos })) });
      arcStartRound(r); return;
    }
    const t = [0, 0];
    r.players.forEach((p) => t[p.team]++);
    if (t[0] < 1 || t[1] < 1) {
      socket.emit('err', 'Need at least one player on each team');
      return;
    }
    r.scores = [0, 0]; r.round = 0; r.matchOver = false;
    r.players.forEach((p) => { p.kills = 0; p.deaths = 0; p.dmg = 0; p.bucket = {}; });
    io.to(r.code).emit('start', {
      map: r.map, mode: r.mode,
      players: [...r.players.values()].map((p) => ({ id: p.id, name: p.name, team: p.team, cos: p.cos })),
    });
    startRound(r);
  });

  socket.on('state', (s) => {
    const r = rooms.get(socket.data.room);
    const p = r && r.players.get(socket.id);
    if (!p || !s) return;
    const big = r.mode === 'arcade';
    p.x = clampN(num(s.x), big ? -3000 : -40, big ? 3000 : 40); p.y = clampN(num(s.y), big ? -80 : -5, big ? 260 : 30); p.z = clampN(num(s.z), big ? -3000 : -40, big ? 3000 : 40);
    p.yaw = num(s.r); p.pitch = clampN(num(s.p), -1.6, 1.6);
    p.w = num(s.w) | 0; p.f = num(s.f) | 0;
  });

  socket.on('fire', (d) => {
    const r = rooms.get(socket.data.room);
    const p = r && r.players.get(socket.id);
    if (!p || !d || !p.alive || (r.phase !== 'live')) return;
    if (!p.loadout.includes(d.w) || !Array.isArray(d.o) || !Array.isArray(d.d)) return;
    socket.to(r.code).emit('fire', { i: socket.id, o: d.o.slice(0, 3).map((n) => num(n)), d: d.d.slice(0, 3).map((n) => num(n)), w: d.w });
  });

  socket.on('hit', (d) => {
    const r = rooms.get(socket.data.room);
    if (!r || r.phase !== 'live' || !d) return;
    const a = r.players.get(socket.id);
    const v = r.players.get(d.t);
    const W = WEAPONS[d.w];
    if (!a || !v || !W || !a.alive || !v.alive || a.team === v.team) return;
    if (!a.loadout.includes(d.w)) return;
    const dist = Math.hypot(a.x - v.x, (a.y - v.y) * 0.5, a.z - v.z);
    if (dist > W.range + 4) return;                 // 4 m of latency slack
    if (!allowShot(a, d.w)) return;
    const head = d.h && d.w !== 'katana';
    applyDamage(r, a, v, d.w, !!head, d.w === 'katana' && !!d.L);
  });

  socket.on('ab', (d) => {
    const r = rooms.get(socket.data.room); if (!r || r.phase !== 'live' || !d) return;
    const a = r.players.get(socket.id), A = ABIL[d.k]; if (!a || !A || !a.alive) return;
    const now = Date.now(); a.abCd = a.abCd || {}; const used = a.abCd[d.k] || { t: 0, n: 0 };
    if (d.k === 'barrage') { if (now - used.t > A.cd * 850) { used.t = now; used.n = 0; } if (used.n >= A.max) return; }
    else { if (now - used.t < A.cd * 850) return; used.t = now; used.n = 0; }
    const ids = (Array.isArray(d.ids) ? d.ids : []).slice(0, A.max); let n = d.k === 'barrage' ? used.n : 0;
    for (const id of ids) {
      const v = r.players.get(id); if (!v || !v.alive || v.id === a.id || v.team === a.team) continue;
      if (Math.hypot(a.x - v.x, (a.y - v.y) * 0.5, a.z - v.z) > A.range + 4) continue;
      if (d.k === 'barrage' && n >= A.max) break; n++; abilityDamage(r, a, v, d.k, A.dmg);
    }
    if (d.k === 'barrage') used.n = n; a.abCd[d.k] = used;
  });

  /* --- server browser --- */
  socket.on('browse', (_d, cb) => { socket.join('__browser'); if (typeof cb === 'function') cb(roomListPublic()); });
  socket.on('unbrowse', () => socket.leave('__browser'));
  socket.on('identify', (d) => { if (d && d.token && String(d.token).length >= 8 && String(d.token).length <= 80) socket.data.lb = gHash(d.token); });
  socket.on('lbGet', (d, cb) => { if (typeof cb !== 'function') return; cb(lbBoards(d && d.token ? gHash(d.token) : '')); });
  /* --- VIP list: admin edits it, VIP players flip god mode --- */
  socket.on('vipGet', (_d, cb) => { if (typeof cb !== 'function') return; cb(socket.data.admin ? [...VIPS.values()].map((v) => v.name) : []); });
  socket.on('vipSet', (d, cb) => {
    cb = typeof cb === 'function' ? cb : () => {}; if (!socket.data.admin) return cb({ ok: false, error: 'Not authorised' });
    const next = new Map(); (Array.isArray(d && d.names) ? d.names : []).slice(0, 100).forEach((n) => { const nm = String(n || '').replace(/[^\w \-]/g, '').trim().slice(0, 14); if (!nm) return; const old = VIPS.get(nm.toLowerCase()); next.set(nm.toLowerCase(), { name: nm, gifted: old ? old.gifted : false }); });
    VIPS = next; saveVips();
    rooms.forEach((r) => r.players.forEach((p) => { const was = p.vip; p.vip = isVipFor(p.name, p.lb); if (p.vip === was) return; const s = io.sockets.sockets.get(p.id); if (!p.vip && !(s && s.data.admin)) p.god = false; vipStatus(s, p); }));
    cb({ ok: true, count: VIPS.size });
  });
  socket.on('claimName', (d, cb) => {
    cb = typeof cb === 'function' ? cb : () => {}; d = d || {}; const nm = cleanName(d.name), l = nm.toLowerCase(), h = socket.data.lb;
    if (!h) return cb({ ok: false, error: 'Not identified — reload the page' });
    if ((NAME_RESERVED.has(l) || NAME_DEFAULT.has(l)) && !socket.data.admin) return cb({ ok: false, error: 'That username is reserved' });
    const own = NAMES[l];
    if (own && own !== h) return cb({ ok: false, error: 'That username is taken — it belongs to another player' });
    if (!own && nameInUse(socket, nm)) return cb({ ok: false, error: 'That username is being used by someone right now' });
    if (d.check) return cb({ ok: true });
    if (!own) { if (Object.keys(NAMES).filter((k) => NAMES[k] === h).length >= 5) return cb({ ok: false, error: 'This device already owns 5 usernames' }); NAMES[l] = h; saveNames(); }
    rooms.forEach((r) => { const p = r.players.get(socket.id); if (!p) return; const was = p.vip; p.vip = isVipFor(p.name, p.lb); if (p.vip !== was) vipStatus(socket, p); });
    cb({ ok: true });
  });
  socket.on('nameRelease', (d, cb) => {
    cb = typeof cb === 'function' ? cb : () => {}; if (!socket.data.admin) return cb({ ok: false, error: 'Not authorised' });
    const l = cleanName(d && d.name).toLowerCase(); if (!NAMES[l]) return cb({ ok: false, error: 'Nobody owns that username' });
    delete NAMES[l]; saveNames();
    rooms.forEach((r) => r.players.forEach((p) => { if (p.name.toLowerCase() !== l) return; const was = p.vip; p.vip = false; p.god = false; if (was) vipStatus(io.sockets.sockets.get(p.id), p); }));
    cb({ ok: true });
  });
  socket.on('vipClaims', (_d, cb) => { if (typeof cb !== 'function') return; const o = {}; if (socket.data.admin) VIPS.forEach((v, l) => { o[l] = !!NAMES[l]; }); cb(o); });
  /* ---- feedback: anyone sends (rate-limited), only the admin can read / delete ---- */
  socket.on('feedbackSend', (d, cb) => {
    cb = typeof cb === 'function' ? cb : () => {}; d = d || {};
    const msg = String(d.msg || '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').trim().slice(0, 600);
    if (msg.length < 5) return cb({ ok: false, error: 'Write at least a few words.' });
    const now = Date.now(); if (socket.data.lastFb && now - socket.data.lastFb < 30000) return cb({ ok: false, error: 'Slow down — wait ' + Math.ceil((30000 - (now - socket.data.lastFb)) / 1000) + 's before sending more feedback.' });
    socket.data.lastFb = now;
    const cat = FB_CATS.includes(d.cat) ? d.cat : 'other', who = cleanName(d.name || 'Guest');
    FB.unshift({ id: now.toString(36) + Math.random().toString(36).slice(2, 6), t: now, cat, name: who, msg, read: false, reg: !!(socket.data.lb && Object.keys(NAMES).some((k) => NAMES[k] === socket.data.lb && k === who.toLowerCase())) });
    if (FB.length > 500) FB.length = 500; saveFB();
    io.sockets.sockets.forEach((s) => { if (s.data.admin) s.emit('feedbackNew', { unread: FB.filter((f) => !f.read).length }); });
    cb({ ok: true });
  });
  socket.on('feedbackGet', (_d, cb) => { if (typeof cb !== 'function') return; if (!socket.data.admin) return cb({ ok: false, error: 'Not authorised' }); cb({ ok: true, list: FB, unread: FB.filter((f) => !f.read).length }); });
  socket.on('feedbackMark', (d, cb) => {
    cb = typeof cb === 'function' ? cb : () => {}; if (!socket.data.admin) return cb({ ok: false, error: 'Not authorised' }); d = d || {};
    FB.forEach((f) => { if (d.all || f.id === d.id) f.read = d.read !== false; }); saveFB(); cb({ ok: true, unread: FB.filter((f) => !f.read).length });
  });
  socket.on('feedbackDel', (d, cb) => {
    cb = typeof cb === 'function' ? cb : () => {}; if (!socket.data.admin) return cb({ ok: false, error: 'Not authorised' }); d = d || {};
    if (d.all) FB = []; else FB = FB.filter((f) => f.id !== d.id); saveFB(); cb({ ok: true, unread: FB.filter((f) => !f.read).length });
  });
  /* ---- arcade (host runs Bomb/Lava/Spleef rules; the server validates and relays) ---- */
  const arcHost = () => { const r = rooms.get(socket.data.room); return r && r.mode === 'arcade' && r.arc !== 'br' && r.hostId === socket.id ? r : null; };
  socket.on('arcKill', (d) => {
    const r = arcHost(); if (!r || r.phase !== 'live' || !d) return; const v = r.players.get(String(d.v));
    if (!v || !v.alive) return; v.alive = false; v.deaths++;
    io.to(r.code).emit('kill', { v: v.id, a: null, w: String(d.w || '').toUpperCase().replace(/[^A-Z ]/g, '').slice(0, 12), h: 0 }); arcCheck(r);
  });
  socket.on('arcWin', (d) => {
    const r = arcHost(); if (!r || r.phase !== 'live' || r.arc !== 'lava' || !d) return; const v = r.players.get(String(d.id));
    if (v && v.alive) arcFinish(r, v.id, 'goal');
  });
  socket.on('arc', (d) => {
    const r = arcHost(); if (!r || !d) return;
    if (d.k === 'bomb') { if (r.arc === 'bomb' && r.players.has(String(d.id))) socket.to(r.code).emit('arc', { k: 'bomb', id: String(d.id), t: clampN(num(d.t), 0, 30) }); }
    else if (d.k === 'tile') { if (r.arc === 'spleef') socket.to(r.code).emit('arc', { k: 'tile', i: clampN(num(d.i) | 0, 0, 400) }); }
    else if (d.k === 'lava') { if (r.arc === 'lava') socket.to(r.code).emit('arc', { k: 'lava', y: clampN(num(d.y), -10, 120) }); }
  });
  socket.on('vipFlag', (d) => {
    const r = rooms.get(socket.data.room), p = r && r.players.get(socket.id);
    if (!p || !d || d.k !== 'god' || (!p.vip && !socket.data.admin)) return; p.god = !!d.on;
  });
  socket.on('lbReset', (_d, cb) => { if (typeof cb !== 'function') return; if (!socket.data.admin) return cb(false); LB = {}; saveLB(); cb(true); });

  /* --- community games: list / publish / play / like / delete --- */
  socket.on('gamesList', (d, cb) => {
    if (typeof cb !== 'function') return; const h = d && d.token ? gHash(d.token) : '';
    cb(GAMES.map((g) => gameSummary(g, h, socket.data.admin)));
  });
  socket.on('gamePublish', (d, cb) => {
    if (typeof cb !== 'function') return; if (!d || typeof d !== 'object') return cb({ ok: false, error: 'Bad request' });
    const now = Date.now(); if (now - (socket.data.lastPub || 0) < 15000) return cb({ ok: false, error: 'Slow down — wait a few seconds between publishes' });
    const name = gtxt(d.name, 32); if (name.length < 3) return cb({ ok: false, error: 'Give your game a name (3+ characters)' });
    if (!d.token || String(d.token).length < 8 || String(d.token).length > 80) return cb({ ok: false, error: 'Missing owner token' });
    let size = 0; try { size = JSON.stringify(d.data).length; } catch (e) { size = 1e9; } if (size > 400000) return cb({ ok: false, error: 'Game is too big' });
    const data = cleanPlace(d.data); if (!data) return cb({ ok: false, error: 'That place is empty or invalid' });
    const owner = gHash(d.token), author = cleanName(d.author), desc = gtxt(d.desc, 120);
    socket.data.lastPub = now;
    let g = GAMES.find((x) => x.owner === owner && x.name.toLowerCase() === name.toLowerCase());
    if (g) { g.data = data; g.desc = desc; g.author = author; g.ts = now; }
    else {
      if (GAMES.filter((x) => x.owner === owner).length >= 12) return cb({ ok: false, error: 'You can have at most 12 published games — delete one first' });
      g = { id: crypto.randomBytes(5).toString('hex'), name, desc, author, owner, data, plays: 0, voters: [], ts: now };
      GAMES.push(g);
      if (GAMES.length > 300) { GAMES.sort((a, b) => (b.plays + b.voters.length * 5) - (a.plays + a.voters.length * 5) || b.ts - a.ts); GAMES.length = 300; }
    }
    saveGames(); io.emit('gamesChanged'); cb({ ok: true, id: g.id, updated: !!g.plays });
  });
  socket.on('gameGet', (id, cb) => {
    if (typeof cb !== 'function') return; const g = GAMES.find((x) => x.id === String(id));
    if (!g) return cb({ ok: false, error: 'Game not found (it may have been removed)' });
    socket.data.played = socket.data.played || new Set(); if (!socket.data.played.has(g.id)) { socket.data.played.add(g.id); g.plays++; saveGames(); }
    cb({ ok: true, name: g.name, author: g.author, desc: g.desc, data: g.data });
  });
  socket.on('gameLike', (d, cb) => {
    if (typeof cb !== 'function' || !d || !d.token) return; const g = GAMES.find((x) => x.id === String(d.id)); if (!g) return cb({ ok: false });
    const h = gHash(d.token), i = g.voters.indexOf(h); if (i >= 0) g.voters.splice(i, 1); else if (g.voters.length < 5000) g.voters.push(h);
    saveGames(); cb({ ok: true, likes: g.voters.length, liked: g.voters.includes(h) });
  });
  socket.on('gameDelete', (d, cb) => {
    if (typeof cb !== 'function' || !d) return; const i = GAMES.findIndex((x) => x.id === String(d.id)); if (i < 0) return cb({ ok: false, error: 'Not found' });
    if (!(socket.data.admin || (d.token && GAMES[i].owner === gHash(d.token)))) return cb({ ok: false, error: 'Not your game' });
    GAMES.splice(i, 1); saveGames(); io.emit('gamesChanged'); cb({ ok: true });
  });

  /* --- chat (room scope, or "/g" global scope), 500 ms rate limit --- */
  socket.on('chat', (d) => {
    if (!d) return;
    const now = Date.now(); if (now - socket.data.lastChat < 500) return; socket.data.lastChat = now;
    const text = String(d.t || '').replace(/[\u0000-\u001f]/g, '').trim().slice(0, 140); if (!text) return;
    const r = rooms.get(socket.data.room), p = r && r.players.get(socket.id);
    const msg = { n: p ? p.name : 'Guest', t: text, a: socket.data.admin ? 1 : 0, g: d.g ? 1 : 0 };
    if (d.g) io.emit('chat', msg); else if (r) io.to(r.code).emit('chat', msg);
  });

  /* --- admin (re-checked on the server; max 5 login attempts per connection) --- */
  socket.on('adminLogin', (d, cb) => {
    if (typeof cb !== 'function') return;
    if (!d || ++socket.data.tries > 5) return cb(false);
    const uu = String(d.u || '').trim().toLowerCase(), ok = safeEq(uu, ADMIN_USER) && safeEq(d.p || '', ADMIN_PASS);
    socket.data.admin = !!ok; cb(!!ok);
  });
  socket.on('admin', (d, cb) => {
    cb = typeof cb === 'function' ? cb : () => {};
    if (!socket.data.admin || !d) return cb('Not authorised');
    const r = rooms.get(socket.data.room), me = r && r.players.get(socket.id); if (!r || !me) return cb('Join a room first');
    switch (d.cmd) {
      case 'god': me.god = d.arg === 'on' ? true : d.arg === 'off' ? false : !me.god; return cb('god ' + (me.god ? 'ON' : 'OFF'));
      case 'heal': r.players.forEach((p) => { if (p.alive) { p.hp = 100; io.to(r.code).emit('dmg', { t: p.id, a: p.id, hp: 100, amt: 0, h: 0, w: 'ar' }); } }); return cb('everyone healed');
      case 'skip': if (r.phase !== 'live') return cb('round is not live'); endRound(r, me.team, 'admin'); return cb('round skipped');
      case 'announce': io.to(r.code).emit('announce', String(d.arg || '').slice(0, 120)); return cb('announced');
      case 'kick': {
        const name = String(d.arg || '').toLowerCase(); const t = [...r.players.values()].find((p) => p.id !== socket.id && p.name.toLowerCase() === name);
        if (!t) return cb('no such player'); const ts = io.sockets.sockets.get(t.id); if (ts) { ts.emit('kicked'); removePlayer(ts); } return cb('kicked ' + t.name);
      }
      default: return cb('unknown command');
    }
  });
  /* relay a visual/physics admin effect to everyone in the room; each client applies it locally */
  socket.on('adminfx', (d) => {
    if (!socket.data.admin || !d || !FX_CMDS.has(d.cmd)) return;
    const r = rooms.get(socket.data.room); if (!r || r.phase === 'lobby') return;
    const targets = (Array.isArray(d.targets) ? d.targets : []).slice(0, 8).map((x) => String(x).slice(0, 40));
    io.to(r.code).emit('adminfx', { cmd: d.cmd, targets, arg: String(d.arg || '').slice(0, 12), seed: num(d.seed, 1) | 0 });
  });
  /* events / giveaways / coin gifts: admin-only kinds are re-checked here; 'got' and 'gjoin' are open to the room. Everything is sanitised and echoed to the whole room (sender included). */
  const EV_ADMIN = new Set(['estart', 'estop', 'eend', 'gstart', 'gcancel', 'gwin', 'coins']), EV_OPEN = new Set(['got', 'gjoin']);
  const ci = (v, lo, hi) => Math.max(lo, Math.min(hi, parseInt(v, 10) || 0));
  socket.on('evt', (d) => {
    if (!d || typeof d.k !== 'string') return;
    const r = rooms.get(socket.data.room); if (!r || r.phase === 'lobby') return;
    /* a VIP may start the key-rain "VIP Event", and stop/finish only the event they started */
    const meP = r.players.get(socket.id);
    const vipHost = !!(meP && meP.vip && !socket.data.admin && ((d.k === 'estart' && d.kind === 'keys') || ((d.k === 'estop' || d.k === 'eend') && r.evtBy === socket.id)));
    const adm = EV_ADMIN.has(d.k) && !vipHost; if (!adm && !EV_OPEN.has(d.k) && !vipHost) return; if (adm && !socket.data.admin) return;
    const now = Date.now(); if (now - (socket.data.lastEvt || 0) < 100) return; socket.data.lastEvt = now;
    if (d.k === 'eend') { r.evtUntil = 0; r.players.forEach((p) => { p.vipUntil = 0; }); return; }       // event finished on the admin's client: free the slot, no relay
    const m = { k: d.k, from: socket.id }, clean = (x, n) => String(x == null ? '' : x).replace(/[\u0000-\u001f<>]/g, '').slice(0, n);
    switch (d.k) {
      case 'estart': {
        if (!['survive', 'blitz', 'hunt', 'vip', 'keys'].includes(d.kind)) return;
        if (r.evtUntil && Date.now() < r.evtUntil) { socket.emit('err', 'An event is already running — only one at a time. End it first.'); return; }
        m.kind = d.kind; m.reward = ci(d.reward, 0, 1000000); m.secs = ci(d.secs, 0, 300); m.seed = num(d.seed, 1) | 0;
        if (vipHost) {
          const since = Date.now() - (socket.data.lastVipEvt || 0); if (since < 120000) { socket.emit('err', 'VIP Event cooldown — wait ' + Math.ceil((120000 - since) / 1000) + 's'); return; }
          m.reward = Math.min(m.reward, 500); m.secs = Math.min(m.secs || 60, 90); socket.data.lastVipEvt = Date.now();
        }
        const secs = m.secs || (d.kind === 'vip' || d.kind === 'keys' ? 60 : 45); r.evtUntil = Date.now() + secs * 1000 + 4000; r.evtBy = socket.id;
        if (d.kind === 'vip') {
          const want = new Set((Array.isArray(d.vips) ? d.vips : []).slice(0, 12).map((x) => String(x))); m.vips = [];
          r.players.forEach((p) => { if (want.has(p.id)) { m.vips.push(p.id); p.vipUntil = r.evtUntil; } });
          if (!m.vips.length) { r.evtUntil = 0; socket.emit('err', 'Select at least one player for the VIP event'); return; }
        }
        break;
      }
      case 'estop': r.evtUntil = 0; r.players.forEach((p) => { p.vipUntil = 0; }); break;
      case 'gstart': { const p = d.prize || {}; if (!['coins', 'title', 'skin', 'cos'].includes(p.k)) return; m.prize = { k: p.k, v: p.k === 'coins' ? ci(p.v, 1, 1000000) : clean(p.v, 24), label: clean(p.label, 40) }; m.secs = ci(d.secs, 5, 300); break; }
      case 'gwin': m.id = d.id ? clean(d.id, 40) : null; m.name = clean(d.name, 20); break;
      case 'coins': m.to = (Array.isArray(d.to) ? d.to : []).slice(0, 12).map((x) => clean(x, 40)); m.n = ci(d.n, -1000000, 1000000); break;
      case 'got': m.i = ci(d.i, 0, 999); break;
      case 'gjoin': { const p = r.players.get(socket.id); m.name = p ? p.name : 'Guest'; break; }
    }
    io.to(r.code).emit('evt', m);
  });
  socket.on('adminRooms', (_d, cb) => { if (typeof cb === 'function') cb(socket.data.admin ? roomListAll() : []); });
  socket.on('adminClose', (d, cb) => {
    cb = typeof cb === 'function' ? cb : () => {};
    if (!socket.data.admin || !d) return cb('Not authorised');
    const r = rooms.get(String(d.code || '').toUpperCase()); if (!r) return cb('room not found');
    [...r.players.keys()].forEach((id) => { const ts = io.sockets.sockets.get(id); if (ts) { ts.emit('kicked'); removePlayer(ts); } });
    rooms.delete(r.code); cb('room ' + r.code + ' closed');
  });

  /* --- friends --- */
  const socOk = () => { const n = Date.now(); if (n - (socket.data.lastSoc || 0) < 300) return false; socket.data.lastSoc = n; return true; };
  socket.on('hello', (d, cb) => {
    d = d || {};
    const code = String(d.code || '').toUpperCase();
    if (!FCODE.test(code)) { if (typeof cb === 'function') cb({ ok: false }); return; }
    dropUser(socket);
    socket.data.fcode = code; socket.data.fname = cleanName(d.name); users.set(code, socket.id); setWatch(socket, d.friends);
    const mine = inbox.get(code) || []; inbox.delete(code);
    if (typeof cb === 'function') cb({ ok: true, presence: socket.data.watch.map(presenceOf), inbox: mine });
  });
  socket.on('watch', (d) => setWatch(socket, d && d.friends));
  socket.on('friendReq', (d, cb) => {
    cb = typeof cb === 'function' ? cb : () => {};
    const me = socket.data.fcode; if (!me) return cb({ ok: false, error: 'Not registered yet — try again' });
    if (!socOk()) return cb({ ok: false, error: 'Slow down' });
    const q = String((d && d.to) || '').trim(); let to = q.toUpperCase();
    if (!users.has(to)) {
      const byName = [...users.keys()].find((c) => { const s2 = sockOf(c); return s2 && String(s2.data.fname).toLowerCase() === q.toLowerCase(); });
      if (byName) to = byName; else if (!FCODE.test(to)) return cb({ ok: false, error: 'No online player with that name — use their friend code' });
    }
    if (to === me) return cb({ ok: false, error: "That's your own code" });
    const from = { code: me, name: socket.data.fname }, ts = sockOf(to);
    if (ts) ts.emit('friendReq', from); else queueInbox(to, { t: 'req', from });
    cb({ ok: true, code: to, name: ts ? ts.data.fname : to, online: !!ts });
  });
  socket.on('friendAccept', (d, cb) => {
    const me = socket.data.fcode, to = String((d && d.to) || '').toUpperCase(); if (!me || !FCODE.test(to)) return;
    const from = { code: me, name: socket.data.fname }, ts = sockOf(to);
    if (ts) ts.emit('friendAccepted', from); else queueInbox(to, { t: 'acc', from });
    if (typeof cb === 'function') cb({ ok: true, presence: presenceOf(to) });
  });
  socket.on('invite', (d, cb) => {
    cb = typeof cb === 'function' ? cb : () => {};
    const me = socket.data.fcode, r = rooms.get(socket.data.room);
    if (!me || !r) return cb({ ok: false, error: 'Create or join a room first' });
    if (r.phase !== 'lobby') return cb({ ok: false, error: 'Match already started' });
    if (!socOk()) return cb({ ok: false, error: 'Slow down' });
    const ts = sockOf(String((d && d.to) || '').toUpperCase());
    if (!ts) return cb({ ok: false, error: 'Friend is offline' });
    ts.emit('invite', { from: socket.data.fname, fromCode: me, room: r.code, name: r.name });
    cb({ ok: true });
  });

  socket.on('leave', () => removePlayer(socket));
  socket.on('disconnect', () => { removePlayer(socket); dropUser(socket); });
});

/* ---------- 20 Hz tick: phase timers + state broadcast ---------- */
setInterval(() => {
  const now = Date.now();
  rooms.forEach((r) => {
    if (r.phase === 'lobby') return;
    if (r.phase === 'countdown' && now >= r.deadline) {
      r.phase = 'live';
      const lm = r.mode === 'arcade' ? ARC_LIVE_MS[r.arc] : LIVE_MS; r.deadline = now + lm; r.liveAt = now; r.stormLast = now;
      io.to(r.code).emit('phase', { phase: 'live', dur: lm / 1000 });
    } else if (r.phase === 'live' && now >= r.deadline) {
      timeoutRound(r);
    } else if (r.phase === 'roundEnd' && now >= r.deadline) {
      if (r.matchOver) (r.mode === 'arcade' ? finishArcade(r) : finishMatch(r)); else startRound(r);
    }
    brTick(r, now);
    if (r.phase === 'lobby') return;
    const list = [];
    r.players.forEach((p) => list.push({
      i: p.id,
      x: +p.x.toFixed(2), y: +p.y.toFixed(2), z: +p.z.toFixed(2),
      r: +p.yaw.toFixed(3), p: +p.pitch.toFixed(3), w: p.w, f: p.f,
    }));
    io.to(r.code).emit('states', list);
  });
}, 50);

/* presence diffs: pushed to everyone watching that friend code, at most once a second */
setInterval(() => {
  watchers.forEach((set, code) => {
    if (set.size === 0) { watchers.delete(code); lastPres.delete(code); return; }
    const p = presenceOf(code), j = JSON.stringify(p);
    if (lastPres.get(code) === j) return;
    lastPres.set(code, j);
    set.forEach((sid) => { const s2 = io.sockets.sockets.get(sid); if (s2) s2.emit('presence', [p]); });
  });
}, 1000);

httpServer.listen(PORT, () => console.log('Rival Blocks server on http://localhost:' + PORT));
