'use strict';
/*
 * LSP Support – Node.js server with sign-in (no dependencies, Node 18+).
 *   node set-password.js admin     (once)
 *   node set-password.js user      (once)
 *   node server.js                 -> http://localhost:3000
 *
 * Two fixed accounts:
 *   admin  -> /admin  (Admin-CS.html: edit guides)
 *   user   -> /       (Index-CS.html: use guides)   (the admin may open it too)
 * Guides live in data/db.json. Password hashes live in data/users.json.
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '127.0.0.1'; // local only unless you change it (see README: HTTPS)
const ROOT = __dirname;
const DB_FILE = path.join(ROOT, 'data', 'db.json');
const SEED_FILE = path.join(ROOT, 'data', 'seed.json');
const USERS_FILE = path.join(ROOT, 'data', 'users.json');
const PAGES = {
  login: path.join(ROOT, 'public', 'login.html'),
  agent: path.join(ROOT, 'public', 'Index-CS.html'),
  admin: path.join(ROOT, 'public', 'Admin-CS.html'),
};
const MAX_BODY = 20 * 1024 * 1024;
const SESSION_TTL = 8 * 60 * 60 * 1000; // 8 hours of inactivity
const COOKIE = 'sid';

/* ---------- data file ---------- */
const readJSON = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
function writeJSON(file, obj) { // temp file + one backup + rename: a crash can't leave half a file
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', 'utf8');
  if (fs.existsSync(file)) fs.copyFileSync(file, file + '.bak');
  fs.renameSync(tmp, file);
}
if (!fs.existsSync(DB_FILE)) {
  if (!fs.existsSync(SEED_FILE)) { console.error('Missing data/db.json and data/seed.json'); process.exit(1); }
  fs.copyFileSync(SEED_FILE, DB_FILE);
}

// "Technician" and "technician" are the same team
const DEFAULT_TEAMS = ['Technician', 'Field Technician/Lineman', 'Billing / Accounts'];
function normalizeTeams(db) {
  const known = new Map(DEFAULT_TEAMS.map((t) => [t.toLowerCase(), t]));
  const fix = (a) => [...new Set((a || []).map((t) => {
    const s = String(t).trim(), k = s.toLowerCase();
    if (!known.has(k)) known.set(k, s);
    return known.get(k);
  }).filter(Boolean))];
  Object.values(db.g || {}).forEach((g) => {
    g.index_esc = fix(g.index_esc);
    Object.values(g.steps || {}).forEach((s) => (s.br || []).forEach((b) => { b.esc = fix(b.esc); }));
  });
  return db;
}
// a guide whose answer points to a step that does not exist is unfinished: agents must not see it
const isBroken = (g) => Object.values(g.steps).some((s) => s.br.some((b) => b.kind === 'step' && b.go.some((k) => !g.steps[k])));
function dbFor(role) {
  const db = normalizeTeams(readJSON(DB_FILE));
  if (role === 'admin') return db;
  const g = Object.fromEntries(Object.entries(db.g).filter(([, x]) => !isBroken(x)));
  return { ...db, g, p: db.p.filter((x) => g[x.g]) };
}

function validate(body) {
  const isObj = (x) => x && typeof x === 'object' && !Array.isArray(x);
  if (!isObj(body)) return 'Body must be a JSON object.';
  if (!isObj(body.g)) return '"g" (guides) must be an object.';
  if (!Array.isArray(body.p)) return '"p" (issue list) must be an array.';
  for (const [key, g] of Object.entries(body.g)) {
    if (!isObj(g)) return `Guide ${key} must be an object.`;
    if (typeof g.name !== 'string' || !g.name.trim()) return `Guide ${key} needs a name.`;
    if (!Array.isArray(g.index_esc)) return `Guide ${key}: "index_esc" must be an array.`;
    if (!isObj(g.steps)) return `Guide ${key}: "steps" must be an object.`;
    for (const [n, s] of Object.entries(g.steps)) {
      if (!isObj(s) || !Array.isArray(s.br)) return `Guide ${key}, step ${n}: "br" (answers) must be an array.`;
    }
  }
  return null;
}

/* ---------- accounts ---------- */
const loadUsers = () => { try { return readJSON(USERS_FILE); } catch { return {}; } }; // re-read so a new password works without a restart
const missing = ['admin', 'user'].filter((n) => !loadUsers()[n]);
if (missing.length) {
  console.error('Accounts are not set up yet. Run:\n' + missing.map((n) => `  node set-password.js ${n}`).join('\n'));
  process.exit(1);
}
const DUMMY = { salt: crypto.randomBytes(16).toString('hex'), hash: crypto.randomBytes(64).toString('hex') };
function checkLogin(username, password) {
  const u = loadUsers()[username];
  const rec = u || DUMMY; // same work whether or not the account exists
  const hash = crypto.scryptSync(password, Buffer.from(rec.salt, 'hex'), 64);
  const ok = crypto.timingSafeEqual(hash, Buffer.from(rec.hash, 'hex'));
  return u && ok ? { username, role: u.role } : null;
}

// slow down password guessing: 5 wrong tries, then a growing wait
const FAILS = new Map();
const waitSeconds = (key) => { const f = FAILS.get(key); return f && f.until > Date.now() ? Math.ceil((f.until - Date.now()) / 1000) : 0; };
function recordFail(key) {
  const now = Date.now();
  let f = FAILS.get(key);
  if (!f || now - f.first > 10 * 60 * 1000) f = { n: 0, first: now, until: 0 };
  f.n += 1;
  if (f.n >= 5) f.until = now + Math.min((f.n - 4) * 60, 900) * 1000;
  FAILS.set(key, f);
  if (FAILS.size > 2000) FAILS.clear();
}

/* ---------- sessions ---------- */
const SESSIONS = new Map(); // token -> { username, role, exp } (lost on restart: people sign in again)
function parseCookies(h) {
  const out = {};
  String(h || '').split(';').forEach((p) => { const i = p.indexOf('='); if (i > 0) out[p.slice(0, i).trim()] = decodeURIComponent(p.slice(i + 1).trim()); });
  return out;
}
function getSession(req) {
  const t = parseCookies(req.headers.cookie)[COOKIE];
  const s = t && SESSIONS.get(t);
  if (!s) return null;
  if (s.exp < Date.now()) { SESSIONS.delete(t); return null; }
  s.exp = Date.now() + SESSION_TTL;
  return { token: t, username: s.username, role: s.role };
}
const cookieHeader = (value, maxAge) => `${COOKIE}=${value}; HttpOnly; SameSite=Strict; Path=/${maxAge === 0 ? '; Max-Age=0' : ''}`;

/* ---------- http helpers ---------- */
const SECURITY = { 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer', 'Cache-Control': 'no-store' };
function send(res, status, body, type = 'application/json; charset=utf-8', extra = {}) {
  res.writeHead(status, { 'Content-Type': type, ...SECURITY, ...extra });
  res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
}
const page = (res, file) => send(res, 200, fs.readFileSync(file), 'text/html; charset=utf-8');
const redirect = (res, to, extra = {}) => { res.writeHead(302, { Location: to, ...SECURITY, ...extra }); res.end(); };
function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => { size += c.length; if (size > MAX_BODY) { reject(Object.assign(new Error('Body too large'), { status: 413 })); req.destroy(); } else chunks.push(c); });
    req.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || 'null')); }
      catch { reject(Object.assign(new Error('Invalid JSON'), { status: 400 })); }
    });
    req.on('error', reject);
  });
}
const homeFor = (role) => (role === 'admin' ? '/admin' : '/');

/* ---------- routes ---------- */
const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    const p = url.pathname.replace(/\/+$/, '') || '/';
    const method = req.method;

    // Block cross-site writes (the cookie is also SameSite=Strict)
    if (method !== 'GET' && method !== 'HEAD' && req.headers.origin) {
      let same = false;
      try { same = new URL(req.headers.origin).host === req.headers.host; } catch { /* bad origin */ }
      if (!same) return send(res, 403, { error: 'Cross-site request blocked' });
    }

    const sess = getSession(req);

    /* public */
    if (p === '/api/health' && method === 'GET') return send(res, 200, { ok: true });
    if (p === '/login' && method === 'GET') return sess ? redirect(res, homeFor(sess.role)) : page(res, PAGES.login);

    if (p === '/api/login' && method === 'POST') {
      const body = await readBody(req);
      const username = String((body && body.username) || '').trim().toLowerCase();
      const password = String((body && body.password) || '');
      const key = `${req.socket.remoteAddress}|${username}`;
      const wait = waitSeconds(key);
      if (wait) return send(res, 429, { error: `Too many attempts. Try again in ${wait} seconds.` });
      const user = username && password ? checkLogin(username, password) : null;
      if (!user) { recordFail(key); console.log(`Sign-in failed for "${username.slice(0, 40)}"`); return send(res, 401, { error: 'Wrong username or password.' }); }
      FAILS.delete(key);
      const token = crypto.randomBytes(32).toString('hex');
      SESSIONS.set(token, { username: user.username, role: user.role, exp: Date.now() + SESSION_TTL });
      console.log(`Signed in: ${user.username} (${user.role})`);
      return send(res, 200, { ok: true, role: user.role, redirect: homeFor(user.role) }, undefined, { 'Set-Cookie': cookieHeader(token) });
    }
    if (p === '/api/logout' && method === 'POST') {
      if (sess) SESSIONS.delete(sess.token);
      return send(res, 200, { ok: true }, undefined, { 'Set-Cookie': cookieHeader('', 0) });
    }

    /* pages: need to be signed in */
    if (method === 'GET' && (p === '/' || p === '/admin')) {
      if (!sess) return redirect(res, '/login');
      if (p === '/admin') return sess.role === 'admin' ? page(res, PAGES.admin) : redirect(res, '/'); // basic users never see the admin page
      return page(res, PAGES.agent);
    }

    /* api: need to be signed in */
    if (p.startsWith('/api/')) {
      if (!sess) return send(res, 401, { error: 'Sign in required' });
      const admin = sess.role === 'admin';

      if (p === '/api/me' && method === 'GET') return send(res, 200, { username: sess.username, role: sess.role });

      if (p === '/api/data') {
        if (method === 'GET') return send(res, 200, dbFor(sess.role));
        if (method === 'PUT') {
          if (!admin) return send(res, 403, { error: 'Admin only' });
          const body = await readBody(req);
          const bad = validate(body);
          if (bad) return send(res, 400, { error: bad });
          const db = readJSON(DB_FILE);
          db.g = body.g; db.p = body.p; // m and x are not edited by the admin page
          writeJSON(DB_FILE, normalizeTeams(db));
          return send(res, 200, { ok: true, savedAt: new Date().toISOString() });
        }
        return send(res, 405, { error: 'Method not allowed' });
      }
      if (p === '/api/reset' && method === 'POST') {
        if (!admin) return send(res, 403, { error: 'Admin only' });
        const seed = normalizeTeams(readJSON(SEED_FILE));
        writeJSON(DB_FILE, seed);
        return send(res, 200, seed);
      }
      if (p === '/api/guides' && method === 'GET') {
        const { g } = dbFor(sess.role);
        return send(res, 200, Object.values(g).map((x) => ({ id: x.id, name: x.name, index_esc: x.index_esc, steps: Object.keys(x.steps).length })));
      }
      const m = p.match(/^\/api\/guides\/(\d+)$/);
      if (m && method === 'GET') {
        const guide = dbFor(sess.role).g[m[1]];
        return guide ? send(res, 200, guide) : send(res, 404, { error: 'Guide not found' });
      }
      return send(res, 404, { error: 'Not found' });
    }

    return send(res, 404, 'Not found', 'text/plain; charset=utf-8');
  } catch (err) {
    const status = err.status || 500;
    if (status === 500) console.error(err);
    send(res, status, { error: status === 500 ? 'Server error' : err.message });
  }
});

server.listen(PORT, HOST, () => console.log(`LSP Support running at http://${HOST === '127.0.0.1' ? 'localhost' : HOST}:${PORT}  (sign in at /login)`));
