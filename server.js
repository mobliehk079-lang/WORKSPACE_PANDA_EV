// PANDA EV WORKSPACE — server (plain Node.js, no npm dependencies)
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import { execFile } from 'node:child_process';
import {
  openDb, tx, DATA_DIR, ymd, localIso, addDays, isYmd, isLocalDateTime, hashPassword, verifyPassword, ROOT, UPLOAD_DIR,
  EXT_KIND, EXT_MIME, fileRuleFor, MAX_SIZE, extOf, parseYmd,
} from './src/db.js';
import { seedBase } from './src/seed.js';
import {
  HttpError, deny, isAdmin, isSuper, canSeeDept, canManageDept, canEditTask, canDeleteTask, permissions, visibleDeptIds, scopeDepts, inList,
  canSeeTask, canSetMembers, taskScope, canMonitor, canManageStations, canSeeFinance,
  membersWithLoad, sortByAvailability, workloadFor, kpiFor, kpiSeries, weekStart,
} from './src/logic.js';
import { translate } from './src/i18n.js';
import * as cards from './src/cards/rooms.js';
import * as jump from './src/jump/rooms.js';
import { acceptWebSocket, rejectUpgrade } from './src/ws.js';

const PORT = Number(process.env.PORT) || 3000;
const PUBLIC_DIR = path.join(ROOT, 'public');
const SESSION_DAYS = 7;
const COOKIE = 'tw_session';

const db = openDb();
if (db.prepare('SELECT COUNT(*) c FROM users').get().c === 0) seedBase(db);

// ======================================================================
// Router
// ======================================================================
const routes = [];
function route(method, pattern, handler, opts = {}) {
  const keys = [];
  const re = new RegExp('^' + pattern.replace(/:(\w+)/g, (_, k) => { keys.push(k); return '([^/]+)'; }) + '$');
  routes.push({ method, re, keys, handler, opts });
}
const STATUS = ['todo', 'doing', 'review', 'done'];
const PRIORITY = ['low', 'medium', 'high', 'urgent'];
const ROLES = ['superadmin', 'admin', 'supervisor', 'staff'];
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

const str = (v, max = 5000) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const int = (v) => (v === null || v === undefined || v === '' ? null : Number.isInteger(Number(v)) ? Number(v) : NaN);
const bad = (msg, vars) => new HttpError(400, msg, vars);

function parseCookies(h = '') {
  return Object.fromEntries(h.split(';').map((p) => p.trim().split('=')).filter((p) => p[0]).map(([k, ...v]) => [k, decodeURIComponent(v.join('='))]));
}
function getUser(req) {
  const token = parseCookies(req.headers.cookie)[COOKIE];
  if (!token) return null;
  const row = db.prepare(`SELECT u.id,u.name,u.email,u.role,u.dept_id,u.title,u.presence,u.status,u.avatar,d.code dept_code,s.expires_at
    FROM sessions s JOIN users u ON u.id=s.user_id LEFT JOIN departments d ON d.id=u.dept_id WHERE s.token=?`).get(token);
  if (!row) return null;
  if (row.expires_at < Date.now() || row.status !== 'active') { db.prepare('DELETE FROM sessions WHERE token=?').run(token); return null; }
  return row;
}
const langOf = (req) => (req.headers['x-lang'] === 'en' ? 'en' : 'lo');
async function readJson(req, limit = 1_000_000) {
  let size = 0; const chunks = [];
  for await (const c of req) { size += c.length; if (size > limit) throw new HttpError(413, 'Request is too large'); chunks.push(c); }
  if (!chunks.length) return {};
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw bad('Invalid request data'); }
}
function send(res, status, body, headers = {}) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers });
  res.end(JSON.stringify(body));
}
/** Notification title is an English message key; params fill its {placeholders}. The client translates. */
function notify(userId, type, title, body = '', link = '', params = {}, refKey = null) {
  db.prepare('INSERT OR IGNORE INTO notifications (user_id,type,title,body,link,params,ref_key,created_at) VALUES (?,?,?,?,?,?,?,?)')
    .run(userId, type, title, body, link, JSON.stringify(params), refKey, localIso());
}
const deptByCode = (code) => db.prepare('SELECT * FROM departments WHERE code=?').get(code);
const userById = (id) => db.prepare("SELECT id,name,role,dept_id,presence,status FROM users WHERE id=?").get(id);
const activeUser = (id) => { const u = userById(id); return u && u.status === 'active' ? u : null; };

// ======================================================================
// Auth / registration
// ======================================================================
const attempts = new Map();
const clientIp = (req) => String(req.headers['x-real-ip'] || String(req.headers['x-forwarded-for'] || '').split(',')[0] || req.socket.remoteAddress || '').trim();
const isHttps = (req) => req.socket.encrypted || String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https';
const cookie = (req, value, maxAge) => `${COOKIE}=${value}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAge}${isHttps(req) ? '; Secure' : ''}`;
function throttle(req, bucket, max = 20) {
  const key = `${bucket}:${clientIp(req)}`;
  const a = attempts.get(key) || { n: 0, t: Date.now() };
  if (Date.now() - a.t > 10 * 60_000) { a.n = 0; a.t = Date.now(); }
  if (a.n >= max) throw new HttpError(429, 'Too many attempts. Please wait a moment');
  return { fail: () => { a.n++; attempts.set(key, a); }, ok: () => attempts.delete(key) };
}
function checkPassword(pw) {
  if (typeof pw !== 'string' || pw.length < 8) throw bad('Password must be at least 8 characters');
  if (pw.length > 200) throw bad('Password is too long');
}

route('POST', '/api/login', async ({ req, res }) => {
  const th = throttle(req, 'login');
  const { email, password } = await readJson(req);
  const u = db.prepare('SELECT * FROM users WHERE email=?').get(str(email, 200));
  if (!u || !verifyPassword(String(password || ''), u.password_hash)) { th.fail(); throw new HttpError(401, 'Incorrect email or password'); }
  if (u.status === 'pending') throw new HttpError(403, 'Your account is waiting for administrator approval');
  if (u.status === 'disabled') throw new HttpError(403, 'This account has been disabled. Please contact the administrator');
  th.ok();
  const token = crypto.randomBytes(32).toString('hex');
  db.prepare('INSERT INTO sessions (token,user_id,expires_at) VALUES (?,?,?)').run(token, u.id, Date.now() + SESSION_DAYS * 86400_000);
  db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(Date.now());
  res.setHeader('Set-Cookie', cookie(req, token, SESSION_DAYS * 86400));
  return { ok: true };
}, { public: true });

route('POST', '/api/logout', ({ req, res }) => {
  const token = parseCookies(req.headers.cookie)[COOKIE];
  if (token) db.prepare('DELETE FROM sessions WHERE token=?').run(token);
  res.setHeader('Set-Cookie', cookie(req, '', 0));
  return { ok: true };
}, { public: true });

// Departments list for the registration form (public, minimal)
route('GET', '/api/public/departments', () => db.prepare('SELECT code,name,short,name_en,short_en FROM departments ORDER BY id').all(), { public: true });

// Self-registration → pending until a super admin approves
route('POST', '/api/register', async ({ req }) => {
  const th = throttle(req, 'register', 10);
  const b = await readJson(req);
  const name = str(b.name, 120), email = str(b.email, 200).toLowerCase(), title = str(b.title, 120);
  if (!name) throw bad('Please enter your full name');
  if (!EMAIL_RE.test(email)) throw bad('Please enter a valid email');
  checkPassword(b.password);
  const dept = deptByCode(b.dept);
  if (!dept) throw bad('Please choose a department');
  th.fail();
  if (db.prepare('SELECT 1 FROM users WHERE email=?').get(email)) throw new HttpError(409, 'This email is already registered');
  const id = Number(db.prepare("INSERT INTO users (name,email,password_hash,role,dept_id,title,status,created_at) VALUES (?,?,?,'staff',?,?,'pending',?)")
    .run(name, email, hashPassword(b.password), dept.id, title, localIso()).lastInsertRowid);
  for (const s of db.prepare("SELECT id FROM users WHERE role='superadmin' AND status='active'").all())
    notify(s.id, 'register', '{name} requested an account', email, '#/users', { name }, `register:${id}`);
  return { ok: true };
}, { public: true });

route('GET', '/api/bootstrap', ({ user }) => {
  const departments = db.prepare('SELECT id,code,name,short,name_en,short_en,description,description_en,color,color2 FROM departments ORDER BY id').all();
  const visible = visibleDeptIds(db, user);
  return {
    me: user,
    permissions: permissions(user),
    departments: departments.map((d) => ({ ...d, visible: visible.includes(d.id), fileRule: fileRuleFor(d.code) })),
    today: ymd(),
  };
});

route('PATCH', '/api/me/presence', async ({ req, user }) => {
  const { presence } = await readJson(req);
  if (!['available', 'busy', 'away'].includes(presence)) throw bad('Invalid status');
  db.prepare('UPDATE users SET presence=? WHERE id=?').run(presence, user.id);
  return { presence };
});

// ---------- My profile: name / job title / photo; password changes wait for a super admin ----------
const pendingPwRequest = (userId) => db.prepare("SELECT id,created_at FROM password_requests WHERE user_id=? AND status='pending'").get(userId) || null;

route('PATCH', '/api/me/profile', async ({ req, user }) => {
  const b = await readJson(req);
  const f = {};
  if ('name' in b) { f.name = str(b.name, 120); if (!f.name) throw bad('Please enter your full name'); }
  if ('title' in b) f.title = str(b.title, 120);
  const keys = Object.keys(f);
  if (keys.length) db.prepare(`UPDATE users SET ${keys.map((k) => `${k}=?`).join(',')} WHERE id=?`).run(...keys.map((k) => f[k]), user.id);
  return db.prepare('SELECT id,name,title,avatar FROM users WHERE id=?').get(user.id);
});

route('GET', '/api/me/password', ({ user }) => ({ request: pendingPwRequest(user.id), direct: isSuper(user) }));

/** Super admins change their own password at once; everyone else sends a request that a super admin approves */
route('POST', '/api/me/password', async ({ req, user }) => {
  const th = throttle(req, 'password', 10);
  const { current, password } = await readJson(req);
  const u = db.prepare('SELECT password_hash FROM users WHERE id=?').get(user.id);
  if (!verifyPassword(String(current || ''), u.password_hash)) { th.fail(); throw bad('Current password is incorrect'); }
  checkPassword(password);
  if (isSuper(user)) {
    db.prepare('UPDATE users SET password_hash=? WHERE id=?').run(hashPassword(password), user.id);
    return { ok: true, applied: true };
  }
  const id = tx(db, () => {
    db.prepare("UPDATE password_requests SET status='cancelled', decided_at=? WHERE user_id=? AND status='pending'").run(localIso(), user.id);
    return Number(db.prepare('INSERT INTO password_requests (user_id,password_hash,created_at) VALUES (?,?,?)').run(user.id, hashPassword(password), localIso()).lastInsertRowid);
  });
  for (const s of db.prepare("SELECT id FROM users WHERE role='superadmin' AND status='active'").all())
    notify(s.id, 'pw-request', '{name} asked to change their password', user.email, '#/users', { name: user.name }, `pw-request:${id}`);
  return { ok: true, applied: false, request: pendingPwRequest(user.id) };
});

route('DELETE', '/api/me/password', ({ user }) => {
  const ids = db.prepare("SELECT id FROM password_requests WHERE user_id=? AND status='pending'").all(user.id);
  db.prepare("UPDATE password_requests SET status='cancelled', decided_at=? WHERE user_id=? AND status='pending'").run(localIso(), user.id);
  for (const r of ids) db.prepare("UPDATE notifications SET is_read=1 WHERE type='pw-request' AND ref_key=?").run(`pw-request:${r.id}`);
  return { ok: true };
});

// Profile photo: the browser crops/resizes it to a small square first; stored next to the uploads
const AVATAR_EXT = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' };
const AVATAR_RE = /^av-[a-f0-9]{32}\.(jpg|png|webp)$/;
const AVATAR_MAX = 2 * 1024 * 1024;
route('POST', '/api/me/avatar', async ({ req, user }) => {
  const ext = AVATAR_EXT[String(req.headers['content-type'] || '').split(';')[0].trim()];
  if (!ext) throw new HttpError(415, 'Please choose a JPG, PNG or WebP image');
  const chunks = []; let size = 0;
  for await (const c of req) { size += c.length; if (size > AVATAR_MAX) throw new HttpError(413, 'File is larger than {mb} MB', { mb: 2 }); chunks.push(c); }
  if (!size) throw bad('The file is empty');
  const stored = `av-${crypto.randomBytes(16).toString('hex')}.${ext}`;
  fs.writeFileSync(path.join(UPLOAD_DIR, stored), Buffer.concat(chunks));
  const old = db.prepare('SELECT avatar FROM users WHERE id=?').get(user.id).avatar;
  db.prepare('UPDATE users SET avatar=? WHERE id=?').run(stored, user.id);
  if (old && AVATAR_RE.test(old)) fs.rm(path.join(UPLOAD_DIR, old), { force: true }, () => {});
  return { avatar: stored };
});
route('DELETE', '/api/me/avatar', ({ user }) => {
  const old = db.prepare('SELECT avatar FROM users WHERE id=?').get(user.id).avatar;
  db.prepare('UPDATE users SET avatar=NULL WHERE id=?').run(user.id);
  if (old && AVATAR_RE.test(old)) fs.rm(path.join(UPLOAD_DIR, old), { force: true }, () => {});
  return { avatar: null };
});
function serveAvatar(req, res, name) {
  if (!AVATAR_RE.test(name) || !db.prepare('SELECT 1 FROM users WHERE avatar=?').get(name)) throw new HttpError(404, 'File not found');
  const file = path.join(UPLOAD_DIR, name);
  if (!fs.existsSync(file)) throw new HttpError(404, 'File not found');
  const mime = { jpg: 'image/jpeg', png: 'image/png', webp: 'image/webp' }[extOf(name)];
  // Every new photo gets a new name, so the browser may keep this one for good
  res.writeHead(200, { 'Content-Type': mime, 'Content-Length': fs.statSync(file).size, 'Cache-Control': 'private, max-age=31536000, immutable', 'X-Content-Type-Options': 'nosniff' });
  fs.createReadStream(file).pipe(res);
}

// ======================================================================
// User management (super admin only)
// ======================================================================
const requireSuper = (u) => { if (!isSuper(u)) deny('Only the super admin can manage users'); };
const USER_COLS = `u.id,u.name,u.email,u.role,u.dept_id,u.title,u.presence,u.status,u.avatar,u.created_at,d.code dept_code,
  (SELECT COUNT(*) FROM tasks t WHERE t.assignee_id=u.id AND t.status!='done') open_tasks,
  (SELECT MAX(s.expires_at) FROM sessions s WHERE s.user_id=u.id) last_session`;

route('GET', '/api/admin/users', ({ user }) => {
  requireSuper(user);
  return db.prepare(`SELECT ${USER_COLS} FROM users u LEFT JOIN departments d ON d.id=u.dept_id
    ORDER BY CASE u.status WHEN 'pending' THEN 0 ELSE 1 END, CASE u.role WHEN 'superadmin' THEN 0 WHEN 'admin' THEN 1 WHEN 'supervisor' THEN 2 ELSE 3 END, u.dept_id, u.id`).all();
});

// Password change requests from users
route('GET', '/api/admin/password-requests', ({ user }) => {
  requireSuper(user);
  return db.prepare(`SELECT r.id,r.created_at,u.id user_id,u.name,u.email,u.role,u.avatar,u.dept_id,d.code dept_code FROM password_requests r
    JOIN users u ON u.id=r.user_id LEFT JOIN departments d ON d.id=u.dept_id WHERE r.status='pending' ORDER BY r.id`).all();
});
route('POST', '/api/admin/password-requests/:id', async ({ req, user, params }) => {
  requireSuper(user);
  const { action } = await readJson(req);
  if (!['approve', 'reject'].includes(action)) throw bad('Invalid request data');
  const r = db.prepare("SELECT * FROM password_requests WHERE id=? AND status='pending'").get(Number(params.id));
  if (!r) throw new HttpError(404, 'This request was already handled or cancelled');
  tx(db, () => {
    db.prepare('UPDATE password_requests SET status=?, decided_by=?, decided_at=? WHERE id=?').run(action === 'approve' ? 'approved' : 'rejected', user.id, localIso(), r.id);
    // The user keeps this session (they asked for the change); every new log-in uses the new password
    if (action === 'approve') db.prepare('UPDATE users SET password_hash=? WHERE id=?').run(r.password_hash, r.user_id);
  });
  db.prepare("UPDATE notifications SET is_read=1 WHERE type='pw-request' AND ref_key=?").run(`pw-request:${r.id}`);
  if (action === 'approve') notify(r.user_id, 'pw-approved', 'Your new password was approved', '', '');
  else notify(r.user_id, 'pw-rejected', 'Your password change was not approved', '', '');
  return { ok: true };
});

function validateUserFields(b, { partial = false } = {}) {
  const out = {};
  if (!partial || 'name' in b) { out.name = str(b.name, 120); if (!out.name) throw bad('Please enter your full name'); }
  if (!partial || 'email' in b) { out.email = str(b.email, 200).toLowerCase(); if (!EMAIL_RE.test(out.email)) throw bad('Please enter a valid email'); }
  if (!partial || 'role' in b) { if (!ROLES.includes(b.role)) throw bad('Invalid role'); out.role = b.role; }
  if ('title' in b) out.title = str(b.title, 120);
  if (!partial || 'dept' in b) {
    if (b.dept) { const d = deptByCode(b.dept); if (!d) throw bad('Please choose a department'); out.dept_id = d.id; }
    else out.dept_id = null;
  }
  if ('status' in b) { if (!['active', 'pending', 'disabled'].includes(b.status)) throw bad('Invalid status'); out.status = b.status; }
  return out;
}
function checkRoleDept(role, deptId) {
  if ((role === 'supervisor' || role === 'staff') && !deptId) throw bad('Supervisors and staff must belong to a department');
}

route('POST', '/api/admin/users', async ({ req, user }) => {
  requireSuper(user);
  const b = await readJson(req);
  const f = validateUserFields(b);
  if (f.role === 'admin' || f.role === 'superadmin') f.dept_id = null;
  checkRoleDept(f.role, f.dept_id);
  checkPassword(b.password);
  if (db.prepare('SELECT 1 FROM users WHERE email=?').get(f.email)) throw new HttpError(409, 'This email is already registered');
  const id = Number(db.prepare("INSERT INTO users (name,email,password_hash,role,dept_id,title,status,created_at) VALUES (?,?,?,?,?,?,'active',?)")
    .run(f.name, f.email, hashPassword(b.password), f.role, f.dept_id, f.title || '', localIso()).lastInsertRowid);
  return db.prepare(`SELECT ${USER_COLS} FROM users u LEFT JOIN departments d ON d.id=u.dept_id WHERE u.id=?`).get(id);
});

route('PATCH', '/api/admin/users/:id', async ({ req, user, params }) => {
  requireSuper(user);
  const target = db.prepare('SELECT * FROM users WHERE id=?').get(Number(params.id));
  if (!target) throw new HttpError(404, 'User not found');
  const b = await readJson(req);
  const f = validateUserFields(b, { partial: true });
  const role = f.role ?? target.role;
  let deptId = 'dept_id' in f ? f.dept_id : target.dept_id;
  if (role === 'admin' || role === 'superadmin') deptId = null;
  f.dept_id = deptId;
  checkRoleDept(role, deptId);
  if (target.id === user.id && ((f.role && f.role !== 'superadmin') || (f.status && f.status !== 'active'))) throw bad('You cannot remove your own super admin access');
  if (f.email && f.email !== target.email && db.prepare('SELECT 1 FROM users WHERE email=? AND id!=?').get(f.email, target.id)) throw new HttpError(409, 'This email is already registered');
  if (target.role === 'superadmin' && ((f.role && f.role !== 'superadmin') || (f.status && f.status !== 'active'))) {
    const others = db.prepare("SELECT COUNT(*) c FROM users WHERE role='superadmin' AND status='active' AND id!=?").get(target.id).c;
    if (!others) throw bad('There must be at least one active super admin');
  }
  if ('password' in b && b.password) { checkPassword(b.password); f.password_hash = hashPassword(b.password); }
  const keys = Object.keys(f);
  tx(db, () => {
    if (keys.length) db.prepare(`UPDATE users SET ${keys.map((k) => `${k}=?`).join(',')} WHERE id=?`).run(...keys.map((k) => f[k]), target.id);
    // Moving department / disabling / password reset → end existing sessions
    if ((f.status && f.status !== 'active') || f.password_hash || (deptId !== target.dept_id) || (f.role && f.role !== target.role))
      db.prepare('DELETE FROM sessions WHERE user_id=?').run(target.id);
    // An admin reset replaces any password change the user was waiting for
    if (f.password_hash) db.prepare("UPDATE password_requests SET status='cancelled', decided_at=? WHERE user_id=? AND status='pending'").run(localIso(), target.id);
    // Leaving a department → unassign open tasks there so nothing is stuck with someone who cannot see it
    if (deptId !== target.dept_id) {
      db.prepare("UPDATE tasks SET assignee_id=NULL WHERE assignee_id=? AND status!='done'").run(target.id);
      db.prepare('DELETE FROM task_members WHERE user_id=?').run(target.id);
    }
  });
  return db.prepare(`SELECT ${USER_COLS} FROM users u LEFT JOIN departments d ON d.id=u.dept_id WHERE u.id=?`).get(target.id);
});

// ======================================================================
// Users / Team / Workload
// ======================================================================
route('GET', '/api/users', ({ user }) => {
  const depts = visibleDeptIds(db, user);
  return db.prepare(`SELECT u.id,u.name,u.role,u.title,u.presence,u.avatar,u.dept_id,d.code dept_code FROM users u LEFT JOIN departments d ON d.id=u.dept_id
    WHERE u.status='active' AND (u.dept_id IN (${inList(depts)}) OR u.role IN ('admin','superadmin')) ORDER BY u.dept_id, u.id`).all(...depts);
});

/** Everyone who can be added as a coworker on a task — staff and supervisors of every department (work is often shared) */
route('GET', '/api/colleagues', () => db.prepare(`SELECT u.id,u.name,u.role,u.title,u.presence,u.avatar,u.dept_id,d.code dept_code FROM users u JOIN departments d ON d.id=u.dept_id
  WHERE u.status='active' AND u.role IN ('staff','supervisor') ORDER BY u.dept_id, CASE u.role WHEN 'supervisor' THEN 0 ELSE 1 END, u.name`).all());

route('GET', '/api/team', ({ user, query }) => {
  const depts = scopeDepts(db, user, query.get('dept'));
  const list = membersWithLoad(db, depts);
  if (user.role !== 'staff') return list;
  // Staff see coworkers' workload numbers, but only the titles of tasks they are involved in
  const scope = taskScope(user);
  const mine = new Set(db.prepare(`SELECT t.id FROM tasks t WHERE t.dept_id IN (${inList(depts)}) AND ${scope.sql}`).all(...depts, ...scope.params).map((r) => r.id));
  return list.map((m) => ({ ...m, current: m.current.filter((x) => mine.has(x.id)) }));
});

route('GET', '/api/assignable', ({ user, query }) => {
  const d = deptByCode(query.get('dept') || user.dept_code);
  if (!d || !canSeeDept(user, d.id)) deny();
  let list = membersWithLoad(db, [d.id]);
  if (!canManageDept(user, d.id)) list = list.filter((m) => m.id === user.id);
  list = sortByAvailability(list);
  // A manager can take the task themselves (listed last, after the team)
  if (isAdmin(user)) {
    const mine = db.prepare("SELECT id,title,status,priority,due_date,progress FROM tasks WHERE assignee_id=? AND status!='done'").all(user.id);
    list.push({ id: user.id, name: user.name, email: user.email, role: user.role, title: user.title, presence: user.presence, dept_id: null, dept_code: null,
      workload: workloadFor(mine), current: mine.sort((a, b) => a.due_date.localeCompare(b.due_date)).slice(0, 3) });
  }
  return list;
});

// ======================================================================
// Tasks
// ======================================================================
const TASK_SELECT = `SELECT t.*, d.code dept_code, au.name assignee_name, au.presence assignee_presence, bu.name assigner_name,
  (SELECT COUNT(*) FROM files f WHERE f.task_id=t.id) file_count,
  (SELECT COUNT(*) FROM comments c WHERE c.task_id=t.id) comment_count,
  (SELECT COUNT(*) FROM task_members m WHERE m.task_id=t.id) member_count,
  (SELECT f.id FROM files f WHERE f.task_id=t.id AND f.kind='image' ORDER BY f.id DESC LIMIT 1) cover_file_id
  FROM tasks t JOIN departments d ON d.id=t.dept_id LEFT JOIN users au ON au.id=t.assignee_id LEFT JOIN users bu ON bu.id=t.assigner_id`;

function getTask(id) {
  const t = db.prepare(`${TASK_SELECT} WHERE t.id=?`).get(id);
  if (!t) throw new HttpError(404, 'Task not found');
  return t;
}
const taskPerms = (user, t) => ({
  edit: canEditTask(db, user, t), assign: canManageDept(user, t.dept_id), approve: canManageDept(user, t.dept_id),
  remove: canDeleteTask(user, t), upload: canSeeTask(db, user, t), members: canSetMembers(user, t),
});
const NO_ACCESS = 'You do not have access to this task';
const requireSeeTask = (user, t) => { if (!canSeeTask(db, user, t)) deny(NO_ACCESS); };
const taskMembers = (id) => db.prepare(`SELECT u.id,u.name,u.role,u.title,u.presence,u.dept_id,d.code dept_code FROM task_members m JOIN users u ON u.id=m.user_id
  LEFT JOIN departments d ON d.id=u.dept_id WHERE m.task_id=? ORDER BY u.dept_id=(SELECT dept_id FROM tasks WHERE id=?) DESC, u.dept_id, u.name`).all(id, id);

/** Coworkers must be active staff/supervisors (of any department — shared work); the assignee is left out (they see it anyway) */
function validateMembers(deptId, ids, assigneeId) {
  if (!Array.isArray(ids)) throw bad('Invalid request data');
  const clean = [...new Set(ids.map(Number).filter((x) => Number.isInteger(x) && x !== assigneeId))].slice(0, 50);
  for (const id of clean) {
    const u = activeUser(id);
    if (!u || !u.dept_id || !['staff', 'supervisor'].includes(u.role)) throw bad('Coworkers must be active staff or supervisors');
  }
  return clean;
}
/** Replace the coworker list; returns the ids that were newly added */
function setMembers(taskId, ids) {
  const before = new Set(db.prepare('SELECT user_id FROM task_members WHERE task_id=?').all(taskId).map((r) => r.user_id));
  if (ids.length) db.prepare(`DELETE FROM task_members WHERE task_id=? AND user_id NOT IN (${inList(ids)})`).run(taskId, ...ids);
  else db.prepare('DELETE FROM task_members WHERE task_id=?').run(taskId);
  for (const id of ids) db.prepare('INSERT OR IGNORE INTO task_members (task_id,user_id) VALUES (?,?)').run(taskId, id);
  return ids.filter((id) => !before.has(id));
}
/** Everyone involved in a task except `exceptId` (for notifications) */
const taskPeople = (t, exceptId) => [...new Set([t.assignee_id, t.assigner_id, t.created_by, ...taskMembers(t.id).map((m) => m.id)])].filter((x) => x && x !== exceptId);

route('GET', '/api/tasks', ({ user, query }) => {
  const depts = scopeDepts(db, user, query.get('dept'));
  const scope = taskScope(user);
  const mine = query.get('mine') === '1';
  // "My work" also lists tasks of other departments where I was added as a coworker
  const where = [mine ? `(t.dept_id IN (${inList(depts)}) OR EXISTS (SELECT 1 FROM task_members tm WHERE tm.task_id=t.id AND tm.user_id=?))` : `t.dept_id IN (${inList(depts)})`, scope.sql];
  const params = [...depts, ...(mine ? [user.id] : []), ...scope.params];
  const assignee = query.get('assignee');
  if (assignee === 'me') { where.push('t.assignee_id=?'); params.push(user.id); }
  // "My work": tasks I am responsible for or a coworker on
  if (mine) { where.push('(t.assignee_id=? OR EXISTS (SELECT 1 FROM task_members tm WHERE tm.task_id=t.id AND tm.user_id=?))'); params.push(user.id, user.id); }
  else if (assignee) { where.push('t.assignee_id=?'); params.push(Number(assignee)); }
  const q = query.get('q');
  if (q) { where.push('(t.title LIKE ? OR t.description LIKE ?)'); params.push(`%${q}%`, `%${q}%`); }
  if (query.get('hideOldDone') !== '0') { where.push("(t.status!='done' OR t.completed_at >= ?)"); params.push(addDays(ymd(), -30)); }
  return db.prepare(`${TASK_SELECT} WHERE ${where.join(' AND ')} ORDER BY t.sort, t.due_date`).all(...params);
});

route('GET', '/api/tasks/:id', ({ user, params }) => {
  const t = getTask(Number(params.id));
  requireSeeTask(user, t);
  const files = db.prepare('SELECT f.*, u.name uploader_name FROM files f LEFT JOIN users u ON u.id=f.uploaded_by WHERE f.task_id=? ORDER BY f.id DESC').all(t.id).map(fileOut);
  const comments = db.prepare('SELECT c.*, u.name user_name, u.role user_role FROM comments c JOIN users u ON u.id=c.user_id WHERE c.task_id=? ORDER BY c.id').all(t.id);
  return { ...t, files, comments, members: taskMembers(t.id), can: taskPerms(user, t) };
});

function validateAssignee(user, deptId, assigneeId) {
  if (assigneeId == null) return null;
  const a = activeUser(assigneeId);
  // Managers have no department: they may take a task in any department themselves
  if (a && a.id === user.id && isAdmin(user)) return a.id;
  if (!a || a.dept_id !== deptId) throw bad('The assignee must be in the same department as the task');
  if (!canManageDept(user, deptId) && a.id !== user.id) deny('Staff can only assign tasks to themselves');
  return a.id;
}

route('POST', '/api/tasks', async ({ req, user }) => {
  const b = await readJson(req);
  const dept = deptByCode(b.dept || user.dept_code);
  if (!dept) throw bad('Please choose a department');
  if (!canSeeDept(user, dept.id)) deny('You can only add tasks in your own department');
  const title = str(b.title, 200);
  if (!title) throw bad('Please enter a task name');
  const start = isYmd(b.start_date) ? b.start_date : ymd();
  const due = isYmd(b.due_date) ? b.due_date : start;
  if (due < start) throw bad('The due date cannot be before the start date');
  const priority = PRIORITY.includes(b.priority) ? b.priority : 'medium';
  let status = STATUS.includes(b.status) ? b.status : 'todo';
  if (status === 'done' && !canManageDept(user, dept.id)) status = 'todo';
  const assigneeId = validateAssignee(user, dept.id, int(b.assignee_id) ?? (user.role === 'staff' ? user.id : null));
  const memberIds = validateMembers(dept.id, b.member_ids ?? [], assigneeId).filter((x) => x !== user.id);
  const now = localIso();
  const sort = (db.prepare('SELECT MIN(sort) m FROM tasks WHERE dept_id=? AND status=?').get(dept.id, status).m ?? 1) - 1;
  const id = Number(db.prepare(`INSERT INTO tasks (title,description,dept_id,assignee_id,assigner_id,created_by,start_date,due_date,completed_at,priority,status,progress,sort,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(title, str(b.description), dept.id, assigneeId, user.id, user.id, start, due,
    status === 'done' ? now : null, priority, status, status === 'done' ? 100 : Math.max(0, Math.min(100, int(b.progress) || 0)), sort, now, now).lastInsertRowid);
  setMembers(id, memberIds);
  if (assigneeId && assigneeId !== user.id) notify(assigneeId, 'assign', '{name} assigned you a task', title, `#/task/${id}`, { name: user.name });
  for (const m of memberIds) notify(m, 'member', '{name} added you to a task', title, `#/task/${id}`, { name: user.name });
  return getTask(id);
});

route('PATCH', '/api/tasks/:id', async ({ req, user, params }) => {
  const t = getTask(Number(params.id));
  requireSeeTask(user, t);
  if (!canEditTask(db, user, t)) deny('You can only edit tasks you are responsible for or created');
  const b = await readJson(req);
  let memberIds = null;
  if ('member_ids' in b) {
    if (!canSetMembers(user, t)) deny('Only the assignee, the creator or a supervisor can choose coworkers');
    const aid = 'assignee_id' in b ? int(b.assignee_id) : t.assignee_id;
    memberIds = validateMembers(t.dept_id, b.member_ids, aid);
  }
  const manager = canManageDept(user, t.dept_id);
  const up = {};
  if ('title' in b) { up.title = str(b.title, 200); if (!up.title) throw bad('Please enter a task name'); }
  if ('description' in b) up.description = str(b.description);
  if ('priority' in b) { if (!PRIORITY.includes(b.priority)) throw bad('Invalid priority'); up.priority = b.priority; }
  if ('start_date' in b) { if (!isYmd(b.start_date)) throw bad('Invalid start date'); up.start_date = b.start_date; }
  if ('due_date' in b) { if (!isYmd(b.due_date)) throw bad('Invalid due date'); up.due_date = b.due_date; }
  if ((up.due_date ?? t.due_date) < (up.start_date ?? t.start_date)) throw bad('The due date cannot be before the start date');
  if ('progress' in b) { const p = int(b.progress); if (Number.isNaN(p) || p == null) throw bad('Invalid progress'); up.progress = Math.max(0, Math.min(100, p)); }
  if ('sort' in b && Number.isFinite(Number(b.sort))) up.sort = Number(b.sort);
  if ('assignee_id' in b) {
    const aid = int(b.assignee_id);
    if (aid !== t.assignee_id) {
      if (!manager) deny('Only a supervisor can change the assignee');
      up.assignee_id = validateAssignee(user, t.dept_id, aid);
      up.assigner_id = user.id;
    }
  }
  if ('status' in b && b.status !== t.status) {
    if (!STATUS.includes(b.status)) throw bad('Invalid status');
    if ((b.status === 'done' || t.status === 'done') && !manager) deny('Only a supervisor can approve or reopen a completed task. Move it to "In review" instead');
    up.status = b.status;
    if (b.status === 'done') { up.completed_at = localIso(); up.progress = 100; }
    else if (t.status === 'done') up.completed_at = null;
    if (b.status === 'review') up.progress = Math.max(up.progress ?? t.progress, 90);
  }
  if (Object.keys(up).length) {
    up.updated_at = localIso();
    const ks = Object.keys(up);
    db.prepare(`UPDATE tasks SET ${ks.map((k) => `${k}=?`).join(',')} WHERE id=?`).run(...ks.map((k) => up[k]), t.id);
  }
  const link = `#/task/${t.id}`;
  const title = up.title || t.title;
  if (memberIds) for (const m of setMembers(t.id, memberIds)) if (m !== user.id) notify(m, 'member', '{name} added you to a task', title, link, { name: user.name });
  if (up.assignee_id && up.assignee_id !== user.id) notify(up.assignee_id, 'assign', '{name} assigned you a task', title, link, { name: user.name });
  if (up.status === 'review')
    for (const l of db.prepare("SELECT id FROM users WHERE role='supervisor' AND status='active' AND dept_id=? AND id!=?").all(t.dept_id, user.id))
      notify(l.id, 'review', '{name} submitted a task for review', title, link, { name: user.name });
  if (up.status === 'done' && t.assignee_id && t.assignee_id !== user.id) notify(t.assignee_id, 'done', 'Your task was approved 🎉', title, link);
  if (up.status && up.status !== 'done' && up.status !== 'review' && t.assignee_id && t.assignee_id !== user.id && manager)
    notify(t.assignee_id, 'status', 'Task status changed to "{status}"', title, link, { status: up.status });
  return getTask(t.id);
});

route('DELETE', '/api/tasks/:id', ({ user, params }) => {
  const t = getTask(Number(params.id));
  if (!canSeeDept(user, t.dept_id) || !canDeleteTask(user, t)) deny('You cannot delete this task');
  const files = db.prepare('SELECT stored FROM files WHERE task_id=?').all(t.id);
  db.prepare('DELETE FROM tasks WHERE id=?').run(t.id);
  for (const f of files) fs.rm(path.join(UPLOAD_DIR, f.stored), { force: true }, () => {});
  return { ok: true };
});

route('POST', '/api/tasks/:id/comments', async ({ req, user, params }) => {
  const t = getTask(Number(params.id));
  requireSeeTask(user, t);
  const body = str((await readJson(req)).body, 3000);
  if (!body) throw bad('Please type a message');
  const id = Number(db.prepare('INSERT INTO comments (task_id,user_id,body,created_at) VALUES (?,?,?,?)').run(t.id, user.id, body, localIso()).lastInsertRowid);
  for (const uid of taskPeople(t, user.id))
    notify(uid, 'comment', '{name} commented', `${t.title}: ${body.slice(0, 80)}`, `#/task/${t.id}`, { name: user.name });
  return db.prepare('SELECT c.*, u.name user_name, u.role user_role FROM comments c JOIN users u ON u.id=c.user_id WHERE c.id=?').get(id);
});

// ======================================================================
// Review queue — supervisors/managers check work submitted "In review"
// ======================================================================
/** Departments whose work this user can approve */
const reviewDepts = (user) => visibleDeptIds(db, user).filter((id) => canManageDept(user, id));
const MEDIA_COLS = `,
  (SELECT f.id FROM files f WHERE f.task_id=t.id AND f.kind IN ('video','image') ORDER BY f.kind='video' DESC, f.id DESC LIMIT 1) media_id,
  (SELECT f.kind FROM files f WHERE f.task_id=t.id AND f.kind IN ('video','image') ORDER BY f.kind='video' DESC, f.id DESC LIMIT 1) media_kind
  FROM tasks t`;
const REVIEW_SELECT = TASK_SELECT.replace(/\n\s*FROM tasks t/, MEDIA_COLS);

route('GET', '/api/review', ({ user, query }) => {
  if (user.role === 'staff') deny('Only supervisors and managers can review tasks');
  const allowed = reviewDepts(user);
  const depts = scopeDepts(db, user, query.get('dept')).filter((id) => allowed.includes(id));
  if (query.get('state') === 'done')
    return db.prepare(`${REVIEW_SELECT} WHERE t.dept_id IN (${inList(depts)}) AND t.status='done' AND t.completed_at >= ? ORDER BY t.completed_at DESC LIMIT 100`)
      .all(...depts, addDays(ymd(), -30));
  // Oldest submission first — it has waited the longest
  return db.prepare(`${REVIEW_SELECT} WHERE t.dept_id IN (${inList(depts)}) AND t.status='review' ORDER BY t.updated_at, t.id`).all(...depts);
});

route('POST', '/api/tasks/:id/review', async ({ req, user, params }) => {
  const t = getTask(Number(params.id));
  if (!canManageDept(user, t.dept_id)) deny('Only supervisors and managers can review tasks');
  if (t.status !== 'review') throw new HttpError(409, 'This task is no longer waiting for review');
  const b = await readJson(req);
  const note = str(b.note, 3000);
  if (!['approve', 'changes'].includes(b.action)) throw bad('Invalid request data');
  if (b.action === 'changes' && !note) throw bad('Please write what needs to be changed');
  const now = localIso();
  tx(db, () => {
    if (b.action === 'approve') db.prepare("UPDATE tasks SET status='done', completed_at=?, progress=100, updated_at=? WHERE id=?").run(now, now, t.id);
    else db.prepare("UPDATE tasks SET status='doing', completed_at=NULL, updated_at=? WHERE id=?").run(now, t.id);
    if (note) db.prepare('INSERT INTO comments (task_id,user_id,body,created_at) VALUES (?,?,?,?)').run(t.id, user.id, b.action === 'changes' ? `↩ ${note}` : note, now);
  });
  const link = `#/task/${t.id}`;
  if (t.assignee_id && t.assignee_id !== user.id) {
    if (b.action === 'approve') notify(t.assignee_id, 'done', 'Your task was approved 🎉', t.title, link);
    else notify(t.assignee_id, 'changes', '{name} asked for changes', `${t.title}: ${note.slice(0, 80)}`, link, { name: user.name });
  }
  return getTask(t.id);
});

// ======================================================================
// Video conversion — browsers (Chrome/Edge on Windows especially) cannot show HEVC/H.265 or 10-bit HDR video,
// which is the iPhone default. When ffmpeg is installed (see Dockerfile), such uploads are converted to
// MP4/H.264 in the background, one at a time. Without ffmpeg videos are kept exactly as uploaded.
// ======================================================================
const FFMPEG = process.env.FFMPEG_PATH || 'ffmpeg';
const FFPROBE = process.env.FFPROBE_PATH || 'ffprobe';
let hasFfmpeg = false;
const converting = new Set();
let videoQueue = Promise.resolve();
const run = (bin, args, timeout) => new Promise((resolve, reject) =>
  execFile(bin, args, { timeout, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => (err ? reject(Object.assign(err, { stderr })) : resolve(stdout))));

/** null = fine as is; otherwise 'remux' (only the container is wrong) or 'encode' */
async function videoNeeds(file, ext) {
  let s;
  try { s = JSON.parse(await run(FFPROBE, ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=codec_name,pix_fmt', '-of', 'json', file], 30_000)).streams?.[0]; }
  catch { return null; }
  if (!s) return null; // no picture at all — nothing to convert
  const codecOk = ['h264', 'vp8', 'vp9', 'av1'].includes(s.codec_name) && (!s.pix_fmt || s.pix_fmt === 'yuv420p');
  const containerOk = ['mp4', 'm4v', 'webm'].includes(ext);
  if (codecOk && containerOk) return null;
  return codecOk && s.codec_name === 'h264' ? 'remux' : 'encode';
}
const fileOut = (f) => ({ ...f, processing: converting.has(f.id) });

function queueVideo(id, mode) {
  converting.add(id);
  videoQueue = videoQueue.then(() => convertVideo(id, mode)
    .catch((e) => console.error(`Video ${id} conversion failed:`, e.message, String(e.stderr || '').slice(-500)))
    .finally(() => converting.delete(id)));
}
async function convertVideo(id, mode) {
  const f = db.prepare('SELECT * FROM files WHERE id=?').get(id);
  if (!f) return;
  const src = path.join(UPLOAD_DIR, f.stored);
  if (!fs.existsSync(src)) return;
  const stored = `${crypto.randomBytes(16).toString('hex')}.mp4`;
  const dest = path.join(UPLOAD_DIR, stored);
  // Longest side at most 1920px, even dimensions; phone rotation is applied automatically
  const scale = "scale='if(gte(iw,ih),min(1920,iw),-2)':'if(gte(iw,ih),-2,min(1920,ih))'";
  const video = mode === 'remux' ? ['-c:v', 'copy'] : ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-pix_fmt', 'yuv420p', '-vf', scale];
  const started = Date.now();
  try {
    await run(FFMPEG, ['-v', 'error', '-y', '-i', src, '-map', '0:v:0', '-map', '0:a:0?', ...video, '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart', dest], 30 * 60_000);
  } catch (e) { fs.rm(dest, { force: true }, () => {}); throw e; }
  const size = fs.statSync(dest).size;
  const name = f.name.replace(/\.[^.]+$/, '') + '.mp4';
  const r = db.prepare("UPDATE files SET stored=?, name=?, mime='video/mp4', size=? WHERE id=? AND stored=?").run(stored, name, size, f.id, f.stored);
  if (!r.changes) { fs.rm(dest, { force: true }, () => {}); return; } // deleted meanwhile
  fs.rm(src, { force: true }, () => {});
  console.log(`Video ${id} converted (${mode}) in ${Math.round((Date.now() - started) / 1000)}s: ${name}`);
}
/** On start: detect ffmpeg, then check every stored video once (fixes videos uploaded before conversion existed) */
run(FFMPEG, ['-version'], 10_000).then(async () => {
  hasFfmpeg = true;
  console.log('  ffmpeg found: unplayable videos (HEVC/H.265, 10-bit, .mov) will be converted to MP4/H.264');
  for (const f of db.prepare("SELECT id,stored FROM files WHERE kind='video'").all()) {
    const mode = await videoNeeds(path.join(UPLOAD_DIR, f.stored), extOf(f.stored));
    if (mode) queueVideo(f.id, mode);
  }
}, () => console.log('  ffmpeg not found: videos are kept exactly as uploaded'));

// ======================================================================
// Files
// ======================================================================
route('POST', '/api/tasks/:id/files', async ({ req, user, params }) => {
  const t = getTask(Number(params.id));
  if (!canSeeTask(db, user, t)) deny('You can only upload files to tasks you can see');
  let name;
  try { name = decodeURIComponent(String(req.headers['x-file-name'] || '')); } catch { name = ''; }
  name = path.basename(name).replace(/[\u0000-\u001f<>:"/\\|?*]/g, '_').slice(0, 180);
  if (!name) throw bad('File name is missing');
  const ext = extOf(name);
  const kind = EXT_KIND[ext];
  const rule = fileRuleFor(t.dept_code);
  if (!kind || ext === 'svg' || !rule.kinds.includes(kind)) throw new HttpError(415, 'This department only accepts: {types}', { types: rule.label, _translate: ['types'] });
  const limit = MAX_SIZE[kind] || MAX_SIZE.default;
  const mb = Math.round(limit / 1048576);
  if (Number(req.headers['content-length'] || 0) > limit) throw new HttpError(413, 'File is larger than {mb} MB', { mb });
  const stored = `${crypto.randomBytes(16).toString('hex')}.${ext}`;
  const dest = path.join(UPLOAD_DIR, stored);
  let size = 0;
  try {
    await pipeline(req, async function* (src) {
      for await (const chunk of src) { size += chunk.length; if (size > limit) throw new HttpError(413, 'File is larger than {mb} MB', { mb }); yield chunk; }
    }, fs.createWriteStream(dest));
  } catch (e) { fs.rm(dest, { force: true }, () => {}); throw e; }
  if (!size) { fs.rm(dest, { force: true }, () => {}); throw bad('The file is empty'); }
  const id = Number(db.prepare('INSERT INTO files (task_id,dept_id,name,stored,mime,size,kind,uploaded_by,created_at) VALUES (?,?,?,?,?,?,?,?,?)')
    .run(t.id, t.dept_id, name, stored, EXT_MIME[ext] || 'application/octet-stream', size, kind, user.id, localIso()).lastInsertRowid);
  if (kind === 'video' && hasFfmpeg) { const mode = await videoNeeds(dest, ext); if (mode) queueVideo(id, mode); }
  if (t.assignee_id && t.assignee_id !== user.id) notify(t.assignee_id, 'file', '{name} attached a file to your task', `${t.title}: ${name}`, `#/task/${t.id}`, { name: user.name });
  return fileOut(db.prepare('SELECT f.*, u.name uploader_name FROM files f LEFT JOIN users u ON u.id=f.uploaded_by WHERE f.id=?').get(id));
});

route('GET', '/api/files', ({ user, query }) => {
  const depts = scopeDepts(db, user, query.get('dept'));
  const scope = taskScope(user);
  return db.prepare(`SELECT f.*, u.name uploader_name, t.title task_title, d.code dept_code FROM files f JOIN departments d ON d.id=f.dept_id
    LEFT JOIN users u ON u.id=f.uploaded_by JOIN tasks t ON t.id=f.task_id WHERE f.dept_id IN (${inList(depts)}) AND ${scope.sql} ORDER BY f.id DESC`).all(...depts, ...scope.params).map(fileOut);
});
/** A file is visible exactly when its task is */
function canSeeFile(user, f) {
  const t = f.task_id ? db.prepare('SELECT * FROM tasks WHERE id=?').get(f.task_id) : null;
  return t ? canSeeTask(db, user, t) : canManageDept(user, f.dept_id);
}

route('DELETE', '/api/files/:id', ({ user, params }) => {
  const f = db.prepare('SELECT * FROM files WHERE id=?').get(Number(params.id));
  if (!f) throw new HttpError(404, 'File not found');
  if (!canSeeFile(user, f) || !(f.uploaded_by === user.id || canManageDept(user, f.dept_id))) deny('You can only delete files you uploaded');
  db.prepare('DELETE FROM files WHERE id=?').run(f.id);
  fs.rm(path.join(UPLOAD_DIR, f.stored), { force: true }, () => {});
  return { ok: true };
});

function serveUpload(req, res, user, id, download) {
  const f = db.prepare('SELECT * FROM files WHERE id=?').get(id);
  if (!f) throw new HttpError(404, 'File not found');
  if (!canSeeFile(user, f)) deny('You do not have access to this file');
  const file = path.join(UPLOAD_DIR, f.stored);
  if (!file.startsWith(UPLOAD_DIR) || !fs.existsSync(file)) throw new HttpError(404, 'File not found');
  const stat = fs.statSync(file);
  // The stored name changes when a video is converted, so it doubles as a version tag: browsers revalidate (cheap 304)
  const etag = `"${f.stored}"`;
  if (req.headers['if-none-match'] === etag) { res.writeHead(304, { ETag: etag, 'Cache-Control': 'private, no-cache' }); return res.end(); }
  const headers = {
    'Content-Type': f.mime,
    'Content-Disposition': `${download ? 'attachment' : 'inline'}; filename*=UTF-8''${encodeURIComponent(f.name)}`,
    'Accept-Ranges': 'bytes',
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'private, no-cache',
    ETag: etag,
  };
  // SVG/text may contain script — serve sandboxed (PDF must not be sandboxed or the browser viewer breaks)
  if (f.mime.startsWith('image/svg') || f.mime.startsWith('text/')) headers['Content-Security-Policy'] = "sandbox; default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'";
  const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
  if (range) {
    const start = range[1] ? Number(range[1]) : stat.size - Number(range[2]);
    let end = range[1] && range[2] ? Number(range[2]) : stat.size - 1;
    if (start >= stat.size || start > end) { res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` }); return res.end(); }
    end = Math.min(end, stat.size - 1);
    res.writeHead(206, { ...headers, 'Content-Range': `bytes ${start}-${end}/${stat.size}`, 'Content-Length': end - start + 1 });
    return fs.createReadStream(file, { start, end }).pipe(res);
  }
  res.writeHead(200, { ...headers, 'Content-Length': stat.size });
  fs.createReadStream(file).pipe(res);
}

// ======================================================================
// Meetings
// ======================================================================
function meetingRows(user, extraWhere = '', extraParams = []) {
  let where = '1=1';
  const params = [];
  if (!isAdmin(user)) {
    where = '(m.organizer_id=? OR EXISTS (SELECT 1 FROM meeting_attendees a WHERE a.meeting_id=m.id AND a.user_id=?)' + (user.role === 'supervisor' ? ' OR m.dept_id=?)' : ')');
    params.push(user.id, user.id);
    if (user.role === 'supervisor') params.push(user.dept_id);
  }
  const rows = db.prepare(`SELECT m.*, u.name organizer_name, d.code dept_code FROM meetings m JOIN users u ON u.id=m.organizer_id LEFT JOIN departments d ON d.id=m.dept_id
    WHERE ${where} ${extraWhere} ORDER BY m.start_at`).all(...params, ...extraParams);
  const att = db.prepare('SELECT a.user_id, a.response, u.name, u.dept_id, d.code dept_code FROM meeting_attendees a JOIN users u ON u.id=a.user_id LEFT JOIN departments d ON d.id=u.dept_id WHERE a.meeting_id=? ORDER BY u.id');
  return rows.map((m) => {
    const attendees = att.all(m.id);
    const mine = attendees.find((a) => a.user_id === user.id);
    return { ...m, attendees, my_response: mine ? mine.response : null, can_delete: m.organizer_id === user.id || isAdmin(user) };
  });
}
route('GET', '/api/meetings', ({ user, query }) => {
  const from = query.get('from'), to = query.get('to');
  const w = []; const p = [];
  if (isYmd(from)) { w.push('AND m.end_at >= ?'); p.push(from); }
  if (isYmd(to)) { w.push('AND m.start_at < ?'); p.push(addDays(to, 1)); }
  return meetingRows(user, w.join(' '), p);
});
route('POST', '/api/meetings', async ({ req, user }) => {
  if (user.role === 'staff') deny('Only supervisors and managers can schedule meetings');
  const b = await readJson(req);
  const title = str(b.title, 200);
  if (!title) throw bad('Please enter a meeting title');
  if (!isLocalDateTime(b.start_at) || !isLocalDateTime(b.end_at)) throw bad('Please enter a valid date and time');
  if (b.end_at <= b.start_at) throw bad('The end time must be after the start time');
  const url = str(b.online_url, 500);
  if (url && !/^https?:\/\//i.test(url)) throw bad('The online link must start with http:// or https://');
  const ids = [...new Set((Array.isArray(b.attendee_ids) ? b.attendee_ids : []).map(Number).filter((x) => Number.isInteger(x) && x !== user.id))];
  if (!ids.length) throw bad('Please choose at least one attendee');
  const people = ids.map(activeUser);
  if (people.some((p) => !p)) throw bad('Some attendees were not found');
  if (!isAdmin(user) && people.some((p) => p.dept_id !== user.dept_id)) deny('Supervisors can only invite people from their own department');
  const deptSet = new Set(people.map((p) => p.dept_id).concat(isAdmin(user) ? [] : [user.dept_id]));
  const deptId = deptSet.size === 1 ? [...deptSet][0] : null;
  const start = b.start_at.slice(0, 16) + ':00', end = b.end_at.slice(0, 16) + ':00';
  const id = tx(db, () => {
    const mid = Number(db.prepare('INSERT INTO meetings (title,start_at,end_at,location,online_url,agenda,dept_id,organizer_id,created_at) VALUES (?,?,?,?,?,?,?,?,?)')
      .run(title, start, end, str(b.location, 200), url, str(b.agenda), deptId, user.id, localIso()).lastInsertRowid);
    db.prepare("INSERT INTO meeting_attendees (meeting_id,user_id,response) VALUES (?,?,'accepted')").run(mid, user.id);
    for (const p of people) db.prepare("INSERT INTO meeting_attendees (meeting_id,user_id,response) VALUES (?,?,'pending')").run(mid, p.id);
    return mid;
  });
  for (const p of people) notify(p.id, 'meeting', '{name} invited you to a meeting', `${title} — ${start.slice(0, 10)} ${start.slice(11, 16)}`, '#/meetings', { name: user.name }, `meet-invite:${id}`);
  return meetingRows(user, 'AND m.id=?', [id])[0];
});
route('POST', '/api/meetings/:id/respond', async ({ req, user, params }) => {
  const { response } = await readJson(req);
  if (!['accepted', 'declined'].includes(response)) throw bad('Invalid response');
  const m = db.prepare('SELECT * FROM meetings WHERE id=?').get(Number(params.id));
  if (!m) throw new HttpError(404, 'Meeting not found');
  const r = db.prepare('UPDATE meeting_attendees SET response=? WHERE meeting_id=? AND user_id=?').run(response, m.id, user.id);
  if (!r.changes) deny('You are not on the attendee list for this meeting');
  if (m.organizer_id !== user.id)
    notify(m.organizer_id, 'rsvp', response === 'accepted' ? '{name} accepted the meeting' : '{name} declined the meeting', m.title, '#/meetings', { name: user.name }, `rsvp:${m.id}:${user.id}:${response}:${Date.now()}`);
  return meetingRows(user, 'AND m.id=?', [m.id])[0];
});
route('DELETE', '/api/meetings/:id', ({ user, params }) => {
  const m = db.prepare('SELECT * FROM meetings WHERE id=?').get(Number(params.id));
  if (!m) throw new HttpError(404, 'Meeting not found');
  if (m.organizer_id !== user.id && !isAdmin(user)) deny('Only the organizer can cancel this meeting');
  const att = db.prepare('SELECT user_id FROM meeting_attendees WHERE meeting_id=?').all(m.id);
  db.prepare('DELETE FROM meetings WHERE id=?').run(m.id);
  for (const a of att) if (a.user_id !== user.id) notify(a.user_id, 'meeting', 'Meeting cancelled', m.title, '#/meetings');
  return { ok: true };
});

// ======================================================================
// Notifications
// ======================================================================
function generateReminders(user) {
  const today = ymd();
  for (const t of db.prepare("SELECT id,title,due_date FROM tasks WHERE assignee_id=? AND status!='done' AND due_date BETWEEN ? AND ?").all(user.id, today, addDays(today, 2)))
    notify(user.id, 'due', t.due_date === today ? 'Task due today' : 'Task due soon', t.title, `#/task/${t.id}`, {}, `due:${t.id}:${t.due_date}`);
  for (const t of db.prepare("SELECT id,title FROM tasks WHERE assignee_id=? AND status!='done' AND due_date < ?").all(user.id, today))
    notify(user.id, 'overdue', 'Task is overdue', t.title, `#/task/${t.id}`, {}, `overdue:${t.id}`);
  const nowIso = localIso(), next = localIso(new Date(Date.now() + 24 * 3600_000));
  for (const m of db.prepare(`SELECT m.id,m.title,m.start_at FROM meetings m JOIN meeting_attendees a ON a.meeting_id=m.id
    WHERE a.user_id=? AND a.response!='declined' AND m.start_at BETWEEN ? AND ?`).all(user.id, nowIso, next))
    notify(user.id, 'meeting-soon', 'Meeting within 24 hours', `${m.title} — ${m.start_at.slice(11, 16)}`, '#/meetings', {}, `meet-soon:${m.id}`);
}
route('GET', '/api/notifications', ({ user }) => {
  generateReminders(user);
  const items = db.prepare('SELECT * FROM notifications WHERE user_id=? ORDER BY id DESC LIMIT 40').all(user.id);
  const unread = db.prepare('SELECT COUNT(*) c FROM notifications WHERE user_id=? AND is_read=0').get(user.id).c;
  const out = { items, unread };
  if (user.role !== 'staff') {
    const depts = reviewDepts(user);
    out.reviewCount = db.prepare(`SELECT COUNT(*) c FROM tasks WHERE status='review' AND dept_id IN (${inList(depts)})`).get(...depts).c;
  }
  if (isSuper(user)) out.pwRequests = db.prepare("SELECT COUNT(*) c FROM password_requests WHERE status='pending'").get().c;
  return out;
});
route('POST', '/api/notifications/read', async ({ req, user }) => {
  const { id } = await readJson(req);
  if (id) db.prepare('UPDATE notifications SET is_read=1 WHERE id=? AND user_id=?').run(Number(id), user.id);
  else db.prepare('UPDATE notifications SET is_read=1 WHERE user_id=?').run(user.id);
  return { ok: true };
});

// ======================================================================
// KPI
// ======================================================================
route('GET', '/api/kpi', ({ user, query }) => {
  const period = query.get('period') === 'month' ? 'month' : 'week';
  const depts = scopeDepts(db, user, query.get('dept'));
  let people = db.prepare(`SELECT u.id,u.name,u.title,u.role,u.dept_id,d.code dept_code FROM users u JOIN departments d ON d.id=u.dept_id
    WHERE u.status='active' AND u.dept_id IN (${inList(depts)}) AND u.role='staff' ORDER BY u.id`).all(...depts);
  if (user.role === 'staff') people = people.filter((p) => p.id === user.id);
  const ids = people.map((p) => p.id);
  const tasks = db.prepare(`SELECT id,assignee_id,dept_id,status,start_date,due_date,completed_at FROM tasks WHERE assignee_id IN (${inList(ids)})`).all(...ids);
  const rows = people.map((p) => ({ ...p, ...kpiFor(tasks.filter((t) => t.assignee_id === p.id)) }));
  for (const d of depts) rows.filter((r) => r.dept_id === d).sort((a, b) => b.score - a.score || b.done - a.done).forEach((r, i) => { r.rank = i + 1; });
  const focus = int(query.get('user'));
  if (focus && !ids.includes(focus)) deny("You do not have access to this employee's KPI");
  return {
    period,
    summary: kpiFor(tasks),
    series: kpiSeries(focus ? tasks.filter((t) => t.assignee_id === focus) : tasks, period),
    users: rows.sort((a, b) => a.dept_id - b.dept_id || a.rank - b.rank),
  };
});

// ======================================================================
// Dashboard
// ======================================================================
route('GET', '/api/dashboard', ({ user, query }) => {
  const today = ymd();
  const depts = scopeDepts(db, user, query.get('dept'));
  const scope = taskScope(user);
  const all = db.prepare(`${TASK_SELECT} WHERE t.dept_id IN (${inList(depts)}) AND ${scope.sql}`).all(...depts, ...scope.params);
  const open = all.filter((t) => t.status !== 'done');
  const byStatus = Object.fromEntries(STATUS.map((s) => [s, s === 'done'
    ? all.filter((t) => t.status === 'done' && t.completed_at >= addDays(today, -30)).length
    : all.filter((t) => t.status === s).length]));
  const lite = (t) => ({ id: t.id, title: t.title, dept_code: t.dept_code, due_date: t.due_date, status: t.status, priority: t.priority, progress: t.progress, assignee_name: t.assignee_name, assignee_id: t.assignee_id });
  const members = membersWithLoad(db, depts);
  const staffIds = members.filter((m) => m.role === 'staff').map((m) => m.id);
  const kpiTasks = all.filter((t) => staffIds.includes(t.assignee_id));
  const overdue = open.filter((t) => t.due_date < today);
  const result = {
    today,
    statusCounts: byStatus,
    openCount: open.length,
    overdue: overdue.sort((a, b) => a.due_date.localeCompare(b.due_date)).slice(0, 8).map(lite),
    overdueCount: overdue.length,
    dueSoon: open.filter((t) => t.due_date >= today && t.due_date <= addDays(today, 3)).sort((a, b) => a.due_date.localeCompare(b.due_date)).slice(0, 8).map(lite),
    people: {
      total: members.length,
      free: members.filter((m) => m.presence !== 'away' && m.workload.level === 'free').length,
      balanced: members.filter((m) => m.presence !== 'away' && m.workload.level === 'balanced').length,
      overloaded: members.filter((m) => m.presence !== 'away' && m.workload.level === 'overloaded').length,
      away: members.filter((m) => m.presence === 'away').length,
    },
    members: sortByAvailability(members).map((m) => ({ id: m.id, name: m.name, title: m.title, role: m.role, dept_code: m.dept_code, presence: m.presence, workload: m.workload })),
    kpi: kpiFor(kpiTasks),
    series: kpiSeries(kpiTasks, 'week'),
  };
  if (depts.length > 1) {
    result.perDept = depts.map((id) => {
      const d = db.prepare('SELECT code FROM departments WHERE id=?').get(id);
      const ts = all.filter((t) => t.dept_id === id);
      const ms = members.filter((m) => m.dept_id === id);
      return {
        code: d.code,
        counts: Object.fromEntries(STATUS.slice(0, 3).map((s) => [s, ts.filter((t) => t.status === s).length])),
        overdue: ts.filter((t) => t.status !== 'done' && t.due_date < today).length,
        free: ms.filter((m) => m.presence !== 'away' && m.workload.level === 'free').length,
        members: ms.length,
        kpi: kpiFor(ts.filter((t) => staffIds.includes(t.assignee_id))),
      };
    });
  }
  const mine = db.prepare(`${TASK_SELECT} WHERE t.assignee_id=?`).all(user.id);
  const myOpen = mine.filter((t) => t.status !== 'done');
  result.mine = {
    today: myOpen.filter((t) => t.start_date <= today).sort((a, b) => a.due_date.localeCompare(b.due_date)).map(lite),
    dueSoon: myOpen.filter((t) => t.due_date <= addDays(today, 3)).sort((a, b) => a.due_date.localeCompare(b.due_date)).map(lite),
    upcoming: myOpen.filter((t) => t.start_date > today).length,
    workload: workloadFor(mine),
    kpi: kpiFor(mine),
    doneThisMonth: mine.filter((t) => t.status === 'done' && t.completed_at && t.completed_at.slice(0, 7) === today.slice(0, 7)).length,
  };
  result.meetings = meetingRows(user, 'AND m.end_at >= ? AND EXISTS (SELECT 1 FROM meeting_attendees a2 WHERE a2.meeting_id=m.id AND a2.user_id=?)', [localIso(), user.id]).slice(0, 5);
  if (isSuper(user)) result.pendingUsers = db.prepare("SELECT COUNT(*) c FROM users WHERE status='pending'").get().c;
  return result;
});

// ======================================================================
// Weekly report ("Present") — work from Monday to Friday, for the Saturday meeting.
//   staff:       their own work
//   supervisor:  their own work + their department, person by person
//   manager:     their own work + every department, person by person
// ======================================================================
const REPORT_SELECT = `SELECT t.id,t.title,t.dept_id,d.code dept_code,t.assignee_id,au.name assignee_name,t.status,t.priority,t.progress,
  t.start_date,t.due_date,t.completed_at,t.created_at FROM tasks t JOIN departments d ON d.id=t.dept_id LEFT JOIN users au ON au.id=t.assignee_id`;

/** Split tasks into: done this week, still open at the end of the week, planned for next week */
function weekReport(tasks, ws) {
  const we = addDays(ws, 6), fri = addDays(ws, 4), today = ymd();
  const ref = today < fri ? today : fri; // "overdue" = past due on that day (today, or Friday for past weeks)
  const nextS = addDays(ws, 7), nextE = addDays(ws, 13);
  const doneOn = (t) => (t.status === 'done' && t.completed_at ? t.completed_at.slice(0, 10) : null);
  const lite = (t, extra) => ({
    id: t.id, title: t.title, dept_code: t.dept_code, assignee_id: t.assignee_id, assignee_name: t.assignee_name, status: t.status,
    priority: t.priority, progress: t.progress, start_date: t.start_date, due_date: t.due_date, completed_at: t.completed_at, ...extra,
  });
  const done = tasks.filter((t) => { const c = doneOn(t); return c && c >= ws && c <= we; })
    .sort((a, b) => a.completed_at.localeCompare(b.completed_at)).map((t) => lite(t, { late: doneOn(t) > t.due_date }));
  // Open at the end of that week (a task finished in a later week was still open then)
  const open = tasks.filter((t) => { const c = doneOn(t); return t.created_at.slice(0, 10) <= we && t.start_date <= we && !(c && c <= we); })
    .map((t) => lite(t, { overdue: t.due_date < ref, finished_later: doneOn(t) }))
    .sort((a, b) => b.overdue - a.overdue || a.due_date.localeCompare(b.due_date));
  const next = tasks.filter((t) => { const c = doneOn(t); return !(c && c <= we) && t.created_at.slice(0, 10) <= we && ((t.start_date >= nextS && t.start_date <= nextE) || (t.due_date >= nextS && t.due_date <= nextE)); })
    .sort((a, b) => a.due_date.localeCompare(b.due_date)).map((t) => lite(t, {}));
  const late = done.filter((t) => t.late).length;
  return {
    summary: {
      done: done.length, onTime: done.length - late, late, onTimeRate: done.length ? Math.round(((done.length - late) / done.length) * 100) : 0,
      open: open.length, overdue: open.filter((t) => t.overdue).length, next: next.length,
    },
    done, open, next,
  };
}

route('GET', '/api/report', ({ user, query }) => {
  const ws = weekStart(parseYmd(isYmd(query.get('week')) ? query.get('week') : ymd()));
  const recent = "(t.status!='done' OR t.completed_at >= ?)"; // older finished work cannot appear in this week
  const out = { week: { start: ws, end: addDays(ws, 4), prev: addDays(ws, -7), next: addDays(ws, 7) }, today: ymd() };
  // Own work (everyone): tasks I am responsible for or a coworker on
  out.mine = weekReport(db.prepare(`${REPORT_SELECT} WHERE (t.assignee_id=? OR EXISTS (SELECT 1 FROM task_members tm WHERE tm.task_id=t.id AND tm.user_id=?)) AND ${recent}`)
    .all(user.id, user.id, ws), ws);
  if (user.role === 'staff') return out;
  // Leaders: their department (supervisor) or every department (manager), person by person
  const depts = scopeDepts(db, user, query.get('dept')).filter((id) => canManageDept(user, id));
  const people = db.prepare(`SELECT id,name,title,role,dept_id FROM users WHERE status='active' AND role IN ('supervisor','staff') AND dept_id=?
    ORDER BY CASE role WHEN 'supervisor' THEN 0 ELSE 1 END, name`);
  const coworkers = db.prepare('SELECT m.task_id,m.user_id FROM task_members m JOIN tasks t ON t.id=m.task_id WHERE t.dept_id=?');
  out.depts = depts.map((id) => {
    const d = db.prepare('SELECT code FROM departments WHERE id=?').get(id);
    const tasks = db.prepare(`${REPORT_SELECT} WHERE t.dept_id=? AND ${recent}`).all(id, ws);
    const members = new Map();
    for (const r of coworkers.all(id)) members.set(r.task_id, [...(members.get(r.task_id) || []), r.user_id]);
    const list = people.all(id);
    const known = new Set(list.map((p) => p.id));
    // Work this department's people do as coworkers on other departments' tasks
    const shared = db.prepare(`${REPORT_SELECT.replace(/FROM tasks t/, ', m.user_id helper_id FROM tasks t JOIN task_members m ON m.task_id=t.id JOIN users mu ON mu.id=m.user_id')} WHERE mu.dept_id=? AND t.dept_id!=? AND ${recent}`).all(id, id, ws);
    // Everyone gets credit for tasks they are assignee of or coworker on
    const rows = list.map((p) => ({ ...p, ...weekReport([...tasks.filter((t) => t.assignee_id === p.id || members.get(t.id)?.includes(p.id)), ...shared.filter((t) => t.helper_id === p.id)], ws) }));
    // Tasks of people outside the member list: a manager working in this department, someone who left, or nobody
    const others = new Map(); // key: manager id, or 0 = not assigned / left the department
    for (const t of tasks) {
      if (known.has(t.assignee_id)) continue;
      const u = t.assignee_id ? userById(t.assignee_id) : null;
      const key = u && u.status === 'active' && isAdmin(u) ? u.id : 0;
      others.set(key, [...(others.get(key) || []), t]);
    }
    for (const [key, ts] of [...others].sort((a, b) => (a[0] === 0) - (b[0] === 0))) {
      const r = weekReport(ts, ws);
      if (!r.done.length && !r.open.length && !r.next.length) continue;
      const u = key ? db.prepare('SELECT id,name,title,role FROM users WHERE id=?').get(key) : null;
      rows.push({ id: u?.id ?? null, name: u?.name ?? '', title: u?.title ?? '', role: u?.role ?? null, dept_id: null, ...r });
    }
    return { code: d.code, summary: weekReport(tasks, ws).summary, people: rows };
  });
  const sum = (k) => out.depts.reduce((s, d) => s + d.summary[k], 0);
  const done = sum('done'), onTime = sum('onTime');
  out.summary = { done, onTime, late: sum('late'), onTimeRate: done ? Math.round((onTime / done) * 100) : 0, open: sum('open'), overdue: sum('overdue'), next: sum('next') };
  return out;
});

// ======================================================================
// Monitor — charging stations and their chargers
// ======================================================================
const STATION_STATUS = ['active', 'coming_soon', 'closed'];
const CHARGER_STATUS = ['ok', 'fault', 'offline', 'maintenance'];
const PROBLEM = ['fault', 'offline'];
const requireMonitor = (user) => { if (!canMonitor(user)) deny('Only the IT team, supervisors and managers can open Monitor'); };
const requireManageStations = (user) => { if (!canManageStations(user)) deny('Only managers and the IT supervisor can change stations and chargers'); };
const CHARGER_SELECT = `SELECT c.*, u.name updated_by_name, t.title task_title, t.status task_status
  FROM chargers c LEFT JOIN users u ON u.id=c.updated_by LEFT JOIN tasks t ON t.id=c.task_id`;
const getStation = (id) => { const s = db.prepare('SELECT * FROM stations WHERE id=?').get(id); if (!s) throw new HttpError(404, 'Station not found'); return s; };
const getCharger = (id) => {
  const c = db.prepare(`${CHARGER_SELECT} WHERE c.id=?`).get(id);
  if (!c) throw new HttpError(404, 'Charger not found');
  return c;
};
/** IT team (to fix it) + managers, except whoever made the change */
const monitorPeople = (exceptId) => db.prepare(`SELECT u.id FROM users u LEFT JOIN departments d ON d.id=u.dept_id
  WHERE u.status='active' AND u.id!=? AND (d.code='it' OR u.role IN ('admin','superadmin'))`).all(exceptId).map((r) => r.id);
function logCharger(c, to, note, userId) {
  db.prepare('INSERT INTO charger_logs (charger_id,from_status,to_status,note,user_id,created_at) VALUES (?,?,?,?,?,?)').run(c.id, c.status, to, note, userId, localIso());
}

route('GET', '/api/monitor', ({ user }) => {
  requireMonitor(user);
  const stations = db.prepare('SELECT * FROM stations ORDER BY sort, id').all();
  const chargers = db.prepare(`${CHARGER_SELECT} ORDER BY c.station_id, c.id`).all();
  const recent = db.prepare(`SELECT l.*, u.name user_name, c.code charger_code, c.station_id, s.name station_name FROM charger_logs l
    JOIN chargers c ON c.id=l.charger_id JOIN stations s ON s.id=c.station_id LEFT JOIN users u ON u.id=l.user_id ORDER BY l.id DESC LIMIT 15`).all();
  return {
    stations: stations.map((s) => ({ ...s, chargers: chargers.filter((c) => c.station_id === s.id) })),
    recent,
    can: { manage: canManageStations(user) },
  };
});

route('POST', '/api/stations', async ({ req, user }) => {
  requireManageStations(user);
  const b = await readJson(req);
  const name = str(b.name, 160);
  if (!name) throw bad('Please enter the station name');
  const status = STATION_STATUS.includes(b.status) ? b.status : 'active';
  const count = Math.max(0, Math.min(50, int(b.chargers) || 0));
  const now = localIso();
  const sort = (db.prepare('SELECT MAX(sort) m FROM stations').get().m ?? 0) + 1;
  const id = tx(db, () => {
    const sid = Number(db.prepare('INSERT INTO stations (name,address,status,sort,created_at,updated_at) VALUES (?,?,?,?,?,?)').run(name, str(b.address, 300), status, sort, now, now).lastInsertRowid);
    for (let n = 1; n <= count; n++) db.prepare("INSERT INTO chargers (station_id,code,status,updated_by,updated_at) VALUES (?,?,'ok',?,?)").run(sid, `#${n}`, user.id, now);
    return sid;
  });
  return getStation(id);
});

route('PATCH', '/api/stations/:id', async ({ req, user, params }) => {
  requireManageStations(user);
  const s = getStation(Number(params.id));
  const b = await readJson(req);
  const up = {};
  if ('name' in b) { up.name = str(b.name, 160); if (!up.name) throw bad('Please enter the station name'); }
  if ('address' in b) up.address = str(b.address, 300);
  if ('status' in b) { if (!STATION_STATUS.includes(b.status)) throw bad('Invalid status'); up.status = b.status; }
  if (Object.keys(up).length) {
    up.updated_at = localIso();
    const ks = Object.keys(up);
    db.prepare(`UPDATE stations SET ${ks.map((k) => `${k}=?`).join(',')} WHERE id=?`).run(...ks.map((k) => up[k]), s.id);
  }
  return getStation(s.id);
});

route('DELETE', '/api/stations/:id', ({ user, params }) => {
  requireManageStations(user);
  db.prepare('DELETE FROM stations WHERE id=?').run(getStation(Number(params.id)).id);
  return { ok: true };
});

route('POST', '/api/stations/:id/chargers', async ({ req, user, params }) => {
  requireManageStations(user);
  const s = getStation(Number(params.id));
  const b = await readJson(req);
  const n = db.prepare('SELECT COUNT(*) c FROM chargers WHERE station_id=?').get(s.id).c;
  const code = str(b.code, 40) || `#${n + 1}`;
  const status = CHARGER_STATUS.includes(b.status) ? b.status : 'ok';
  const id = Number(db.prepare('INSERT INTO chargers (station_id,code,model,status,updated_by,updated_at) VALUES (?,?,?,?,?,?)')
    .run(s.id, code, str(b.model, 80), status, user.id, localIso()).lastInsertRowid);
  return getCharger(id);
});

route('GET', '/api/chargers/:id/logs', ({ user, params }) => {
  requireMonitor(user);
  const c = getCharger(Number(params.id));
  return db.prepare('SELECT l.*, u.name user_name FROM charger_logs l LEFT JOIN users u ON u.id=l.user_id WHERE l.charger_id=? ORDER BY l.id DESC LIMIT 50').all(c.id);
});

route('PATCH', '/api/chargers/:id', async ({ req, user, params }) => {
  requireMonitor(user);
  const c = getCharger(Number(params.id));
  const b = await readJson(req);
  const up = {};
  // Name/model are setup; status + note is the everyday update everyone with Monitor access makes
  if ('code' in b || 'model' in b) {
    requireManageStations(user);
    if ('code' in b) { up.code = str(b.code, 40); if (!up.code) throw bad('Please enter the charger name'); }
    if ('model' in b) up.model = str(b.model, 80);
  }
  const note = 'note' in b ? str(b.note, 500) : c.note;
  let to = null;
  if ('status' in b) { if (!CHARGER_STATUS.includes(b.status)) throw bad('Invalid status'); to = b.status; }
  if (to !== null || note !== c.note) {
    up.status = to ?? c.status;
    up.note = up.status === 'ok' && to !== null && to !== c.status && !('note' in b) ? '' : note;
  }
  if (!Object.keys(up).length) return c;
  up.updated_by = user.id; up.updated_at = localIso();
  const station = getStation(c.station_id);
  tx(db, () => {
    const ks = Object.keys(up);
    db.prepare(`UPDATE chargers SET ${ks.map((k) => `${k}=?`).join(',')} WHERE id=?`).run(...ks.map((k) => up[k]), c.id);
    if ('status' in up) logCharger(c, up.status, up.note, user.id);
  });
  const label = `${station.name} · ${up.code || c.code}`;
  if (to && to !== c.status && PROBLEM.includes(to))
    for (const uid of monitorPeople(user.id)) notify(uid, 'charger', '{name} reported a charger problem', `${label}${up.note ? `: ${up.note.slice(0, 80)}` : ''}`, '#/monitor', { name: user.name });
  if (to === 'ok' && c.status !== 'ok')
    for (const uid of monitorPeople(user.id)) notify(uid, 'charger-ok', 'Charger is working again', label, '#/monitor');
  return getCharger(c.id);
});

route('DELETE', '/api/chargers/:id', ({ user, params }) => {
  requireManageStations(user);
  db.prepare('DELETE FROM chargers WHERE id=?').run(getCharger(Number(params.id)).id);
  return { ok: true };
});

/** Turn a charger problem into a repair task for the IT department (anyone with Monitor access, any department) */
route('POST', '/api/chargers/:id/task', async ({ req, user, params }) => {
  requireMonitor(user);
  const c = getCharger(Number(params.id));
  if (c.task_id && c.task_status && c.task_status !== 'done') throw bad('This charger already has an open repair task');
  const it = deptByCode('it');
  if (!it) throw bad('Please choose a department');
  const b = await readJson(req);
  const station = getStation(c.station_id);
  const title = str(b.title, 200) || `Fix charger ${c.code} — ${station.name}`;
  const desc = [station.address, c.model, c.note].filter(Boolean).join('\n');
  const priority = PRIORITY.includes(b.priority) ? b.priority : 'high';
  const now = localIso();
  // IT staff take it themselves; everyone else leaves it for the IT supervisor to assign
  const assigneeId = user.dept_code === 'it' && user.role === 'staff' ? user.id : null;
  const sort = (db.prepare("SELECT MIN(sort) m FROM tasks WHERE dept_id=? AND status='todo'").get(it.id).m ?? 1) - 1;
  const id = tx(db, () => {
    const tid = Number(db.prepare(`INSERT INTO tasks (title,description,dept_id,assignee_id,assigner_id,created_by,start_date,due_date,priority,status,progress,sort,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,'todo',0,?,?,?)`).run(title, desc, it.id, assigneeId, user.id, user.id, ymd(), addDays(ymd(), 1), priority, sort, now, now).lastInsertRowid);
    // The reporter follows the task when they are not in IT (supervisors of IT and managers see it anyway)
    if (user.dept_id && user.dept_id !== it.id) db.prepare('INSERT OR IGNORE INTO task_members (task_id,user_id) VALUES (?,?)').run(tid, user.id);
    db.prepare('UPDATE chargers SET task_id=? WHERE id=?').run(tid, c.id);
    return tid;
  });
  for (const l of db.prepare("SELECT id FROM users WHERE role='supervisor' AND status='active' AND dept_id=? AND id!=?").all(it.id, user.id))
    notify(l.id, 'assign', '{name} created a repair task', title, `#/task/${id}`, { name: user.name });
  return getCharger(c.id);
});

// ======================================================================
// Planning boards (whiteboards) — shapes, sticky notes, text and drawings, edited together live.
// A board is for the whole company (dept_id NULL) or for one department. Everyone who can see it can edit it;
// the creator, managers and the department's supervisor can delete it.
// Changes are sent as small "ops" (put an item / delete an item) and pushed to everyone viewing that board.
// ======================================================================
const BOARD_KINDS = ['rect', 'ellipse', 'triangle', 'diamond', 'note', 'text', 'line', 'arrow', 'pen'];
const BOARD_MAX_ITEMS = 5000;
const ITEM_ID_RE = /^[A-Za-z0-9_-]{1,40}$/;
const COLOR_RE = /^(#[0-9a-fA-F]{6}|ink|none)$/;
const boardViewers = new Map(); // board id → Map(user id → last seen ms)
const VIEWER_TTL = 45_000;

const canSeeBoard = (user, b) => b.dept_id === null || canSeeDept(user, b.dept_id);
const canDeleteBoard = (user, b) => b.created_by === user.id || isAdmin(user) || (b.dept_id !== null && canManageDept(user, b.dept_id));
function getBoard(user, id) {
  const b = db.prepare('SELECT b.*, d.code dept_code FROM boards b LEFT JOIN departments d ON d.id=b.dept_id WHERE b.id=?').get(Number(id));
  if (!b) throw new HttpError(404, 'Board not found');
  if (!canSeeBoard(user, b)) deny('You do not have access to this board');
  return b;
}
const boardOut = (user, b) => ({ ...b, can_delete: canDeleteBoard(user, b) });

function viewersOf(boardId, touchUid = null) {
  let m = boardViewers.get(boardId);
  if (touchUid) { if (!m) boardViewers.set(boardId, (m = new Map())); m.set(touchUid, Date.now()); }
  if (!m) return [];
  const now = Date.now();
  for (const [uid, seen] of m) if (now - seen > VIEWER_TTL) m.delete(uid);
  if (!m.size) { boardViewers.delete(boardId); return []; }
  return [...m.keys()];
}
const viewerPeople = (ids) => ids.length
  ? db.prepare(`SELECT id,name,avatar FROM users WHERE id IN (${inList(ids)})`).all(...ids) : [];
function pushBoard(boardId, data, exceptUid = null) {
  for (const uid of viewersOf(boardId)) if (uid !== exceptUid) push(uid, 'board', { board: boardId, ...data });
}
function viewersChanged(boardId) {
  const people = viewerPeople(viewersOf(boardId));
  pushBoard(boardId, { viewers: people });
  return people;
}

const fnum = (v, lim = 1e6) => (typeof v === 'number' && Number.isFinite(v) ? Math.round(Math.max(-lim, Math.min(lim, v)) * 100) / 100 : 0);
/** Keep only known fields with sane values, so a board can never hold anything the page cannot draw */
function cleanItem(it) {
  if (!it || typeof it !== 'object' || !ITEM_ID_RE.test(String(it.id || ''))) throw bad('Invalid request data');
  if (!BOARD_KINDS.includes(it.kind)) throw bad('Invalid request data');
  const out = {
    id: String(it.id), kind: it.kind,
    x: fnum(it.x), y: fnum(it.y), w: Math.abs(fnum(it.w, 1e5)), h: Math.abs(fnum(it.h, 1e5)),
    stroke: COLOR_RE.test(it.stroke) ? it.stroke : 'ink',
    fill: COLOR_RE.test(it.fill) ? it.fill : 'none',
    sw: Math.max(1, Math.min(24, fnum(it.sw) || 3)),
    fs: Math.max(10, Math.min(160, fnum(it.fs) || 20)),
    text: typeof it.text === 'string' ? it.text.slice(0, 5000) : '',
    z: fnum(it.z, 1e9),
  };
  if (['line', 'arrow', 'pen'].includes(it.kind)) {
    const max = it.kind === 'pen' ? 6000 : 4;
    if (!Array.isArray(it.pts) || it.pts.length < 4 || it.pts.length > max || it.pts.length % 2) throw bad('Invalid request data');
    out.pts = it.pts.map((n) => fnum(n));
  }
  if (it.bold === true) out.bold = true;
  return out;
}

route('GET', '/api/boards', ({ user }) => {
  const boards = db.prepare(`SELECT b.*, d.code dept_code, cu.name creator_name, uu.name updated_by_name,
      (SELECT COUNT(*) FROM board_items i WHERE i.board_id=b.id) items
    FROM boards b LEFT JOIN departments d ON d.id=b.dept_id LEFT JOIN users cu ON cu.id=b.created_by LEFT JOIN users uu ON uu.id=b.updated_by
    ORDER BY b.updated_at DESC`).all().filter((b) => canSeeBoard(user, b));
  // A small preview (first 300 items) for the cards on the list page
  const prev = db.prepare('SELECT data FROM board_items WHERE board_id=? ORDER BY z LIMIT 300');
  return boards.map((b) => ({ ...boardOut(user, b), preview: prev.all(b.id).map((r) => JSON.parse(r.data)), viewers: viewerPeople(viewersOf(b.id)) }));
});

route('POST', '/api/boards', async ({ req, user }) => {
  const b = await readJson(req);
  const title = str(b.title, 120);
  if (!title) throw bad('Please enter a board name');
  let deptId = null;
  if (b.dept && b.dept !== 'all') {
    const d = deptByCode(String(b.dept));
    if (!d) throw new HttpError(404, 'Department not found');
    if (!canSeeDept(user, d.id)) deny('You do not have access to this department');
    deptId = d.id;
  }
  const now = localIso();
  const id = Number(db.prepare('INSERT INTO boards (title,dept_id,created_by,created_at,updated_at,updated_by) VALUES (?,?,?,?,?,?)')
    .run(title, deptId, user.id, now, now, user.id).lastInsertRowid);
  return boardOut(user, getBoard(user, id));
});

route('PATCH', '/api/boards/:id', async ({ req, user, params }) => {
  const b = getBoard(user, params.id);
  const title = str((await readJson(req)).title, 120);
  if (!title) throw bad('Please enter a board name');
  db.prepare('UPDATE boards SET title=?, updated_at=?, updated_by=? WHERE id=?').run(title, localIso(), user.id, b.id);
  pushBoard(b.id, { title }, user.id);
  return boardOut(user, getBoard(user, b.id));
});

route('DELETE', '/api/boards/:id', ({ user, params }) => {
  const b = getBoard(user, params.id);
  if (!canDeleteBoard(user, b)) deny('Only the person who made this board or a supervisor can delete it');
  db.prepare('DELETE FROM boards WHERE id=?').run(b.id);
  pushBoard(b.id, { deleted: true }, user.id);
  boardViewers.delete(b.id);
  return { ok: true };
});

route('GET', '/api/boards/:id', ({ user, params }) => {
  const b = getBoard(user, params.id);
  const items = db.prepare('SELECT data FROM board_items WHERE board_id=? ORDER BY z').all(b.id).map((r) => JSON.parse(r.data));
  const isNew = !viewersOf(b.id).includes(user.id);
  viewersOf(b.id, user.id);
  const viewers = isNew ? viewersChanged(b.id) : viewerPeople(viewersOf(b.id));
  return { board: boardOut(user, b), items, viewers };
});

/** Heartbeat while the board is open (every ~15 s); leave=true when the page closes */
route('POST', '/api/boards/:id/here', async ({ req, user, params }) => {
  const b = getBoard(user, params.id);
  const { leave } = await readJson(req);
  if (leave) { boardViewers.get(b.id)?.delete(user.id); viewersChanged(b.id); return { ok: true }; }
  const isNew = !viewersOf(b.id).includes(user.id);
  viewersOf(b.id, user.id);
  return { viewers: isNew ? viewersChanged(b.id) : viewerPeople(viewersOf(b.id)) };
});

route('POST', '/api/boards/:id/ops', async ({ req, user, params }) => {
  const b = getBoard(user, params.id);
  const body = await readJson(req, 4_000_000);
  if (!Array.isArray(body.ops) || !body.ops.length || body.ops.length > 2000) throw bad('Invalid request data');
  const ops = body.ops.map((o) => {
    if (o?.op === 'put') return { op: 'put', item: cleanItem(o.item) };
    if (o?.op === 'del' && ITEM_ID_RE.test(String(o.id || ''))) return { op: 'del', id: String(o.id) };
    throw bad('Invalid request data');
  });
  const now = localIso();
  tx(db, () => {
    const put = db.prepare(`INSERT INTO board_items (board_id,id,z,data,updated_by,updated_at) VALUES (?,?,?,?,?,?)
      ON CONFLICT(board_id,id) DO UPDATE SET z=excluded.z, data=excluded.data, updated_by=excluded.updated_by, updated_at=excluded.updated_at`);
    const del = db.prepare('DELETE FROM board_items WHERE board_id=? AND id=?');
    for (const o of ops) if (o.op === 'put') put.run(b.id, o.item.id, o.item.z, JSON.stringify(o.item), user.id, now); else del.run(b.id, o.id);
    if (db.prepare('SELECT COUNT(*) c FROM board_items WHERE board_id=?').get(b.id).c > BOARD_MAX_ITEMS) throw bad('This board is full ({n} items). Please start a new board', { n: BOARD_MAX_ITEMS });
    db.prepare('UPDATE boards SET updated_at=?, updated_by=? WHERE id=?').run(now, user.id, b.id);
  });
  viewersOf(b.id, user.id);
  // Sent to the author too: their other tabs need it; the tab that made the change skips it by cid
  pushBoard(b.id, { ops, by: user.id, cid: String(body.cid || '').slice(0, 40) });
  return { ok: true };
});

// ======================================================================
// Minigame (party card game) — hidden behind a passcode; set MINIGAME_CODE to change it
// ======================================================================
const MINIGAME_CODE = String(process.env.MINIGAME_CODE || '00000000');
const sessionToken = (req) => parseCookies(req.headers.cookie)[COOKIE] || '';
/** Sessions that entered the passcode (memory only — after a restart the passcode is asked again) */
const gameUnlocked = new Set();
route('POST', '/api/minigame/unlock', async ({ req }) => {
  const th = throttle(req, 'minigame', 20);
  const { code } = await readJson(req);
  const a = Buffer.from(String(code ?? '')), b = Buffer.from(MINIGAME_CODE);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) { th.fail(); throw bad('Incorrect passcode'); }
  th.ok();
  gameUnlocked.add(sessionToken(req));
  return { ok: true };
});
const requireGame = (req) => { if (!gameUnlocked.has(sessionToken(req))) throw new HttpError(423, 'Enter the Minigame passcode first'); };

// ======================================================================
// Live updates (Server-Sent Events): one stream per open app tab. Used for game invites and Kaeng rooms.
// ======================================================================
const live = new Map(); // user id → Set of open responses
const isOnline = (uid) => !!live.get(uid)?.size;
function push(uid, event, data) {
  for (const res of live.get(uid) || []) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}
function openLive(req, res, user) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  res.write('retry: 3000\n\n');
  if (!live.has(user.id)) live.set(user.id, new Set());
  live.get(user.id).add(res);
  const ping = setInterval(() => res.write(': ping\n\n'), 25_000);
  // Someone came back: let their room show them online again
  const room = cards.roomOfUser(user.id);
  if (room) pushRoom(room);
  req.on('close', () => {
    clearInterval(ping);
    const set = live.get(user.id);
    set?.delete(res);
    if (set && !set.size) {
      live.delete(user.id);
      const r = cards.roomOfUser(user.id);
      if (r) pushRoom(r);
      // Gone for good (closed the app): free their seat so the room is not stuck
      setTimeout(() => { if (!isOnline(user.id)) cards.leaveRoom(user.id); }, 90_000);
    }
  });
}
/** Players' names/photos come from their profile, so a new profile photo shows at the table straight away */
function freshPeople(room) {
  for (const p of room.players) {
    if (p.bot) continue;
    const u = db.prepare('SELECT name,avatar FROM users WHERE id=?').get(p.id);
    if (u) { p.name = u.name; p.avatar = u.avatar || null; }
  }
}
function pushRoom(room, extra = []) {
  freshPeople(room);
  for (const p of room.players) if (!p.bot) push(p.id, 'cards', cards.view(room, p.id, isOnline));
  for (const uid of extra) { const r = cards.roomOfUser(uid); push(uid, 'cards', r ? cards.view(r, uid, isOnline) : null); }
}
cards.onChange(pushRoom);

// ======================================================================
// Multiplayer card games (Kaeng, Tiến Lên) — rooms live only in memory (src/cards/); nothing is saved to the database
// ======================================================================
const cardState = (user) => {
  const room = cards.roomOfUser(user.id);
  if (room) freshPeople(room);
  return { room: room ? cards.view(room, user.id, isOnline) : null, invites: cards.invitesFor(user.id) };
};
const myRoom = (user) => { const r = cards.roomOfUser(user.id); if (!r) throw bad('You are not in a room'); return r; };
route('GET', '/api/cards', ({ req, user }) => { requireGame(req); return cardState(user); });
route('GET', '/api/cards/online', ({ req }) => { requireGame(req); return [...live.keys()]; });
route('POST', '/api/cards/create', async ({ req, user }) => {
  requireGame(req);
  const { type, bots } = await readJson(req);
  const room = cards.createRoom(user, String(type || ''));
  const max = cards.GAMES[room.type].max;
  for (let i = 0; i < Math.min(Number(bots) || 0, max - 1); i++) cards.addBot(room, user.id);
  return cardState(user);
});
route('POST', '/api/cards/bot', async ({ req, user }) => {
  requireGame(req);
  const room = myRoom(user);
  const { action, id } = await readJson(req);
  if (action === 'add') cards.addBot(room, user.id);
  else if (action === 'remove') cards.removeBot(room, user.id, Number(id));
  else throw bad('Invalid request data');
  return cardState(user);
});
route('POST', '/api/cards/join', async ({ req, user }) => {
  requireGame(req);
  const { code } = await readJson(req);
  cards.joinRoom(str(code, 10), user);
  return cardState(user);
});
route('POST', '/api/cards/leave', ({ req, user }) => { requireGame(req); cards.leaveRoom(user.id); return cardState(user); });
route('POST', '/api/cards/invite', async ({ req, user }) => {
  requireGame(req);
  const room = myRoom(user);
  const { ids } = await readJson(req);
  if (!Array.isArray(ids)) throw bad('Invalid request data');
  const valid = ids.map(Number).filter((id) => Number.isInteger(id) && id !== user.id && activeUser(id)).slice(0, 20);
  for (const id of cards.invite(room, user.id, valid)) push(id, 'invite', { room: room.id, from: user.name, game: room.type });
  return cardState(user);
});
route('POST', '/api/cards/start', ({ req, user }) => { requireGame(req); cards.startRound(myRoom(user), user.id); return cardState(user); });
route('POST', '/api/cards/action', async ({ req, user }) => {
  requireGame(req);
  const { action, cards: list } = await readJson(req);
  cards.act(myRoom(user), user.id, String(action || ''), list);
  return cardState(user);
});

// ======================================================================
// Panda Jump (3D platformer) — rooms live only in memory (src/jump/); positions travel over a WebSocket (/api/jump/ws)
// ======================================================================
const jumpPerson = (id) => db.prepare('SELECT name,avatar FROM users WHERE id=?').get(id);
const jumpState = (user) => {
  const room = jump.roomOfUser(user.id);
  if (room) jump.refreshPeople(room, jumpPerson);
  return { room: room ? jump.view(room, user.id) : null, invites: jump.invitesFor(user.id) };
};
const chOf = (v) => (Number.isInteger(Number(v)) ? Number(v) : 0);
route('GET', '/api/jump', ({ req, user }) => { requireGame(req); return jumpState(user); });
route('POST', '/api/jump/create', async ({ req, user }) => {
  requireGame(req);
  const { ch } = await readJson(req);
  jump.createRoom(user, chOf(ch));
  return jumpState(user);
});
route('POST', '/api/jump/join', async ({ req, user }) => {
  requireGame(req);
  const { code, ch } = await readJson(req);
  jump.joinRoom(str(code, 10), user, chOf(ch));
  return jumpState(user);
});
route('POST', '/api/jump/leave', ({ req, user }) => { requireGame(req); jump.leaveRoom(user.id); return jumpState(user); });
route('POST', '/api/jump/invite', async ({ req, user }) => {
  requireGame(req);
  const room = jump.roomOfUser(user.id);
  if (!room) throw bad('You are not in a room');
  const { ids } = await readJson(req);
  if (!Array.isArray(ids)) throw bad('Invalid request data');
  const valid = ids.map(Number).filter((id) => Number.isInteger(id) && id !== user.id && activeUser(id)).slice(0, 20);
  for (const id of jump.invite(room, user.id, valid)) push(id, 'invite', { room: room.id, from: user.name, game: 'jump' });
  return jumpState(user);
});

// ======================================================================
// REPORT (weekly business report). The GKE job "panda-weekly-report" POSTs it every Saturday 05:00
// with Authorization: Bearer $REPORT_INGEST_TOKEN. Every logged-in user can read it.
// ======================================================================
const REPORT_TOKEN = String(process.env.REPORT_INGEST_TOKEN || '');
function checkIngestToken(req) {
  const got = Buffer.from(String(req.headers.authorization || '').replace(/^Bearer\s+/i, ''));
  const want = Buffer.from(REPORT_TOKEN);
  if (REPORT_TOKEN.length < 32 || got.length !== want.length || !crypto.timingSafeEqual(got, want)) throw new HttpError(401, 'Please log in');
}
route('POST', '/api/biz-report/ingest', async ({ req }) => {
  const th = throttle(req, 'biz-ingest', 30);
  try { checkIngestToken(req); } catch (e) { th.fail(); throw e; }
  th.ok();
  const body = await readJson(req, 5_000_000);
  const week = str(body.week_start, 10);
  const tabs = body.tabs;
  if (!isYmd(week) || !tabs || typeof tabs !== 'object' || !Array.isArray(tabs.weekly_station) || !Array.isArray(tabs.chargers)) throw bad('Invalid request data');
  const payload = JSON.stringify({ week_start: week, week_end_exclusive: str(body.week_end_exclusive, 10), generated_at: str(body.generated_at, 40), ocpp_status: str(body.ocpp_status, 200), data_through: isYmd(body.data_through) ? body.data_through : '', tabs });
  db.prepare(`INSERT INTO biz_reports (week_start,payload,received_at) VALUES (?,?,?)
    ON CONFLICT(week_start) DO UPDATE SET payload=excluded.payload, received_at=excluded.received_at`).run(week, payload, localIso());
  return { ok: true, week_start: week, bytes: payload.length };
}, { public: true });
route('GET', '/api/biz-report', ({ query }) => {
  const weeks = db.prepare('SELECT week_start, received_at FROM biz_reports ORDER BY week_start DESC LIMIT 104').all();
  const want = query.get('week');
  const row = want && isYmd(want) ? db.prepare('SELECT * FROM biz_reports WHERE week_start=?').get(want)
    : db.prepare('SELECT * FROM biz_reports ORDER BY week_start DESC LIMIT 1').get();
  return { weeks, report: row ? { ...JSON.parse(row.payload), received_at: row.received_at } : null };
});

// ======================================================================
// FINANCE (daily finance report). The GKE job "panda-finance-report" POSTs yesterday's rows every day 05:10
// (same Bearer token as REPORT). Rows hold customer names/phones/emails → finance department + managers only.
// ======================================================================
const FIN_TABS = ['sessions', 'payments', 'topups'];
const requireFinance = (user) => { if (!canSeeFinance(user)) deny('Only the finance department and managers can see this report'); };
route('POST', '/api/finance-report/ingest', async ({ req }) => {
  const th = throttle(req, 'fin-ingest', 200);   // backfill sends one day per request
  try { checkIngestToken(req); } catch (e) { th.fail(); throw e; }
  th.ok();
  const body = await readJson(req, 20_000_000);
  const day = str(body.day, 10);
  if (!isYmd(day) || FIN_TABS.some((k) => !Array.isArray(body[k]))) throw bad('Invalid request data');
  const payload = JSON.stringify({ day, generated_at: str(body.generated_at, 40), sessions: body.sessions, payments: body.payments, topups: body.topups });
  db.prepare(`INSERT INTO finance_reports (day,payload,n_sessions,n_payments,n_topups,received_at) VALUES (?,?,?,?,?,?)
    ON CONFLICT(day) DO UPDATE SET payload=excluded.payload, n_sessions=excluded.n_sessions, n_payments=excluded.n_payments,
      n_topups=excluded.n_topups, received_at=excluded.received_at`)
    .run(day, payload, body.sessions.length, body.payments.length, body.topups.length, localIso());
  return { ok: true, day, sessions: body.sessions.length, payments: body.payments.length, topups: body.topups.length };
}, { public: true });
route('GET', '/api/finance-report', ({ user, query }) => {
  requireFinance(user);
  const days = db.prepare('SELECT day,n_sessions,n_payments,n_topups,received_at FROM finance_reports ORDER BY day DESC LIMIT 400').all();
  const want = query.get('day');
  const row = want && isYmd(want) ? db.prepare('SELECT * FROM finance_reports WHERE day=?').get(want)
    : db.prepare('SELECT * FROM finance_reports ORDER BY day DESC LIMIT 1').get();
  return { days, report: row ? { ...JSON.parse(row.payload), received_at: row.received_at } : null };
});
// Several days at once (export a month for the accounting system): max 62 days
route('GET', '/api/finance-report/range', ({ user, query }) => {
  requireFinance(user);
  const from = query.get('from'), to = query.get('to');
  if (!isYmd(from) || !isYmd(to) || from > to) throw bad('Invalid date range');
  const rows = db.prepare('SELECT payload FROM finance_reports WHERE day BETWEEN ? AND ? ORDER BY day LIMIT 62').all(from, to);
  const out = { from, to, days: [], sessions: [], payments: [], topups: [] };
  for (const r of rows) { const p = JSON.parse(r.payload); out.days.push(p.day); for (const k of FIN_TABS) out[k].push(...p[k]); }
  return out;
});

/** Same-origin check for the WebSocket handshake (browsers always send Origin there) */
function sameOrigin(req) {
  let o = ''; try { o = new URL(req.headers.origin).host; } catch { return false; }
  const hosts = [req.headers.host, ...String(req.headers['x-forwarded-host'] || '').split(',')].map((h) => String(h || '').trim()).filter(Boolean);
  return hosts.includes(o);
}
function onUpgrade(req, socket, head) {
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname !== '/api/jump/ws') return rejectUpgrade(socket, 404, 'Not Found');
  if (!sameOrigin(req)) return rejectUpgrade(socket, 403, 'Forbidden');
  const user = getUser(req);
  if (!user) return rejectUpgrade(socket, 401, 'Unauthorized');
  if (!gameUnlocked.has(sessionToken(req))) return rejectUpgrade(socket, 423, 'Locked');
  const ws = acceptWebSocket(req, socket, head);
  if (ws) jump.attach(user, ws);
}

// ======================================================================
// HTTP server + static files
// ======================================================================
const STATIC_TYPES = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.mjs': 'text/javascript; charset=utf-8', '.glb': 'model/gltf-binary' };
function serveStatic(req, res, pathname) {
  let file = path.normalize(path.join(PUBLIC_DIR, decodeURIComponent(pathname)));
  if (!file.startsWith(PUBLIC_DIR)) { res.writeHead(403); return res.end(); }
  if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) file = path.join(PUBLIC_DIR, 'index.html');
  // Revalidate with Last-Modified so big files (3D models, three.js) are not downloaded again on every visit
  const mtime = fs.statSync(file).mtime;
  mtime.setMilliseconds(0);
  const since = Date.parse(req.headers['if-modified-since'] || '');
  const headers = { 'Cache-Control': 'no-cache', 'Last-Modified': mtime.toUTCString(), 'X-Content-Type-Options': 'nosniff' };
  if (since && mtime.getTime() <= since) { res.writeHead(304, headers); return res.end(); }
  res.writeHead(200, { 'Content-Type': STATIC_TYPES[path.extname(file)] || 'application/octet-stream', ...headers });
  fs.createReadStream(file).pipe(res);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const lang = langOf(req);
  try {
    const fm = /^\/files\/(\d+)$/.exec(url.pathname);
    if (fm && req.method === 'GET') {
      const user = getUser(req);
      if (!user) throw new HttpError(401, 'Please log in');
      return serveUpload(req, res, user, Number(fm[1]), url.searchParams.get('download') === '1');
    }
    if (url.pathname === '/api/live' && req.method === 'GET') {
      const user = getUser(req);
      if (!user) throw new HttpError(401, 'Please log in');
      return openLive(req, res, user);
    }
    const am = /^\/avatars\/([\w.-]+)$/.exec(url.pathname);
    if (am && req.method === 'GET') {
      if (!getUser(req)) throw new HttpError(401, 'Please log in');
      return serveAvatar(req, res, am[1]);
    }
    if (url.pathname === '/health') { res.writeHead(200, { 'Content-Type': 'text/plain' }); return res.end('ok'); }
    if (!url.pathname.startsWith('/api/')) return serveStatic(req, res, url.pathname);
    // CSRF: state-changing requests must come from the same origin
    if (req.method !== 'GET' && req.headers.origin) {
      let o = ''; try { o = new URL(req.headers.origin).host; } catch { /* */ }
      const hosts = [req.headers.host, ...String(req.headers['x-forwarded-host'] || '').split(',')].map((h) => String(h || '').trim()).filter(Boolean);
      if (!hosts.includes(o)) throw new HttpError(403, 'Invalid origin');
    }
    for (const r of routes) {
      if (r.method !== req.method) continue;
      const m = r.re.exec(url.pathname);
      if (!m) continue;
      const params = Object.fromEntries(r.keys.map((k, i) => [k, decodeURIComponent(m[i + 1])]));
      const user = getUser(req);
      if (!r.opts.public && !user) throw new HttpError(401, 'Please log in');
      const out = await r.handler({ req, res, user, params, query: url.searchParams });
      return send(res, 200, out ?? { ok: true });
    }
    throw new HttpError(404, 'Not found');
  } catch (e) {
    if (!(e instanceof HttpError)) console.error(e);
    if (res.headersSent) return res.destroy();
    send(res, e.status || 500, { error: e instanceof HttpError ? translate(lang, e.message, e.vars) : translate(lang, 'Something went wrong. Please try again') });
    if (req.readable) req.resume();
  }
});
server.on('upgrade', onUpgrade);
server.listen(PORT, () => console.log(`\n  ⚡ PANDA EV WORKSPACE  →  http://localhost:${PORT}   (data: ${DATA_DIR})\n`));
// Railway sends SIGTERM on redeploy — close the database cleanly
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => { server.close(); try { db.close(); } catch { /* */ } process.exit(0); });
