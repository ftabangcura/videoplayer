// A single login, taken from the environment.
// Enabled when AUTH_PASSWORD_FILE or AUTH_PASSWORD is set.
// Sessions are kept in memory, so a restart signs everyone out.
'use strict';

const crypto = require('crypto');
const fs = require('fs');

const USER = process.env.AUTH_USER || 'admin';
const SESSION_MS = (Number(process.env.SESSION_HOURS) || 168) * 3600000;
const SECURE = process.env.COOKIE_SECURE === 'yes';
const TRUST_PROXY = process.env.TRUST_PROXY === 'yes';
const WINDOW_MS = 15 * 60000;
const MAX_PER_IP = 10;
const MAX_TOTAL = 100;
const MIN_LENGTH = 12;

function loadPassword() {
  const file = process.env.AUTH_PASSWORD_FILE;
  const value = file ? fs.readFileSync(file, 'utf8').replace(/\r?\n$/, '') : process.env.AUTH_PASSWORD;
  if (!file && value === undefined) return null; // login disabled
  // Fail closed: a configured but unusable password must never leave the player open.
  if (!value || value.length < MIN_LENGTH) throw new Error(`The login password must be at least ${MIN_LENGTH} characters.`);
  return value;
}

const password = loadPassword();
const enabled = password !== null;
const sessions = new Map(); // token -> { expires }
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

function signedIn(req) {
  if (!enabled) return true;
  const key = token(req);
  const session = key && sessions.get(key);
  if (!session) return false;
  if (session.expires <= Date.now()) { sessions.delete(key); return false; }
  return true;
}

// True if the name and password match.
function authenticate(name, given) {
  // Compare both parts every time so timing does not reveal which was wrong.
  const okName = same(name.toLowerCase(), USER.toLowerCase());
  const okPassword = same(given, password);
  return okName && okPassword;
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
  const user = authenticate((form.get('username') || '').trim(), form.get('password') || '');
  if (!user) {
    console.warn(`Failed login from ${ip}`);
    await new Promise(r => setTimeout(r, 1000));
    return redirect(res, `/login?error=bad${back}`);
  }
  failures = failures.filter(f => f !== attempt);
  for (const [key, s] of sessions) if (s.expires < Date.now()) sessions.delete(key);
  const key = crypto.randomBytes(32).toString('hex');
  sessions.set(key, { expires: Date.now() + SESSION_MS });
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

module.exports = { enabled, signedIn, login, logout, redirect, sameOrigin };
