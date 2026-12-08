// Logins, taken from the environment.
// The admin login is enabled when AUTH_PASSWORD_FILE or AUTH_PASSWORD is set.
// An optional second, restricted login (the guest) is enabled by GUEST_PASSWORD_FILE or
// GUEST_PASSWORD. The server decides which players a guest may use.
// Sessions are kept in memory, so a restart signs everyone out.
'use strict';

const crypto = require('crypto');
const fs = require('fs');

const USER = process.env.AUTH_USER || 'admin';
const GUEST_USER = process.env.GUEST_USER || 'guest';
const SESSION_MS = (Number(process.env.SESSION_HOURS) || 168) * 3600000;
const SECURE = process.env.COOKIE_SECURE === 'yes';
const TRUST_PROXY = process.env.TRUST_PROXY === 'yes';
const WINDOW_MS = 15 * 60000;
const MAX_PER_IP = 10;
const MAX_TOTAL = 100;
const MIN_LENGTH = 12;

function loadPassword(fileVar, valueVar, label) {
  const file = process.env[fileVar];
  const value = file ? fs.readFileSync(file, 'utf8').replace(/\r?\n$/, '') : process.env[valueVar];
  if (!file && value === undefined) return null; // not configured
  // Fail closed: a configured but unusable password must never leave the player open.
  if (!value || value.length < MIN_LENGTH) throw new Error(`The ${label} password must be at least ${MIN_LENGTH} characters.`);
  return value;
}

const password = loadPassword('AUTH_PASSWORD_FILE', 'AUTH_PASSWORD', 'login');
const guestPassword = loadPassword('GUEST_PASSWORD_FILE', 'GUEST_PASSWORD', 'guest login');
const enabled = password !== null;
const guestEnabled = guestPassword !== null;
// A guest login with no admin login would mean the login is off and everything is open.
if (guestEnabled && !enabled) throw new Error('A guest login needs the admin login to be configured as well.');
if (guestEnabled && GUEST_USER.toLowerCase() === USER.toLowerCase()) throw new Error('GUEST_USER must differ from AUTH_USER.');
const sessions = new Map(); // token -> { expires, role }
let failures = []; // { ip, at }

const digest = text => crypto.createHash('sha256').update(text).digest();
const same = (a, b) => crypto.timingSafeEqual(digest(a), digest(b));

function clientIp(req) {
  const forwarded = TRUST_PROXY && req.headers['x-forwarded-for'];
  return forwarded ? forwarded.split(',').pop().trim() : req.socket.remoteAddress;
}

function token(req) {
  const match = /(?:^|;\s*)session=([a-f0-9]{64})(?:;|$)/.exec(req.headers.cookie || '');
  return match && match[1];
}

// 'admin', 'guest', or null when there is no valid session. With the login off everyone is admin.
function role(req) {
  if (!enabled) return 'admin';
  const key = token(req);
  const session = key && sessions.get(key);
  if (!session) return null;
  if (session.expires <= Date.now()) { sessions.delete(key); return null; }
  return session.role;
}

const signedIn = req => role(req) !== null;

// Returns 'admin', 'guest' or null. Every comparison runs every time so timing does not
// reveal which part was wrong or which account exists.
function authenticate(name, given) {
  const lower = name.toLowerCase();
  const isAdmin = same(lower, USER.toLowerCase()) & same(given, password);
  const isGuest = guestEnabled ? same(lower, GUEST_USER.toLowerCase()) & same(given, guestPassword) : 0;
  return isAdmin ? 'admin' : isGuest ? 'guest' : null;
}

function cookie(value, seconds) {
  return `session=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${seconds}${SECURE ? '; Secure' : ''}`;
}

function readForm(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', chunk => {
      body += chunk;
      if (body.length > 4096) { reject(Object.assign(new Error('Request too large'), { status: 413 })); req.destroy(); }
    });
    req.on('end', () => resolve(new URLSearchParams(body)));
    req.on('error', reject);
  });
}

function redirect(res, location, setCookie) {
  res.writeHead(303, { Location: location, 'Cache-Control': 'no-store', ...(setCookie && { 'Set-Cookie': setCookie }) });
  res.end();
}

// Only local paths, so a crafted link cannot send someone to another site.
const safeNext = value => (/^\/(?!\/)[a-z0-9_\/-]*$/i.test(value || '') ? value : '/');

async function login(req, res) {
  if (!enabled) return redirect(res, '/');
  const form = await readForm(req);
  const next = safeNext(form.get('next'));
  const back = `&next=${encodeURIComponent(next)}`;
  const ip = clientIp(req);
  failures = failures.filter(f => Date.now() - f.at < WINDOW_MS);
  if (failures.length >= MAX_TOTAL || failures.filter(f => f.ip === ip).length >= MAX_PER_IP) {
    return redirect(res, `/login?error=locked${back}`);
  }
  // Count the attempt before checking it, so parallel guesses cannot slip past the limit.
  const attempt = { ip, at: Date.now() };
  failures.push(attempt);
  const who = authenticate((form.get('username') || '').trim(), form.get('password') || '');
  if (!who) {
    console.warn(`Failed login from ${ip}`);
    await new Promise(r => setTimeout(r, 1000));
    return redirect(res, `/login?error=bad${back}`);
  }
  failures = failures.filter(f => f !== attempt);
  for (const [key, s] of sessions) if (s.expires < Date.now()) sessions.delete(key);
  const key = crypto.randomBytes(32).toString('hex');
  sessions.set(key, { expires: Date.now() + SESSION_MS, role: who });
  redirect(res, next, cookie(key, SESSION_MS / 1000));
}

function logout(req, res) {
  sessions.delete(token(req));
  redirect(res, '/login', cookie('', 0));
}

// Rejects POSTs sent by other websites (including other subdomains).
function sameOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
  try { return new URL(origin).host === req.headers.host; } catch { return false; }
}

module.exports = { enabled, guestEnabled, role, signedIn, login, logout, redirect, sameOrigin };
