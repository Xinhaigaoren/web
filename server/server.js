const express = require('express');
const cors = require('cors');
const { Pool } = require('pg');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
let nodemailer = null;
try { nodemailer = require('nodemailer'); } catch (_) { nodemailer = null; }
let pinyin = null;
try { pinyin = require('pinyin-pro'); } catch (_) { pinyin = null; }

const app = express();
const PORT = process.env.PORT || 3000;

// 主管理员账号/密码：前后端直接设置（如需更换请修改此处）
const ADMIN_USER = 'xinhaigaoren2024';
const ADMIN_PASSWORD = 'xinhaigaorenguanliyuan2024';
const TOKEN_SECRET = process.env.TOKEN_SECRET || 'dev-secret-change-me';
const DATABASE_URL = process.env.DATABASE_URL || '';
const PUBLIC_SITE_URL = (process.env.PUBLIC_SITE_URL || 'https://zwx-hub.github.io/hailin-high-school-alumni').replace(/\/$/, '');

const pool = DATABASE_URL
  ? (() => {
      const dbUrl = new URL(DATABASE_URL);
      return new Pool({
        host: dbUrl.hostname,
        port: Number(dbUrl.port || 5432),
        database: dbUrl.pathname.replace(/^\//, '') || 'postgres',
        user: decodeURIComponent(dbUrl.username),
        password: decodeURIComponent(dbUrl.password),
        ssl: { rejectUnauthorized: false },
        max: 10,
        idleTimeoutMillis: 30000,
        connectionTimeoutMillis: 10000,
      });
    })()
  : null;

// 强制放开跨域，避免 GitHub Pages -> Render 被浏览器拦截。
app.use((req, res, next) => {
  res.header('Access-Control-Allow-Origin', '*');
  res.header('Access-Control-Allow-Methods', 'GET,POST,PUT,PATCH,DELETE,OPTIONS');
  res.header('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});
app.use(cors({ origin: true, methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'], allowedHeaders: ['Content-Type', 'Authorization'] }));
app.use(express.json({ limit: '10mb' }));

function ok(res, data = {}) {
  return res.json({ ok: true, ...data });
}

function fail(res, status, message, extra = {}) {
  return res.status(status).json({ ok: false, message, ...extra });
}

async function dbQuery(text, params = []) {
  if (!pool) throw new Error('DATABASE_URL 未配置');
  return pool.query(text, params);
}

function normalizeEmail(email = '') {
  return String(email || '').trim().toLowerCase();
}

function makeInviteCode() {
  return crypto.randomBytes(24).toString('hex');
}

function makeInviteLink(code) {
  return `${PUBLIC_SITE_URL}/admin/?invite=${encodeURIComponent(code)}`;
}

function makeRandomPassword(len = 10) {
  const chars = 'ABCDEFGHJKMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789';
  let out = '';
  for (let i = 0; i < len; i++) out += chars[Math.floor(Math.random() * chars.length)];
  return out;
}

function requireStrongPassword(password) {
  const value = String(password || '');
  if (value.length < 8) throw new Error('密码至少 8 位');
  return value;
}

function normalizePermissions(value) {
  if (!value) return {};
  if (typeof value === 'object') return value;
  try { return JSON.parse(value); } catch { return {}; }
}

async function bootstrapSchema() {
  if (!pool) return;
  const schemaFile = path.join(__dirname, 'schema.sql');
  if (!fs.existsSync(schemaFile)) return;
  await dbQuery(fs.readFileSync(schemaFile, 'utf8'));
}

async function ensureRootAdmin() {
  if (!pool) return;
  await dbQuery(
    `insert into public.app_users (phone, display_name, role, status, is_phone_verified)
     values ($1, $2, 'super_admin', 'active', true)
     on conflict (phone) do update set role='super_admin', status='active', updated_at=now()
     returning id`,
    ['ROOT_ADMIN', '主管理员']
  );
  const user = await dbQuery(`select id from public.app_users where phone=$1 limit 1`, ['ROOT_ADMIN']);
  if (user.rows[0]) {
    await dbQuery(
      `insert into public.admin_accounts (user_id, admin_level, status, approved_at, note)
       values ($1, 'super_admin', 'approved', now(), '系统主管理员')
       on conflict (user_id) do update set admin_level='super_admin', status='approved', updated_at=now()`,
      [user.rows[0].id]
    );
  }
}

// ==================== 管理员后台安全（密码强度 / 登录锁定 / 配置） ====================
const ADMIN_WEAK_PASSWORDS = new Set([
  'password','12345678','qwertyui','admin123','11111111','abcdefgh','letmein','123456789',
  'welcome1','123123123','admin1234','root1234','1234567890','qwerty123','1qaz2wsx',
  'adminadmin','123456789a','password123','87654321','00000000','hailin2026','xinhaigaoren'
]);

async function getAdminSecurityConfig() {
  const r = await dbQuery(`select value from public.system_settings where key='admin_security_config' limit 1`).catch(() => ({ rows: [] }));
  let cfg = {};
  if (r.rows[0]) { try { cfg = JSON.parse(r.rows[0].value); } catch (_) { cfg = {}; } }
  return {
    min_length: Math.min(20, Math.max(8, Number(cfg.min_length) || 12)),
    history_count: Math.min(10, Math.max(3, Number(cfg.history_count) || 5)),
    login_fail_threshold: Math.min(10, Math.max(3, Number(cfg.login_fail_threshold) || 5)),
    lock_minutes: Math.min(120, Math.max(5, Number(cfg.lock_minutes) || 30)),
    session_minutes: Math.min(120, Math.max(10, Number(cfg.session_minutes) || 30)),
    pwd_expire_days: Number(cfg.pwd_expire_days) || 90,
    mfa_force_super: cfg.mfa_force_super === true
  };
}

function hasTripleRepeat(value) {
  for (let i = 0; i + 2 < value.length; i++) {
    if (value[i] === value[i + 1] && value[i + 1] === value[i + 2]) return true;
  }
  return false;
}

function requireAdminPassword(password, accountName) {
  const value = String(password || '');
  const cfgRef = { min_length: 12 }; // 强度校验使用默认值，保存前再按配置二次校验
  const errors = [];
  if (value.length < cfgRef.min_length) errors.push(`密码长度至少需要 ${cfgRef.min_length} 个字符`);
  if (!/[A-Z]/.test(value)) errors.push('密码需要至少包含一个大写字母');
  if (!/[a-z]/.test(value)) errors.push('密码需要至少包含一个小写字母');
  if (!/\d/.test(value)) errors.push('密码需要至少包含一个数字');
  if (!/[!@#$%^&*()_+\-=]/.test(value)) errors.push('密码需要至少包含一个特殊字符');
  if (/(abc|bcd|cde|def|efg|fgh|ghi|hij|ijk|jkl|klm|lmn|mno|nop|opq|pqr|qrs|rst|stu|tuv|uvw|vwx|wxy|xyz|012|123|234|345|456|567|678|789|890)/i.test(value)) errors.push('密码不能包含连续字符（如 abc、123）');
  if (hasTripleRepeat(value)) errors.push('密码不能包含重复字符超过 2 次（如 aaa、111）');
  if (accountName && value.toLowerCase().includes(String(accountName).toLowerCase())) errors.push('密码不能包含账号名');
  if (ADMIN_WEAK_PASSWORDS.has(value.toLowerCase())) errors.push('密码过于简单，请使用更复杂的密码');
  if (errors.length) throw new Error(errors.join('；'));
  return value;
}

function makeAdminTempPassword() {
  const upper = 'ABCDEFGHJKMNPQRSTUVWXYZ';
  const lower = 'abcdefghjkmnpqrstuvwxyz';
  const digits = '23456789';
  const special = '!@#$%^&*';
  const all = upper + lower + digits + special;
  let pwd = upper[Math.floor(Math.random() * upper.length)] + lower[Math.floor(Math.random() * lower.length)] +
            digits[Math.floor(Math.random() * digits.length)] + special[Math.floor(Math.random() * special.length)];
  for (let i = 0; i < 8; i++) pwd += all[Math.floor(Math.random() * all.length)];
  return pwd.split('').sort(() => Math.random() - 0.5).join('');
}

async function adminLoginLog(adminId, username, result, failReason, req) {
  await dbQuery(
    `insert into public.admin_login_logs (admin_id, username, result, fail_reason, ip_address, user_agent)
     values ($1,$2,$3,$4,$5,$6)`,
    [adminId || null, username || '', result, failReason || null, req.ip || null, String(req.headers['user-agent'] || '').slice(0, 255)]
  ).catch(() => {});
}

function signToken(user) {
  return jwt.sign(
    {
      user_id: user.user_id,
      admin_id: user.admin_id,
      display_name: user.display_name,
      role: user.role,
      admin_level: user.admin_level || null,
    },
    TOKEN_SECRET,
    { expiresIn: '7d' }
  );
}

// 指定主管理员：邮箱/手机号账号升级为主管理员，未设置密码时赋予初始密码
async function ensureZhangSuperAdmin() {
  if (!pool) return;
  // 全新开发：旧主管理员账号（zwxzwx861@qq.com / 18545372006）不再是管理员，仅清理 ROOT_ADMIN 残余
  await dbQuery(
    `delete from public.admin_accounts
     where user_id in (select id from public.app_users where phone='ROOT_ADMIN')`
  ).catch(() => {});
  return;
  const email = 'zwxzwx861@qq.com';
  const phone = '18545372006';
  // 未设置密码时使用环境变量 ADMIN_PASSWORD（默认 Hailin@2026#Admin）作为初始密码
  const initHash = await bcrypt.hash(ADMIN_PASSWORD || 'Hailin@2026#Admin', 10);
  let ids = await dbQuery(
    `select id from public.app_users where lower(email)=lower($1) or phone=$2`,
    [email, phone]
  ).catch(() => ({ rows: [] }));
  if (!ids.rows || !ids.rows.length) {
    const ins = await dbQuery(
      `insert into public.app_users (email, phone, display_name, role, status, is_email_verified, password_hash)
       values ($1,$2,'主管理员','super_admin','active',true,$3)
       on conflict (email) do update set role='super_admin', status='active', phone=coalesce(excluded.phone, public.app_users.phone), password_hash=coalesce(public.app_users.password_hash, excluded.password_hash), updated_at=now()
       returning id`,
      [email, phone, initHash]
    ).catch(() => ({ rows: [] }));
    ids = ins.rows && ins.rows.length ? { rows: [{ id: ins.rows[0].id }] } : { rows: [] };
  }
  for (const row of ids.rows || []) {
    await dbQuery(
      `update public.app_users
       set role='super_admin', status='active', display_name='主管理员',
           password_hash=coalesce(password_hash, $2), updated_at=now()
       where id=$1`,
      [row.id, initHash]
    ).catch(() => {});
    await dbQuery(
      `insert into public.admin_accounts (user_id, admin_level, status, approved_at, note, must_change_password)
       values ($1,'super_admin','approved',now(),'主管理员', true)
       on conflict (user_id) do update set admin_level='super_admin', status='approved',
         must_change_password=coalesce(admin_accounts.must_change_password, true), updated_at=now()`,
      [row.id]
    ).catch(() => {});
  }
}

// 主管理员密码同步：每次启动/部署时，将主管理员（zwxzwx861@qq.com / 18545372006）密码重置为环境变量 ADMIN_PASSWORD。
// 说明：主管理员账号/密码前后端直接设置（如需更换请修改 ensureMainAdminPwd 内常量）
async function ensureMainAdminPwd() {
  if (!pool) return;
  try {
    // 全新开发：管理员账号 xinhaigaoren2024 / xinhaigaorenguanliyuan2024（无"主管理员"称呼，统一为"管理员"）
    const email = 'xinhaigaoren2024';
    const forceHash = await bcrypt.hash('xinhaigaorenguanliyuan2024', 10);
    await dbQuery(
      `insert into public.app_users (email, display_name, role, status, is_email_verified, password_hash)
       values ($1,'管理员','super_admin','active',true,$2)
       on conflict (email) do update set role='super_admin', status='active', display_name='管理员',
         password_hash=coalesce(excluded.password_hash, public.app_users.password_hash), updated_at=now()
       returning id`,
      [email, forceHash]
    ).then(async (ins) => {
      const uid = ins.rows && ins.rows[0] && ins.rows[0].id;
      if (!uid) return;
      await dbQuery(
        `insert into public.admin_accounts (user_id, title, status, admin_level)
         values ($1,'管理员','approved','super')
         on conflict (user_id) do update set status='approved', updated_at=now()`,
        [uid]
      ).catch(() => {});
    }).catch(() => {});
    // 校友张文轩：账号 18545372006，密码 zwxxhgr2024（手动设置）；不再是管理员（全新开发，删除旧主管理员残余）
    const alumniHash = await bcrypt.hash('zwxxhgr2024', 10);
    await dbQuery(
      `update public.app_users set role='alumni', status='active', password_hash=$1, updated_at=now()
       where phone='18545372006'`,
      [alumniHash]
    ).catch(() => {});
    // 张文轩个人资料：真实姓名/地区/手机/邮箱/入学/离校/毕业班级/班主任（用户提供）；卡号保留，不随部署重置（一人一卡号）
    await dbQuery(
      `update public.app_users set display_name='张文轩', email='zwxzwx861@qq.com', updated_at=now()
       where phone='18545372006'`
    ).catch(() => {});
    const zwRows = await dbQuery(`select id from public.app_users where phone='18545372006' limit 1`).catch(() => ({ rows: [] }));
    const zwId = zwRows.rows && zwRows.rows[0] && zwRows.rows[0].id;
    if (zwId) {
      await dbQuery(
        `insert into public.alumni_profiles (user_id, name, phone, city, current_city, enrollment_year, graduation_year, class_name, homeroom_teacher, status)
         values ($1,'张文轩','18545372006','哈尔滨','哈尔滨','2021','2024','高三14班','连海龙','active')
         on conflict (user_id) do update set
           name=excluded.name, phone=excluded.phone, city=excluded.city, current_city=excluded.current_city,
           enrollment_year=excluded.enrollment_year, graduation_year=excluded.graduation_year,
           class_name=excluded.class_name, homeroom_teacher=excluded.homeroom_teacher, status='active', updated_at=now()`,
        [zwId]
      ).catch(() => {});
    }
    // 清理旧残余冗余管理员（email 拼接错乱的历史记录），彻底停用并移除管理员权限
    await dbQuery(
      `delete from public.admin_accounts where user_id in (select id from public.app_users where email='18545372006aoren2024')`
    ).catch(() => {});
    await dbQuery(
      `update public.app_users set status='disabled', role='pending_alumni', updated_at=now()
       where email='18545372006aoren2024'`
    ).catch(() => {});
    await dbQuery(
      `update public.admin_accounts set status='disabled', updated_at=now()
       where user_id in (select id from public.app_users where phone='18545372006')`
    ).catch(() => {});
  } catch (_) { /* 同步失败不影响启动 */ }
}

function signToken(user) {
  return jwt.sign(
    {
      user_id: user.user_id,
      admin_id: user.admin_id,
      display_name: user.display_name,
      role: user.role,
      admin_level: user.admin_level || null,
    },
    TOKEN_SECRET,
    { expiresIn: '7d' }
  );
}

function getBearer(req) {
  const h = req.headers.authorization || '';
  if (!h.startsWith('Bearer ')) return null;
  return h.slice(7).trim();
}

function requireAuth(req, res, next) {
  const token = getBearer(req);
  if (!token) return fail(res, 401, '未登录');
  try {
    req.user = jwt.verify(token, TOKEN_SECRET);
  } catch (e) {
    return fail(res, 401, '登录已过期，请重新登录');
  }
  // 实时校验账号状态（带 5 秒缓存，既保证被停用后立即失效，又不拖慢请求）
  return refreshUserAuth(req, res, next);
}

const userAuthCache = new Map();
const USER_AUTH_TTL = 5000;
async function refreshUserAuth(req, res, next) {
  const userId = req.user && req.user.user_id;
  if (!userId) return next();
  const cached = userAuthCache.get(userId);
  if (cached && Date.now() - cached.ts < USER_AUTH_TTL) {
    req.user.role = cached.role || req.user.role;
    req.user.status = cached.status;
    if (cached.status === 'disabled') return fail(res, 403, '该账号已被停用，请联系管理员');
    return next();
  }
  try {
    const r = await dbQuery(`select role, status from public.app_users where id=$1 limit 1`, [userId]);
    const row = r.rows[0];
    if (!row) return fail(res, 401, '账号不存在或已注销，请重新登录');
    userAuthCache.set(userId, { role: row.role, status: row.status, ts: Date.now() });
    if (userAuthCache.size > 5000) userAuthCache.clear();
    req.user.role = row.role || req.user.role;
    req.user.status = row.status;
    if (row.status === 'disabled') return fail(res, 403, '该账号已被停用，请联系管理员');
    return next();
  } catch (e) {
    return next();
  }
}

function clearUserAuthCache(userIds) {
  (userIds || []).forEach((id) => userAuthCache.delete(id));
}

const adminAuthCache = new Map();
const ADMIN_AUTH_TTL = 5000;
async function requireAdmin(req, res, next) {
  if (!req.user) return fail(res, 401, '未登录');
  // 主管理员（super_admin）为最高权限，始终放行，避免被数据异常锁死
  if (req.user.role === 'super_admin') return next();
  let adminId = req.user.admin_id;
  let status = null;
  if (!adminId) {
    // 无 admin_id：要求角色为管理员，并按 user_id 反查管理员账户
    if (!['admin', 'super_admin'].includes(req.user.role)) return fail(res, 403, '需要管理员权限');
    try {
      const r = await dbQuery(`select id, status from public.admin_accounts where user_id=$1 limit 1`, [req.user.user_id]);
      if (!r.rows[0]) return fail(res, 403, '需要管理员权限');
      adminId = r.rows[0].id;
      status = r.rows[0].status;
    } catch (e) {
      return fail(res, 403, '需要管理员权限');
    }
  }
  if (adminId) {
    const cached = adminAuthCache.get(adminId);
    if (status === null && cached && Date.now() - cached.ts < ADMIN_AUTH_TTL) status = cached.status;
    if (status === null || status === undefined) {
      try {
        const r = await dbQuery(`select status from public.admin_accounts where id=$1 limit 1`, [adminId]);
        status = r.rows[0] ? r.rows[0].status : 'disabled';
        adminAuthCache.set(adminId, { status, ts: Date.now() });
        if (adminAuthCache.size > 5000) adminAuthCache.clear();
      } catch (e) {
        status = 'approved';
      }
    }
    if (status !== 'approved') return fail(res, 403, '管理员权限已被停止或未启用');
  }
  return next();
}

// 校友专属功能：仅「已认证校友 / 管理员」可使用
async function requireAlumni(req, res, next) {
  if (!req.user) return fail(res, 401, '未登录');
  const role = await currentRole(req);
  if (!['alumni', 'admin', 'super_admin'].includes(role)) {
    return fail(res, 403, '完成校友认证后才可使用该功能');
  }
  return next();
}

function requireSuperAdmin(req, res, next) {
  if (!req.user || req.user.role !== 'super_admin') return fail(res, 403, '需要主管理员权限');
  return next();
}

function pick(obj, keys) {
  const out = {};
  for (const key of keys) if (obj[key] !== undefined) out[key] = obj[key];
  return out;
}

async function audit(req, action, targetType, targetId, detail = {}) {
  try {
    await dbQuery(
      `insert into public.audit_logs (actor_user_id, actor_role, action, target_type, target_id, ip_address, user_agent, detail)
       values ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [
        req.user?.user_id || null,
        req.user?.role || null,
        action,
        targetType || null,
        targetId || null,
        req.ip,
        req.headers['user-agent'] || '',
        JSON.stringify(detail),
      ]
    );
  } catch (e) {
    console.warn('audit log failed:', e.message);
  }
}

// 健康检查
app.get('/api/health', async (req, res) => {
  try {
    if (pool) await dbQuery('select 1');
    return ok(res, { service: 'hailin-alumni-backend', message: '海林市高级中学校友（新海高人）后端接口运行中', database: pool ? 'connected' : 'not_configured' });
  } catch (e) {
    return fail(res, 500, '后端运行中，但数据库连接失败', { error: e.message });
  }
});

// 访问统计：官网页脚「访问人数」实时数据（公开接口）
app.get('/api/stats/pv', async (req, res) => {
  try {
    if (!pool) return fail(res, 503, '统计服务未配置数据库');
    const r = await dbQuery(`select stat_value from public.site_stats where stat_key = 'site_visits' limit 1`);
    return ok(res, { pv: Number(r.rows[0] ? r.rows[0].stat_value : 0) });
  } catch (e) {
    return fail(res, 500, '读取访问量失败', { error: e.message });
  }
});

// 访问统计：记录一次访问（前端按会话去重调用，同一浏览器会话只计一次）
app.post('/api/stats/visit', async (req, res) => {
  try {
    if (!pool) return fail(res, 503, '统计服务未配置数据库');
    const r = await dbQuery(
      `insert into public.site_stats (stat_key, stat_value)
       values ('site_visits', 1)
       on conflict (stat_key) do update set stat_value = public.site_stats.stat_value + 1, updated_at = now()
       returning stat_value`
    );
    return ok(res, { pv: Number(r.rows[0] ? r.rows[0].stat_value : 0) });
  } catch (e) {
    return fail(res, 500, '记录访问失败', { error: e.message });
  }
});

app.get('/', (req, res) => {
  res.json({ message: '接口不存在，请访问 /api/health' });
});

// 管理员登录：纯密码登录（用户名/手机号/邮箱 + 密码）
app.post(['/api/admin/login', '/api/login'], async (req, res) => {
  try {
    const loginName = normalizeEmail(req.body?.username || req.body?.phone || req.body?.email || '');
    const password = String(req.body?.password || '').trim();
    if (!loginName || !password) return fail(res, 400, '请输入邮箱/手机号和密码');
    const cfg = await getAdminSecurityConfig();
    const r = await dbQuery(
      `select u.id as user_id, u.display_name, u.phone, u.role, u.status, u.password_hash,
              a.id as admin_id, a.admin_level, a.status as admin_status, a.login_fail_count, a.locked_until,
              a.must_change_password, a.pwd_changed_at
       from public.app_users u
       join public.admin_accounts a on a.user_id=u.id
       where lower(u.email)=lower($1) or u.phone=$1
       order by (u.email is not null) desc, (u.password_hash is not null) desc, u.id asc`,
      [loginName]
    );
    let user = null;
    for (const row of r.rows) {
      if (!row.password_hash) continue;
      if (row.status !== 'active' || row.admin_status !== 'approved') continue;
      if (await bcrypt.compare(password, row.password_hash)) { user = row; break; }
    }
    if (!user) {
      await adminLoginLog(null, loginName, 'fail', '密码错误', req);
      if (r.rows.length === 0) {
        // 该邮箱/手机号存在但未开通管理员权限：明确提示，避免误导为密码错误
        const exist = await dbQuery(
          `select id from public.app_users where lower(email)=lower($1) or phone=$1 limit 1`,
          [loginName]
        ).catch(() => ({ rows: [] }));
        if (exist.rows && exist.rows[0]) {
          return fail(res, 401, '该账号不是管理员，无法登录后台；校友请到官网「加入新海高人」登录');
        }
      }
      return fail(res, 401, '账号或密码错误，或该账号未设置密码');
    }
    if (user.locked_until && new Date(user.locked_until) > new Date()) {
      const mins = Math.ceil((new Date(user.locked_until) - new Date()) / 60000);
      await adminLoginLog(user.admin_id, loginName, 'locked', '账号锁定中', req);
      return fail(res, 403, `账号已被锁定，请等待约 ${mins} 分钟后再试`);
    }
    // 密码错误计数与锁定
    const okPwd = await bcrypt.compare(password, user.password_hash);
    if (!okPwd) {
      const fails = (user.login_fail_count || 0) + 1;
      let lockedUntil = null;
      if (fails >= cfg.login_fail_threshold) {
        lockedUntil = new Date(Date.now() + cfg.lock_minutes * 60000);
      }
      await dbQuery(
        `update public.admin_accounts set login_fail_count=$1, locked_until=$2, updated_at=now() where id=$3`,
        [fails, lockedUntil, user.admin_id]
      );
      await adminLoginLog(user.admin_id, loginName, 'fail', lockedUntil ? '触发锁定' : '密码错误', req);
      if (lockedUntil) return fail(res, 403, `连续登录失败次数过多，账号已锁定 ${cfg.lock_minutes} 分钟`);
      return fail(res, 401, `账号或密码错误，剩余尝试次数：${cfg.login_fail_threshold - fails} 次`);
    }
    await dbQuery(
      `update public.admin_accounts set login_fail_count=0, locked_until=null, updated_at=now() where id=$1`,
      [user.admin_id]
    );
    await adminLoginLog(user.admin_id, loginName, 'success', null, req);
    user.role = user.admin_level === 'super_admin' ? 'super_admin' : 'admin';
    const forceChange = !!user.must_change_password ||
      (user.pwd_changed_at && (Date.now() - new Date(user.pwd_changed_at)) > cfg.pwd_expire_days * 86400000);
    const token = signToken(user);
    await audit({ ...req, user }, 'admin_login', 'admin_account', user.admin_id, { loginName });
    return ok(res, {
      token,
      must_change_password: forceChange,
      user: { name: user.display_name, role: user.role, admin_level: user.admin_level },
      message: forceChange ? '首次登录或密码已过期，请先修改密码' : '登录成功'
    });
  } catch (e) {
    return fail(res, 500, '登录失败', { error: e.message });
  }
});

// 管理员验证码登录已取消：统一使用「邮箱/手机号 + 密码」登录后台
app.post('/api/admin/code-login', async (req, res) => {
  return fail(res, 400, '管理员验证码登录已取消，请使用「邮箱/手机号 + 密码」登录，或通过「忘记密码」重置');
});

app.get('/api/admin/me', requireAuth, requireAdmin, async (req, res) => {
  return ok(res, { user: req.user });
});


// 免费邮箱账号：不发短信、不接付费邮件。注册后仍需管理员审核认证才能进入通讯录。
app.post(['/api/auth/register', '/api/alumni/register'], async (req, res) => {
  try {
    const b = req.body || {};
    const email = normalizeEmail(b.email);
    const password = requireStrongPassword(b.password);
    const name = String(b.name || b.display_name || '').trim();
    const phone = String(b.phone || '').trim() || null;
    if (!email || !email.includes('@')) return fail(res, 400, '请输入有效邮箱');
    if (!name) return fail(res, 400, '请输入姓名');
    const passwordHash = await bcrypt.hash(password, 10);
    const r = await dbQuery(
      `insert into public.app_users (email, phone, display_name, role, status, password_hash, is_email_verified)
       values ($1,$2,$3,'pending_alumni','pending',$4,false)
       on conflict (email) do update set display_name=excluded.display_name, phone=coalesce(excluded.phone, public.app_users.phone), password_hash=excluded.password_hash, updated_at=now()
       returning id, email, phone, display_name, role, status`,
      [email, phone, name, passwordHash]
    );
    // 注册即登录：直接签发令牌，前端进入「校友认证」界面提交资料
    const token = jwt.sign({ user_id: r.rows[0].id, role: r.rows[0].role, type: 'alumni' }, TOKEN_SECRET, { expiresIn: '7d' });
    return ok(res, { user: r.rows[0], token, message: '注册成功！请继续提交校友认证资料，审核通过后可查看校友通讯录。' });
  } catch (e) {
    return fail(res, 500, '注册失败', { error: e.message });
  }
});

app.post('/api/auth/login', async (req, res) => {
  try {
    const loginName = normalizeEmail(req.body?.email || req.body?.username || req.body?.phone || '');
    const password = String(req.body?.password || '').trim();
    if (!loginName || !password) return fail(res, 400, '请输入邮箱/手机号和密码');
    const r = await dbQuery(
      `select id as user_id, display_name, email, phone, role, status, password_hash
       from public.app_users
       where lower(email)=lower($1) or phone=$1 or card_number=$1
          or card_number = regexp_replace($1, '^[Nn][Oo]\.', '', 'g')
       order by (email is not null) desc, (password_hash is not null) desc, id asc`,
      [loginName]
    );
    let user = null;
    let hasAccountNoPwd = false;
    for (const row of r.rows) {
      if (!row.password_hash) { hasAccountNoPwd = true; continue; }
      if (await bcrypt.compare(password, row.password_hash)) { user = row; break; }
    }
    if (!user) {
      if (hasAccountNoPwd) return fail(res, 401, '该账号未设置密码，请使用「忘记密码」重置，或联系管理员设置');
      return fail(res, 401, '账号或密码错误，请重新输入');
    }
    if (user.status === 'disabled') return fail(res, 403, '该账号已被停用，请联系管理员');
    // 管理员/主管理员禁止通过校友登录通道登录
    if (user.role === 'super_admin' || user.role === 'admin') {
      return fail(res, 403, '该账号为管理员，请从「管理员登录」入口进入（校友登录仅限校友账号）');
    }
    const token = jwt.sign({ user_id: user.user_id, role: user.role, type: 'alumni' }, TOKEN_SECRET, { expiresIn: '7d' });
    await dbQuery(`update public.app_users set last_login_at=now(), updated_at=now() where id=$1`, [user.user_id]).catch(() => {});
    return ok(res, { token, user: { name: user.display_name, email: user.email, phone: user.phone, role: user.role, status: user.status } });
  } catch (e) {
    return fail(res, 500, '登录失败', { error: e.message });
  }
});

// 管理员本人资料和密码
app.patch('/api/admin/account/profile', requireAuth, requireAdmin, async (req, res) => {
  try {
    const b = req.body || {};
    const displayName = String(b.display_name || b.name || '').trim();
    const email = normalizeEmail(b.email || '');
    const phone = String(b.phone || '').trim();
    if (!displayName) return fail(res, 400, '姓名不能为空');
    await dbQuery(
      `update public.app_users set display_name=$1, email=nullif($2,''), phone=nullif($3,''), updated_at=now() where id=$4`,
      [displayName, email, phone, req.user.user_id]
    );
    await dbQuery(
      `update public.admin_accounts set title=$1, department=$2, province=$3, city=$4, note=$5, updated_at=now() where id=$6`,
      [b.title || null, b.department || null, b.province || null, b.city || null, b.note || null, req.user.admin_id]
    );
    await audit(req, 'admin_profile_update', 'admin_account', req.user.admin_id, {});
    return ok(res, { message: '个人信息已保存' });
  } catch (e) {
    return fail(res, 500, '保存个人信息失败', { error: e.message });
  }
});

app.post('/api/admin/account/password', requireAuth, requireAdmin, async (req, res) => {
  try {
    const cfg = await getAdminSecurityConfig();
    const accountName = String(req.body?.account_name || req.user.display_name || '');
    const password = requireAdminPassword(req.body?.password, accountName);
    const oldPassword = String(req.body?.old_password || '');
    if (!oldPassword) return fail(res, 400, '请输入当前密码');
    const r = await dbQuery(`select password_hash from public.app_users where id=$1 limit 1`, [req.user.user_id]);
    const oldHash = r.rows[0]?.password_hash;
    if (oldHash) {
      const matched = await bcrypt.compare(oldPassword, oldHash);
      if (!matched) return fail(res, 401, '当前密码错误');
    }
    // 历史密码检查
    const hist = await dbQuery(
      `select password_hash from public.admin_password_history where admin_id=$1 order by created_at desc limit $2`,
      [req.user.admin_id, cfg.history_count]
    );
    for (const h of hist.rows) {
      if (await bcrypt.compare(password, h.password_hash)) return fail(res, 400, '新密码与最近使用的密码重复，请更换');
    }
    const hash = await bcrypt.hash(password, 10);
    const uInfo = r.rows[0];
    await dbQuery(
      `update public.app_users set password_hash=$1, updated_at=now()
       where id=$2 or (email is not null and lower(email)=lower($3)) or (phone is not null and phone=$4)`,
      [hash, req.user.user_id, req.user.email || '', req.user.phone || null]
    );
    await dbQuery(
      `update public.admin_accounts set must_change_password=false, pwd_changed_at=now(), last_password_changed_at=now(), updated_at=now() where id=$1`,
      [req.user.admin_id]
    ).catch(() => {});
    await dbQuery(
      `insert into public.admin_password_history (admin_id, password_hash) values ($1,$2)`,
      [req.user.admin_id, hash]
    ).catch(() => {});
    await dbQuery(
      `delete from public.admin_password_history
       where admin_id=$1 and id not in (
         select id from public.admin_password_history where admin_id=$1 order by created_at desc limit $2)`,
      [req.user.admin_id, cfg.history_count]
    ).catch(() => {});
    await audit(req, 'admin_password_change', 'admin_account', req.user.admin_id, {});
    return ok(res, { message: '密码修改成功，请使用新密码重新登录' });
  } catch (e) {
    return fail(res, 400, e.message || '修改密码失败');
  }
});

app.get('/api/admin/accounts', requireAuth, requireAdmin, async (req, res) => {
  try {
    const r = await dbQuery(
      `select a.id as admin_id, a.admin_level, a.status as admin_status, a.title, a.department, a.province, a.city, a.permissions, a.note,
              u.id as user_id, u.display_name, u.email, u.phone, u.role, u.status as user_status, u.created_at, u.updated_at
       from public.admin_accounts a
       join public.app_users u on u.id=a.user_id
       order by case when a.admin_level='super_admin' then 0 else 1 end, u.created_at asc`
    );
    return ok(res, { admins: r.rows });
  } catch (e) {
    return fail(res, 500, '获取管理员列表失败', { error: e.message });
  }
});

app.patch('/api/admin/accounts/:id', requireAuth, requireSuperAdmin, async (req, res) => {
  try {
    const { id } = req.params;
    const b = req.body || {};
    const allowedLevels = ['admin', 'editor', 'reviewer', 'viewer', 'super_admin'];
    const allowedStatus = ['approved', 'disabled', 'pending'];
    if (b.admin_level && !allowedLevels.includes(b.admin_level)) return fail(res, 400, '管理员级别不正确');
    if (b.status && !allowedStatus.includes(b.status)) return fail(res, 400, '管理员状态不正确');
    const r = await dbQuery(
      `update public.admin_accounts
       set admin_level=coalesce($1, admin_level), status=coalesce($2, status), permissions=coalesce($3, permissions), note=coalesce($4, note), updated_at=now()
       where id=$5 returning *`,
      [b.admin_level || null, b.status || null, b.permissions ? JSON.stringify(b.permissions) : null, b.note || null, id]
    );
    if (!r.rows[0]) return fail(res, 404, '管理员不存在');
    adminAuthCache.delete(Number(id));
    await audit(req, 'admin_account_update', 'admin_account', id, b);
    return ok(res, { admin: r.rows[0], message: '管理员权限已更新' });
  } catch (e) {
    return fail(res, 500, '更新管理员失败', { error: e.message });
  }
});

// 校友认证提交：兼容旧 /api/applications
app.post(['/api/alumni/verify', '/api/applications'], async (req, res) => {
  try {
    const b = req.body || {};
    const applicantType = b.applicant_type || b.applicantType || b.type || 'graduated_alumni';
    const name = b.name || b.real_name || b.realName;
    const phone = b.phone || b.mobile;
    if (!name || !phone) return fail(res, 400, '姓名和手机号不能为空');

    const row = {
      applicant_type: applicantType,
      name,
      phone,
      gender: b.gender || null,
      id_tail: b.id_tail || b.idTail || null,
      province: b.province || null,
      city: b.city || null,
      county: b.county || null,
      current_province: b.current_province || b.currentProvince || null,
      current_city: b.current_city || b.currentCity || null,
      current_county: b.current_county || b.currentCounty || null,
      graduation_year: b.graduation_year || b.graduationYear || null,
      enrollment_year: b.enrollment_year || b.enrollmentYear || null,
      class_name: b.class_name || b.className || b.class || null,
      homeroom_teacher: b.homeroom_teacher || b.teacher || b.classTeacher || null,
      school_year: b.school_year || b.schoolYear || null,
      current_school: b.current_school || b.currentSchool || b.school || null,
      university_graduated: b.university_graduated || b.universityGraduated || b.university || null,
      chsi_proof_url: b.chsi_proof_url || b.chsiProofUrl || null,
      student_card_url: b.student_card_url || b.studentCardUrl || null,
      admission_notice_url: b.admission_notice_url || b.admissionNoticeUrl || null,
      extra_materials: JSON.stringify(b.extra_materials || b.extraMaterials || []),
      consent_personal_info: Boolean(b.consent_personal_info ?? b.consentPersonalInfo ?? true),
      consent_material_review: Boolean(b.consent_material_review ?? b.consentMaterialReview ?? true),
    };

    const submitUser = getOptionalUser(req);
    const r = await dbQuery(
      `insert into public.alumni_verifications
       (user_id,applicant_type,name,phone,gender,id_tail,province,city,county,current_province,current_city,current_county,
        graduation_year,class_name,homeroom_teacher,school_year,current_school,university_graduated,
        chsi_proof_url,student_card_url,admission_notice_url,extra_materials,consent_personal_info,consent_material_review,enrollment_year)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25)
       returning *`,
      [
        submitUser?.user_id || null,
        row.applicant_type,row.name,row.phone,row.gender,row.id_tail,row.province,row.city,row.county,row.current_province,row.current_city,row.current_county,
        row.graduation_year,row.class_name,row.homeroom_teacher,row.school_year,row.current_school,row.university_graduated,
        row.chsi_proof_url,row.student_card_url,row.admission_notice_url,row.extra_materials,row.consent_personal_info,row.consent_material_review,row.enrollment_year
      ]
    );
    return ok(res, { application: r.rows[0], verification: r.rows[0], message: '校友认证资料已提交，等待审核' });
  } catch (e) {
    console.error(e);
    return fail(res, 500, '提交失败', { error: e.message });
  }
});

app.get(['/api/applications', '/api/admin/applications', '/api/admin/alumni/verifications'], requireAuth, requireAdmin, async (req, res) => {
  try {
    const status = req.query.status;
    const params = [];
    let where = '';
    if (status) { params.push(status); where = `where status=$1`; }
    const r = await dbQuery(
      `select v.*, u.email as account_email, u.status as account_status, u.role as account_role
       from public.alumni_verifications v
       left join public.app_users u on u.phone = v.phone
       ${where ? where.replace('status=', 'v.status=') : ''}
       order by v.created_at desc
       limit 500`,
      params
    );
    return ok(res, { applications: r.rows, verifications: r.rows, items: r.rows });
  } catch (e) {
    return fail(res, 500, '获取认证列表失败', { error: e.message });
  }
});

app.patch(['/api/applications/:id/status', '/api/admin/applications/:id/status', '/api/admin/alumni/verifications/:id/review'], requireAuth, requireAdmin, async (req, res) => {
  try {
    const { id } = req.params;
    const status = req.body.status || req.body.action;
    const rejectReason = req.body.reject_reason || req.body.rejectReason || null;
    if (!['approved', 'rejected', 'need_more_info', 'pending'].includes(status)) return fail(res, 400, '审核状态不正确');

    const updated = await dbQuery(
      `update public.alumni_verifications
       set status=$1, reject_reason=$2, reviewed_by=$3, reviewed_at=now(), updated_at=now()
       where id=$4
       returning *`,
      [status, rejectReason, req.user.admin_id, id]
    );
    if (!updated.rows[0]) return fail(res, 404, '认证记录不存在');

    // 通过后自动生成/更新校友用户和校友档案
    if (status === 'approved') {
      const v = updated.rows[0];
      const u = await dbQuery(
        `insert into public.app_users (phone, display_name, role, status, is_phone_verified)
         values ($1,$2,'alumni','active',false)
         on conflict (phone) do update set display_name=excluded.display_name, role='alumni', status='active', updated_at=now()
         returning id`,
        [v.phone, v.name]
      );
      const userId = u.rows[0].id;
      // 按提交认证的账号精准升级（即使认证手机号与注册手机号不一致也能正确解锁）
      if (v.user_id) {
        await dbQuery(
          `update public.app_users set role='alumni', status='active', updated_at=now() where id=$1`,
          [v.user_id]
        ).catch(() => {});
      }
      // 同步把同手机号的邮箱注册行也提升为已认证校友：保证「邮箱+密码」可登录、可自助重置密码
      await dbQuery(
        `update public.app_users set role='alumni', status='active', updated_at=now() where phone=$1`,
        [v.phone]
      ).catch(() => {});
      const profileUserId = v.user_id || userId;
      await dbQuery(
        `insert into public.alumni_profiles
         (user_id, verification_id, name, phone, province, city, county, current_province, current_city, current_county,
          graduation_year, class_name, homeroom_teacher, enrollment_year)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
         on conflict (user_id) do update set
          verification_id=excluded.verification_id, name=excluded.name, province=excluded.province, city=excluded.city, county=excluded.county,
          current_province=excluded.current_province, current_city=excluded.current_city, current_county=excluded.current_county,
          graduation_year=excluded.graduation_year, class_name=excluded.class_name, homeroom_teacher=excluded.homeroom_teacher, enrollment_year=excluded.enrollment_year,
          status='active', updated_at=now()`,
        [profileUserId, v.id, v.name, v.phone, v.province, v.city, v.county, v.current_province, v.current_city, v.current_county, v.graduation_year, v.class_name, v.homeroom_teacher, v.enrollment_year]
      );
      // 实时互通：审批通过即生成校友邮箱账户，该校友立即出现在所有校友的通讯录（含邮箱）
      await getOrCreateMailAccount(profileUserId).catch(() => {});
    } else if (status === 'rejected') {
      // 拒绝认证：停止校友权限并删除个人信息（档案），账号保留可登录查看认证状态
      const v = updated.rows[0];
      if (v.user_id) {
        await dbQuery(
          `update public.app_users set role='pending_alumni', status='active', updated_at=now() where id=$1`,
          [v.user_id]
        ).catch(() => {});
      }
      await dbQuery(
        `update public.app_users set role='pending_alumni', status='active', updated_at=now() where phone=$1`,
        [v.phone]
      ).catch(() => {});
      await dbQuery(`delete from public.alumni_profiles where phone=$1`, [v.phone]).catch(() => {});
    }

    // 让受影响用户的实时状态缓存立即失效
    const uids = await dbQuery(`select id from public.app_users where phone=$1`, [updated.rows[0].phone]).catch(() => ({ rows: [] }));
    const affectedIds = (uids.rows || []).map((r) => r.id);
    if (updated.rows[0].user_id) affectedIds.push(updated.rows[0].user_id);
    clearUserAuthCache(affectedIds);

    await audit(req, `alumni_verification_${status}`, 'alumni_verification', id, { rejectReason });
    return ok(res, { application: updated.rows[0], verification: updated.rows[0] });
  } catch (e) {
    console.error(e);
    return fail(res, 500, '审核失败', { error: e.message });
  }
});

// 管理员删除认证记录（彻底清理测试/残留数据）
app.delete(['/api/applications/:id', '/api/admin/applications/:id'], requireAuth, requireAdmin, async (req, res) => {
  try {
    const { id } = req.params;
    const found = await dbQuery(`select * from public.alumni_verifications where id=$1`, [id]);
    if (!found.rows[0]) return fail(res, 404, '认证记录不存在');
    const v = found.rows[0];
    await dbQuery(`delete from public.alumni_profiles where phone=$1`, [v.phone]).catch(() => {});
    await dbQuery(`delete from public.alumni_verifications where id=$1`, [id]);
    await audit(req, 'alumni_verification_deleted', 'alumni_verification', id, { phone: v.phone, name: v.name }).catch(() => {});
    return ok(res, { message: '已删除该认证记录' });
  } catch (e) {
    console.error(e);
    return fail(res, 500, '删除失败', { error: e.message });
  }
});

// 管理员从审计日志恢复误删的认证记录（仅恢复 phone+name 与 approved 状态，其余详情字段需重新补充）
app.post('/api/admin/restore-verifications', requireAuth, requireAdmin, async (req, res) => {
  try {
    const logs = await dbQuery(
      `select target_id, detail, created_at from public.audit_logs
       where action='alumni_verification_deleted'
       order by created_at`
    );
    let restored = 0;
    const restoredItems = [];
    for (const log of logs.rows) {
      let d = {};
      try { d = JSON.parse(log.detail || '{}'); } catch (e) { d = {}; }
      if (!d.phone || !d.name) continue;
      const exists = await dbQuery(`select id from public.alumni_verifications where phone=$1`, [d.phone]);
      if (exists.rows[0]) continue;
      await dbQuery(
        `insert into public.alumni_verifications (name, phone, status, reviewed_at, updated_at, created_at)
         values ($1,$2,'approved', now(), now(), now())`,
        [d.name, d.phone]
      );
      const u = await dbQuery(`select id from public.app_users where phone=$1`, [d.phone]).catch(() => ({ rows: [] }));
      if (u.rows[0]) {
        await dbQuery(
          `insert into public.alumni_profiles (user_id, name, phone, status, updated_at)
           values ($1,$2,$3,'active',now())
           on conflict (user_id) do update set name=excluded.name, phone=excluded.phone, status='active', updated_at=now()`,
          [u.rows[0].id, d.name, d.phone]
        ).catch(() => {});
      }
      restored++;
      restoredItems.push({ name: d.name, phone: d.phone });
    }
    return ok(res, { restored, restoredItems });
  } catch (e) {
    console.error(e);
    return fail(res, 500, '恢复失败', { error: e.message });
  }
});

// 实时读取数据库中的最新角色：认证通过后无需重新登录即可解锁会员模块
async function currentRole(req) {
  if (!req.user || !req.user.user_id) return req.user ? (req.user.role || null) : null;
  try {
    const cached = userAuthCache.get(req.user.user_id);
    if (cached && Date.now() - cached.ts < USER_AUTH_TTL) return cached.role;
    const r = await dbQuery(`select role, status from public.app_users where id=$1 limit 1`, [req.user.user_id]);
    const row = r.rows[0];
    if (row) userAuthCache.set(req.user.user_id, { role: row.role, status: row.status, ts: Date.now() });
    return row ? row.role : (req.user.role || null);
  } catch (e) {
    return req.user.role || null;
  }
}

// 校友公开名录（公网只读公开字段；联系方式仅在本人授权公开时返回）
app.get('/api/alumni/directory', async (req, res) => {
  try {
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    const { province, city, county, year, q } = req.query;
    const params = [];
    const wheres = [`p.status='active'`];
    if (province) { params.push(province); wheres.push(`p.province=$${params.length}`); }
    if (city) { params.push(city); wheres.push(`p.city=$${params.length}`); }
    if (county) { params.push(county); wheres.push(`p.county=$${params.length}`); }
    if (year) { params.push(Number(year)); wheres.push(`p.graduation_year=$${params.length}`); }
    if (q) { params.push(`%${q}%`); wheres.push(`(p.name ilike $${params.length} or p.class_name ilike $${params.length} or p.company ilike $${params.length})`); }
    const r = await dbQuery(
      `select p.id,p.user_id,p.name,p.province,p.city,p.county,p.current_province,p.current_city,p.current_county,p.graduation_year,p.enrollment_year,p.class_name,p.homeroom_teacher,p.industry,p.company,p.position_title,p.bio,
              case when p.public_contact then p.phone else null end as phone,
              case when p.public_contact then u.email else null end as email
       from public.alumni_profiles p
       left join public.app_users u on u.id = p.user_id
       where ${wheres.join(' and ')}
       order by graduation_year desc nulls last, name asc
       limit 500`,
      params
    );
    // 统计口径：全量已认证校友的总人数与覆盖届别，不受当前筛选条件影响，保证数量与名录始终同步
    let total = r.rows.length;
    let yearCount = 0;
    try {
      const t = await dbQuery(
        `select count(*)::int as total, count(distinct graduation_year)::int as years
         from public.alumni_profiles where status='active'`
      );
      total = t.rows[0].total;
      yearCount = t.rows[0].years;
    } catch (_) { /* 保留筛选结果数量作为兜底 */ }
    return ok(res, { alumni: r.rows, total, yearCount });
  } catch (e) {
    return fail(res, 500, '获取校友通讯录失败', { error: e.message });
  }
});

// 官网内容公开读取
app.get('/api/site/pages', async (req, res) => {
  res.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  try {
    const r = await dbQuery(`select * from public.site_pages where is_public=true order by sort_order asc, created_at asc`);
    return ok(res, { pages: r.rows });
  } catch (e) {
    return fail(res, 500, '获取页面失败', { error: e.message });
  }
});

app.get('/api/site/sections', async (req, res) => {
  res.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  try {
    const page = req.query.page;
    const params = [];
    let where = '';
    if (page) { params.push(page); where = 'where page_slug=$1'; }
    const r = await dbQuery(`select * from public.site_sections ${where} order by display_order asc, created_at asc`, params);
    return ok(res, { sections: r.rows });
  } catch (e) {
    return fail(res, 500, '获取内容区块失败', { error: e.message });
  }
});


// 官网页面完整读取，例如 /api/site/home
app.get('/api/site/:slug', async (req, res) => {
  res.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  try {
    const { slug } = req.params;
    const pageResult = await dbQuery(
      `select slug, title, description, current_content, sort_order
       from public.site_pages
       where slug=$1 and is_public=true
       limit 1`,
      [slug]
    );
    if (!pageResult.rows[0]) return fail(res, 404, '页面不存在');

    const sectionsResult = await dbQuery(
      `select section_key, section_name, content, display_order
       from public.site_sections
       where page_slug=$1
       order by display_order asc, created_at asc`,
      [slug]
    );

    return ok(res, {
      page: pageResult.rows[0],
      sections: sectionsResult.rows
    });
  } catch (e) {
    return fail(res, 500, '获取页面内容失败', { error: e.message });
  }
});

// 管理员编辑内容：主管理员直接发布，普通管理员提交审批
app.post('/api/admin/content/sections', requireAuth, requireAdmin, async (req, res) => {
  try {
    const { page_slug, section_key, section_name, content, display_order } = req.body || {};
    if (!page_slug || !section_key || !section_name) return fail(res, 400, '页面、区块标识、区块名称不能为空');

    if (req.user.role === 'super_admin') {
      const r = await dbQuery(
        `insert into public.site_sections (page_slug, section_key, section_name, content, display_order)
         values ($1,$2,$3,$4,$5)
         on conflict (section_key) do update set page_slug=excluded.page_slug, section_name=excluded.section_name, content=excluded.content, display_order=excluded.display_order, updated_at=now()
         returning *`,
        [page_slug, section_key, section_name, JSON.stringify(content || {}), display_order || 0]
      );
      await audit(req, 'content_publish_direct', 'site_section', r.rows[0].id, { section_key });
      return ok(res, { section: r.rows[0], message: '主管理员已直接发布' });
    }

    const r = await dbQuery(
      `insert into public.content_change_requests (target_type, page_slug, section_key, title, proposed_content, status, submitted_by_admin)
       values ('section',$1,$2,$3,$4,'pending',$5)
       returning *`,
      [page_slug, section_key, section_name, JSON.stringify({ page_slug, section_key, section_name, content: content || {}, display_order: display_order || 0 }), req.user.admin_id]
    );
    await audit(req, 'content_change_request_create', 'content_change_request', r.rows[0].id, { section_key });
    return ok(res, { request: r.rows[0], message: '已提交主管理员审批' });
  } catch (e) {
    return fail(res, 500, '提交内容修改失败', { error: e.message });
  }
});

app.get('/api/admin/content/requests', requireAuth, requireAdmin, async (req, res) => {
  try {
    const r = await dbQuery(`select * from public.content_change_requests order by created_at desc limit 500`);
    return ok(res, { requests: r.rows });
  } catch (e) {
    return fail(res, 500, '获取内容审批列表失败', { error: e.message });
  }
});

app.patch('/api/admin/content/requests/:id/review', requireAuth, requireSuperAdmin, async (req, res) => {
  try {
    const { id } = req.params;
    const status = req.body.status;
    const rejectReason = req.body.reject_reason || req.body.rejectReason || null;
    if (!['approved', 'rejected'].includes(status)) return fail(res, 400, '审批状态不正确');

    const r = await dbQuery(
      `update public.content_change_requests
       set status=$1, reject_reason=$2, reviewed_by_admin=$3, reviewed_at=now(), updated_at=now()
       where id=$4
       returning *`,
      [status, rejectReason, req.user.admin_id, id]
    );
    const reqRow = r.rows[0];
    if (!reqRow) return fail(res, 404, '审批记录不存在');

    if (status === 'approved' && reqRow.target_type === 'section') {
      const p = typeof reqRow.proposed_content === 'string' ? JSON.parse(reqRow.proposed_content) : (reqRow.proposed_content || {});
      await dbQuery(
        `insert into public.site_sections (page_slug, section_key, section_name, content, display_order)
         values ($1,$2,$3,$4,$5)
         on conflict (section_key) do update set page_slug=excluded.page_slug, section_name=excluded.section_name, content=excluded.content, display_order=excluded.display_order, updated_at=now()`,
        [p.page_slug || reqRow.page_slug, p.section_key || reqRow.section_key, p.section_name || reqRow.title, JSON.stringify(p.content || {}), p.display_order || 0]
      );
    }
    await audit(req, `content_change_${status}`, 'content_change_request', id, { rejectReason });
    return ok(res, { request: reqRow });
  } catch (e) {
    return fail(res, 500, '内容审批失败', { error: e.message });
  }
});

// 管理员邀请和审批：免费版，不自动发邮件。后台生成邀请链接，复制给对方即可。
app.get('/api/admin/invites', requireAuth, requireAdmin, async (req, res) => {
  try {
    const r = await dbQuery(
      `select i.*, inviter.display_name as inviter_name, reviewer.display_name as reviewer_name
       from public.admin_invites i
       left join public.admin_accounts ia on ia.id=i.inviter_admin_id
       left join public.app_users inviter on inviter.id=ia.user_id
       left join public.admin_accounts ra on ra.id=i.approved_by
       left join public.app_users reviewer on reviewer.id=ra.user_id
       order by i.created_at desc limit 500`
    );
    const invites = r.rows.map(row => ({ ...row, invite_link: row.invite_code ? makeInviteLink(row.invite_code) : null }));
    return ok(res, { invites });
  } catch (e) {
    return fail(res, 500, '获取管理员邀请失败', { error: e.message });
  }
});

app.post('/api/admin/invites', requireAuth, requireAdmin, async (req, res) => {
  try {
    const b = req.body || {};
    const inviteeEmail = normalizeEmail(b.invitee_email || b.email);
    const inviteeName = String(b.invitee_name || b.name || '').trim();
    if (!inviteeEmail || !inviteeEmail.includes('@')) return fail(res, 400, '被邀请人邮箱不能为空');
    if (!inviteeName) return fail(res, 400, '被邀请人姓名不能为空');
    const code = makeInviteCode();
    const expiresAt = new Date(Date.now() + 1000 * 60 * 60 * 24 * 14).toISOString();
    const permissions = normalizePermissions(b.permissions) || {};
    const r = await dbQuery(
      `insert into public.admin_invites
       (inviter_admin_id, invitee_email, invitee_phone, invitee_name, admin_level, title, department, permissions, invite_code, status, expires_at)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,'invited',$10)
       returning *`,
      [req.user.admin_id, inviteeEmail, b.invitee_phone || b.phone || null, inviteeName, b.admin_level || 'admin', b.title || null, b.department || null, JSON.stringify(permissions), code, expiresAt]
    );
    await audit(req, 'admin_invite_create', 'admin_invite', r.rows[0].id, { inviteeEmail });
    return ok(res, { invite: { ...r.rows[0], invite_link: makeInviteLink(code) }, message: '邀请已创建。复制邀请链接发给对方，免费，不需要短信或邮件服务。' });
  } catch (e) {
    return fail(res, 500, '创建管理员邀请失败', { error: e.message });
  }
});

app.get('/api/admin/invites/public/:code', async (req, res) => {
  try {
    const code = String(req.params.code || '').trim();
    const r = await dbQuery(
      `select id, invitee_email, invitee_phone, invitee_name, admin_level, title, department, status, expires_at
       from public.admin_invites where invite_code=$1 limit 1`,
      [code]
    );
    const invite = r.rows[0];
    if (!invite) return fail(res, 404, '邀请链接不存在');
    if (invite.expires_at && new Date(invite.expires_at).getTime() < Date.now()) return fail(res, 410, '邀请链接已过期，请联系管理员重新邀请');
    if (!['invited', 'accepted'].includes(invite.status)) return fail(res, 400, '邀请状态不可用');
    return ok(res, { invite });
  } catch (e) {
    return fail(res, 500, '读取邀请失败', { error: e.message });
  }
});

app.post('/api/admin/invites/accept', async (req, res) => {
  try {
    const b = req.body || {};
    const code = String(b.code || b.token || '').trim();
    const password = requireStrongPassword(b.password);
    const email = normalizeEmail(b.email || b.invitee_email);
    const name = String(b.name || b.invitee_name || '').trim();
    if (!code) return fail(res, 400, '邀请码不能为空');
    const r = await dbQuery(`select * from public.admin_invites where invite_code=$1 limit 1`, [code]);
    const invite = r.rows[0];
    if (!invite) return fail(res, 404, '邀请链接不存在');
    if (invite.expires_at && new Date(invite.expires_at).getTime() < Date.now()) return fail(res, 410, '邀请链接已过期');
    if (!['invited', 'accepted'].includes(invite.status)) return fail(res, 400, '邀请已处理，不能重复设置');
    if (email && normalizeEmail(invite.invitee_email) !== email) return fail(res, 400, '邮箱与邀请邮箱不一致');
    const passwordHash = await bcrypt.hash(password, 10);
    const personalInfo = {
      name: name || invite.invitee_name,
      email: invite.invitee_email,
      phone: b.phone || invite.invitee_phone || null,
      title: b.title || invite.title || null,
      department: b.department || invite.department || null,
      province: b.province || null,
      city: b.city || null,
      note: b.note || null,
    };
    const updated = await dbQuery(
      `update public.admin_invites
       set status='accepted', accepted_at=now(), accepted_password_hash=$1, personal_info=$2, invitee_phone=coalesce($3, invitee_phone), title=coalesce($4, title), department=coalesce($5, department), updated_at=now()
       where id=$6 returning id, invitee_email, invitee_name, status`,
      [passwordHash, JSON.stringify(personalInfo), personalInfo.phone, personalInfo.title, personalInfo.department, invite.id]
    );
    return ok(res, { invite: updated.rows[0], message: '资料和密码已提交，等待主管理员审批后即可登录后台。' });
  } catch (e) {
    return fail(res, 500, '接受邀请失败', { error: e.message });
  }
});

app.patch('/api/admin/invites/:id/review', requireAuth, requireSuperAdmin, async (req, res) => {
  try {
    const { id } = req.params;
    const status = req.body.status;
    if (!['approved', 'rejected'].includes(status)) return fail(res, 400, '审批状态不正确');
    const r0 = await dbQuery(`select * from public.admin_invites where id=$1 limit 1`, [id]);
    const invite = r0.rows[0];
    if (!invite) return fail(res, 404, '邀请不存在');
    if (status === 'approved' && !invite.accepted_password_hash) return fail(res, 400, '对方还没有通过邀请链接设置密码和个人资料');
    const info = typeof invite.personal_info === 'string' ? JSON.parse(invite.personal_info || '{}') : (invite.personal_info || {});

    if (status === 'approved') {
      const u = await dbQuery(
        `insert into public.app_users (email, phone, display_name, role, status, password_hash, is_email_verified)
         values ($1,$2,$3,'admin','active',$4,true)
         on conflict (email) do update set role='admin', status='active', display_name=excluded.display_name, phone=excluded.phone, password_hash=excluded.password_hash, updated_at=now()
         returning id`,
        [normalizeEmail(invite.invitee_email), info.phone || invite.invitee_phone || null, info.name || invite.invitee_name, invite.accepted_password_hash]
      );
      await dbQuery(
        `insert into public.admin_accounts (user_id, admin_level, status, invited_by, approved_by, approved_at, title, department, province, city, permissions, note)
         values ($1,$2,'approved',$3,$4,now(),$5,$6,$7,$8,$9,$10)
         on conflict (user_id) do update set admin_level=excluded.admin_level, status='approved', approved_by=$4, approved_at=now(), title=excluded.title, department=excluded.department, province=excluded.province, city=excluded.city, permissions=excluded.permissions, updated_at=now()`,
        [u.rows[0].id, invite.admin_level || 'admin', invite.inviter_admin_id, req.user.admin_id, info.title || invite.title || null, info.department || invite.department || null, info.province || null, info.city || null, JSON.stringify(normalizePermissions(invite.permissions)), info.note || '邀请审批通过']
      );
    }

    const r = await dbQuery(
      `update public.admin_invites set status=$1, approved_by=$2, approved_at=now(), reject_reason=$3, updated_at=now()
       where id=$4 returning *`,
      [status, req.user.admin_id, req.body.reject_reason || req.body.rejectReason || null, id]
    );
    await audit(req, `admin_invite_${status}`, 'admin_invite', id, {});
    return ok(res, { invite: { ...r.rows[0], invite_link: r.rows[0].invite_code ? makeInviteLink(r.rows[0].invite_code) : null }, message: status === 'approved' ? '管理员已批准启用' : '邀请已拒绝' });
  } catch (e) {
    return fail(res, 500, '管理员邀请审批失败', { error: e.message });
  }
});


// 直接创建管理员：主管理员在后台添加，无需邀请链接
app.post('/api/admin/accounts', requireAuth, requireSuperAdmin, async (req, res) => {
  try {
    const b = req.body || {};
    const email = normalizeEmail(b.email);
    const name = String(b.name || b.display_name || '').trim();
    const phone = String(b.phone || '').trim() || null;
    const password = requireStrongPassword(b.password);
    const adminLevel = ['super_admin', 'admin', 'editor', 'reviewer', 'viewer'].includes(b.admin_level) ? b.admin_level : 'admin';
    if (!email || !email.includes('@')) return fail(res, 400, '请输入有效邮箱');
    if (!name) return fail(res, 400, '请输入姓名');
    const passwordHash = await bcrypt.hash(password, 10);
    const u = await dbQuery(
      `insert into public.app_users (email, phone, display_name, role, status, password_hash, is_email_verified)
       values ($1,$2,$3,'admin','active',$4,true)
       on conflict (email) do update set role='admin', status='active', display_name=excluded.display_name, phone=excluded.phone, password_hash=excluded.password_hash, updated_at=now()
       returning id`,
      [email, phone, name, passwordHash]
    );
    await dbQuery(
      `insert into public.admin_accounts (user_id, admin_level, status, approved_by, approved_at, title, department, permissions, note)
       values ($1,$2,'approved',$3,now(),$4,$5,$6,$7)
       on conflict (user_id) do update set admin_level=excluded.admin_level, status='approved', approved_by=$3, approved_at=now(), title=excluded.title, department=excluded.department, permissions=excluded.permissions, updated_at=now()`,
      [u.rows[0].id, adminLevel, req.user.admin_id, b.title || null, b.department || null, JSON.stringify(normalizePermissions(b.permissions)), b.note || '后台直接创建']
    );
    await audit(req, 'admin_account_create', 'admin_account', u.rows[0].id, { email, adminLevel });
    return ok(res, { admin: { user_id: u.rows[0].id, email, name, admin_level: adminLevel }, message: '管理员已直接创建：对方用邮箱 + 初始密码即可登录后台，登录后可自行修改密码。若该邮箱已有账号，将自动升级为管理员。' });
  } catch (e) {
    return fail(res, 500, '创建管理员失败', { error: e.message });
  }
});

// 地区数据接口，后面导入全国省市区县后可直接用
app.get('/api/regions', async (req, res) => {
  try {
    const parent = req.query.parent;
    const params = [];
    let where = '';
    if (parent) { params.push(parent); where = 'where parent_code=$1'; }
    const r = await dbQuery(`select code,name,level,parent_code from public.region_catalog ${where} order by code asc`, params);
    return ok(res, { regions: r.rows });
  } catch (e) {
    return fail(res, 500, '获取地区失败', { error: e.message });
  }
});

// 短信接口占位：正式接阿里云/腾讯云短信后启用
app.post('/api/sms/send', async (req, res) => {
  return fail(res, 501, '短信验证码服务尚未接入。下一期接入阿里云或腾讯云短信。');
});

// ==================== 内容系统与校友中心（V1 追加） ====================

function slugify(text = '') {
  const base = String(text || '').trim().toLowerCase();
  const latin = base.replace(/[^a-z0-9\u4e00-\u9fa5]+/g, '-').replace(/^-+|-+$/g, '');
  return (latin || 'post') + '-' + crypto.randomBytes(3).toString('hex');
}

function parsePositiveInt(value, fallback) {
  const n = Number.parseInt(value, 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function getOptionalUser(req) {
  const token = getBearer(req);
  if (!token) return null;
  try { return jwt.verify(token, TOKEN_SECRET); } catch { return null; }
}

async function ensureAlumniProfileExtras() {
  if (!pool) return;
  await dbQuery(`alter table public.alumni_profiles add column if not exists enrollment_year text`).catch(() => {});
  await dbQuery(`alter table public.alumni_verifications add column if not exists enrollment_year text`).catch(() => {});
  // 认证申请关联提交人账号：审核通过时按 user_id 精准升级，避免手机号不一致导致漏升
  await dbQuery(`alter table public.alumni_verifications add column if not exists user_id bigint`).catch(() => {});
  await dbQuery(`create index if not exists idx_verifications_user on public.alumni_verifications(user_id)`).catch(() => {});
}

// ==================== 校友电子邮件系统 ====================
async function ensureMailTables() {
  if (!pool) return;
  await dbQuery(`create table if not exists public.alumni_mail_accounts (
    user_id bigint primary key references public.app_users(id) on delete cascade,
    mail_address text unique not null,
    display_name text not null,
    created_at timestamptz default now(),
    updated_at timestamptz default now()
  )`);
  await dbQuery(`create table if not exists public.alumni_mails (
    id bigserial primary key,
    sender_user_id bigint not null references public.app_users(id) on delete cascade,
    sender_address text not null,
    sender_name text not null,
    subject text default '',
    body text default '',
    priority text default 'normal',
    read_receipt boolean default false,
    sent_at timestamptz default now(),
    created_at timestamptz default now()
  )`);
  await dbQuery(`create table if not exists public.alumni_mail_recipients (
    id bigserial primary key,
    mail_id bigint not null references public.alumni_mails(id) on delete cascade,
    user_id bigint references public.app_users(id) on delete set null,
    address text not null,
    name text,
    kind text default 'to',
    is_read boolean default false,
    read_at timestamptz,
    unique (mail_id, address, kind)
  )`);
  // 定时发送 / 阅后即焚 / 口令加密 扩展列（幂等）
  await dbQuery(`alter table public.alumni_mails add column if not exists status text default 'sent'`).catch(() => {});
  await dbQuery(`alter table public.alumni_mails add column if not exists scheduled_at timestamptz`).catch(() => {});
  await dbQuery(`alter table public.alumni_mails add column if not exists burn_read_limit int`).catch(() => {});
  await dbQuery(`alter table public.alumni_mails add column if not exists burn_expire_at timestamptz`).catch(() => {});
  await dbQuery(`alter table public.alumni_mails add column if not exists view_password text`).catch(() => {});
  await dbQuery(`alter table public.alumni_mails add column if not exists view_password_plain text`).catch(() => {});
  await dbQuery(`alter table public.alumni_mails add column if not exists save_password boolean default false`).catch(() => {});
  await dbQuery(`alter table public.alumni_mail_recipients add column if not exists read_count int default 0`).catch(() => {});
  await dbQuery(`alter table public.alumni_mail_recipients add column if not exists burn_destroyed boolean default false`).catch(() => {});
  await dbQuery(`create table if not exists public.alumni_mail_templates (
    id bigserial primary key,
    owner_user_id bigint not null references public.app_users(id) on delete cascade,
    name text not null,
    content text default '',
    created_at timestamptz default now(),
    updated_at timestamptz default now()
  )`).catch(() => {});
  await dbQuery(`create index if not exists idx_mail_templates_owner on public.alumni_mail_templates(owner_user_id)`).catch(() => {});
  await dbQuery(`create index if not exists idx_mails_status on public.alumni_mails(status)`).catch(() => {});
  await dbQuery(`create table if not exists public.alumni_contacts (
    id bigserial primary key,
    owner_user_id bigint not null references public.app_users(id) on delete cascade,
    name text not null,
    email text,
    phone text,
    group_name text default '未分组联系人',
    note text,
    created_at timestamptz default now(),
    updated_at timestamptz default now()
  )`);
  await dbQuery(`create index if not exists idx_mails_sender on public.alumni_mails(sender_user_id, sent_at desc)`).catch(() => {});
  await dbQuery(`create index if not exists idx_mail_recipients_mail on public.alumni_mail_recipients(mail_id)`).catch(() => {});
  await dbQuery(`create index if not exists idx_mail_recipients_user on public.alumni_mail_recipients(user_id, is_read)`).catch(() => {});
  await dbQuery(`create index if not exists idx_contacts_owner on public.alumni_contacts(owner_user_id)`).catch(() => {});
  await dbQuery(`create table if not exists public.alumni_contact_groups (
    id bigserial primary key,
    owner_user_id bigint not null references public.app_users(id) on delete cascade,
    group_name text not null,
    created_at timestamptz default now(),
    updated_at timestamptz default now(),
    unique (owner_user_id, group_name)
  )`).catch(() => {});
  await dbQuery(`create index if not exists idx_contact_groups_owner on public.alumni_contact_groups(owner_user_id)`).catch(() => {});
}

// 姓名 → 拼音首字母（全小写），例：张文轩 → zwx
function nameInitials(name) {
  const n = String(name || '').trim();
  if (!n) return '';
  if (pinyin && typeof pinyin.pinyin === 'function') {
    try {
      const arr = pinyin.pinyin(n, { pattern: 'first', toneType: 'none', type: 'array' });
      if (arr && arr.length) return arr.map(s => String(s || '').replace(/[^a-zA-Z]/g, '').toLowerCase()).join('');
    } catch (_) { /* 回退 */ }
  }
  // 无拼音库时的极简回退：按常见拼音首字母表近似（仅覆盖常用字，尽力而为）
  const table = { '张':'z','文':'w','轩':'x','王':'w','李':'l','刘':'l','陈':'c','杨':'y','黄':'h','赵':'z','吴':'w','周':'z','徐':'x','孙':'s','马':'m','朱':'z','胡':'h','郭':'g','何':'h','林':'l','罗':'l','高':'g','梁':'l','宋':'s','郑':'z','谢':'x','韩':'h','唐':'t','冯':'f','于':'y','董':'d','萧':'x','程':'c','曹':'c','袁':'y','邓':'d','许':'x','傅':'f','沈':'s','曾':'z','彭':'p','吕':'l','苏':'s','卢':'l','蒋':'j','蔡':'c','贾':'j','丁':'d','魏':'w','薛':'x','叶':'y','阎':'y','余':'y','潘':'p','杜':'d','戴':'d','夏':'x','钟':'z','汪':'w','田':'t','任':'r','姜':'j','范':'f','方':'f','石':'s','姚':'y','谭':'t','廖':'l','邹':'z','熊':'x','金':'j','陆':'l','郝':'h','孔':'k','白':'b','崔':'c','康':'k','毛':'m','邱':'q','秦':'q','江':'j','史':'s','顾':'g','侯':'h','邵':'s','孟':'m','龙':'l','万':'w','段':'d','雷':'l','钱':'q','汤':'t','尹':'y','黎':'l','易':'y','常':'c','武':'w','乔':'q','贺':'h','赖':'l','龚':'g','严':'y','张':'z' };
  let out = '';
  for (const ch of n) { out += (table[ch] || ''); }
  return out;
}

// 生成校友邮箱地址：姓名首拼 + 毕业年份后两位 + @xinhaigaoren.org.cn
async function getOrCreateMailAccount(userId) {
  const exist = await dbQuery(`select * from public.alumni_mail_accounts where user_id=$1 limit 1`, [userId]);
  if (exist.rows[0]) return exist.rows[0];
  const ur = await dbQuery(
    `select u.id, u.display_name, p.graduation_year, p.enrollment_year, u.created_at
     from public.app_users u
     left join public.alumni_profiles p on p.user_id = u.id
     where u.id=$1 limit 1`,
    [userId]
  );
  const row = ur.rows[0];
  if (!row) throw new Error('账号不存在');
  const name = row.display_name || '校友';
  const initials = nameInitials(name) || 'xy'; // 兜底：校友
  let year = String(row.graduation_year || row.enrollment_year || '').trim().replace(/[^\d]/g, '');
  if (year.length >= 4) year = year.slice(-2);
  if (!year) year = String(new Date(row.created_at || Date.now()).getFullYear()).slice(-2);
  let base = `${initials}${year}`;
  let address = `${base}@xinhaigaoren.org.cn`;
  // 冲突时追加序号，保证唯一
  let idx = 1;
  for (;;) {
    const dup = await dbQuery(`select 1 from public.alumni_mail_accounts where lower(mail_address)=lower($1) limit 1`, [address]).catch(() => ({ rows: [] }));
    if (!dup.rows || !dup.rows.length) break;
    idx += 1;
    address = `${base}${idx}@xinhaigaoren.org.cn`;
  }
  const ins = await dbQuery(
    `insert into public.alumni_mail_accounts (user_id, mail_address, display_name)
     values ($1,$2,$3)
     on conflict (user_id) do update set display_name=excluded.display_name, updated_at=now()
     returning *`,
    [userId, address, name]
  );
  return ins.rows[0];
}

// 解析收件地址 → { address, user_id, name }（校友邮箱自动识别；外部邮箱 user_id=null）
async function resolveMailRecipient(raw) {
  const address = String(raw || '').trim().toLowerCase();
  if (!address) return null;
  const acc = await dbQuery(
    `select a.mail_address, a.display_name, a.user_id
     from public.alumni_mail_accounts a
     where lower(a.mail_address)=$1 limit 1`,
    [address]
  );
  if (acc.rows[0]) return { address: acc.rows[0].mail_address, user_id: acc.rows[0].user_id, name: acc.rows[0].display_name };
  return { address, user_id: null, name: null };
}

async function ensureContentTables() {
  if (!pool) return;
  await dbQuery(`create table if not exists public.news_articles (
    id bigserial primary key,
    slug text unique not null,
    title text not null,
    summary text,
    content text,
    cover_url text,
    category text default '综合',
    author text,
    source text,
    is_published boolean default true,
    published_at timestamptz default now(),
    view_count integer default 0,
    created_at timestamptz default now(),
    updated_at timestamptz default now(),
    created_by bigint
  )`);
  // 新闻栏目（可增删改名，顺序决定前台专题推荐顺序）
  await dbQuery(`create table if not exists public.news_categories (
    id bigserial primary key,
    name text unique not null,
    sort_order integer default 0,
    created_at timestamptz default now()
  )`).catch(() => {});
  await dbQuery(`create table if not exists public.events (
    id bigserial primary key,
    slug text unique,
    title text not null,
    summary text,
    content text,
    cover_url text,
    category text default '校友活动',
    location text,
    start_time timestamptz,
    end_time timestamptz,
    signup_deadline timestamptz,
    capacity integer,
    is_published boolean default true,
    created_at timestamptz default now(),
    updated_at timestamptz default now(),
    created_by bigint
  )`);
  await dbQuery(`create table if not exists public.event_registrations (
    id bigserial primary key,
    event_id bigint not null references public.events(id) on delete cascade,
    user_id bigint references public.app_users(id) on delete set null,
    name text not null,
    phone text,
    email text,
    remark text,
    status text default 'registered',
    created_at timestamptz default now(),
    updated_at timestamptz default now(),
    unique (event_id, phone)
  )`);
  // 老库可能在加唯一约束前就建了表，这里补上（先清理重复，再建唯一索引，保证报名不报错）
  await dbQuery(
    `delete from public.event_registrations a using public.event_registrations b
     where a.event_id = b.event_id and a.phone = b.phone and a.id < b.id`
  ).catch(() => {});
  await dbQuery(
    `create unique index if not exists idx_event_regs_event_phone on public.event_registrations(event_id, phone)`
  ).catch(() => {});
  await dbQuery(`create table if not exists public.uploads (
    id text primary key,
    user_id bigint references public.app_users(id) on delete set null,
    filename text,
    mime_type text,
    size_bytes integer,
    purpose text,
    data text,
    created_at timestamptz default now()
  )`);
  await dbQuery(`create table if not exists public.favorites (
    user_id bigint references public.app_users(id) on delete cascade,
    service_key text,
    created_at timestamptz default now(),
    primary key (user_id, service_key)
  )`);
  // 老库可能在功能迭代前就建了表，这里逐列补齐，避免发布新闻/活动时因缺列报错
  const newsCols = [
    ['slug', 'text'], ['title', 'text'], ['summary', 'text'], ['content', 'text'],
    ['cover_url', 'text'], ['category', "text default '综合'"], ['author', 'text'],
    ['source', 'text'], ['is_published', 'boolean default true'],
    ['published_at', 'timestamptz default now()'], ['view_count', 'integer default 0'],
    ['created_at', 'timestamptz default now()'], ['updated_at', 'timestamptz default now()'],
    ['created_by', 'bigint']
  ];
  for (const [name, def] of newsCols) {
    await dbQuery(`alter table public.news_articles add column if not exists ${name} ${def}`).catch(() => {});
  }
  const eventCols = [
    ['slug', 'text'], ['title', 'text'], ['summary', 'text'], ['content', 'text'],
    ['cover_url', 'text'], ['category', "text default '校友活动'"], ['location', 'text'],
    ['start_time', 'timestamptz'], ['end_time', 'timestamptz'], ['signup_deadline', 'timestamptz'],
    ['capacity', 'integer'], ['is_published', 'boolean default true'],
    ['created_at', 'timestamptz default now()'], ['updated_at', 'timestamptz default now()'],
    ['created_by', 'bigint']
  ];
  for (const [name, def] of eventCols) {
    await dbQuery(`alter table public.events add column if not exists ${name} ${def}`).catch(() => {});
  }
  const regCols = [
    ['event_id', 'bigint'], ['user_id', 'bigint'], ['name', 'text'], ['phone', 'text'],
    ['email', 'text'], ['remark', 'text'], ['status', "text default 'registered'"],
    ['created_at', 'timestamptz default now()'], ['updated_at', 'timestamptz default now()']
  ];
  for (const [name, def] of regCols) {
    await dbQuery(`alter table public.event_registrations add column if not exists ${name} ${def}`).catch(() => {});
  }
  const uploadCols = [
    ['filename', 'text'], ['mime_type', 'text'], ['size_bytes', 'integer'],
    ['purpose', 'text'], ['data', 'text'], ['created_at', 'timestamptz default now()']
  ];
  for (const [name, def] of uploadCols) {
    await dbQuery(`alter table public.uploads add column if not exists ${name} ${def}`).catch(() => {});
  }
}

// ---------- 新闻（公开） ----------
app.get('/api/news', async (req, res) => {
  try {
    const { category, q } = req.query;
    const page = parsePositiveInt(req.query.page, 1);
    const pageSize = Math.min(parsePositiveInt(req.query.pageSize, 10), 50);
    const params = [];
    const wheres = [`is_published = true`];
    if (category && category !== '全部') { params.push(category); wheres.push(`category = $${params.length}`); }
    if (q) { params.push(`%${q}%`); wheres.push(`(title ilike $${params.length} or summary ilike $${params.length})`); }
    const where = wheres.join(' and ');
    const count = await dbQuery(`select count(*)::int as total from public.news_articles where ${where}`, params);
    const total = count.rows[0].total;
    const offset = (page - 1) * pageSize;
    const r = await dbQuery(
      `select id, slug, title, summary, cover_url, category, author, source, published_at, view_count
       from public.news_articles
       where ${where}
       order by published_at desc
       limit $${params.length + 1} offset $${params.length + 2}`,
      [...params, pageSize, offset]
    );
    const categories = await dbQuery(`select distinct category from public.news_articles where is_published=true order by category asc`);
    return ok(res, { total, page, pageSize, items: r.rows, categories: categories.rows.map((row) => row.category) });
  } catch (e) {
    return fail(res, 500, '获取新闻列表失败', { error: e.message });
  }
});

app.get('/api/news/:slug', async (req, res) => {
  try {
    const r = await dbQuery(
      `update public.news_articles set view_count = view_count + 1
       where slug = $1 and is_published = true
       returning *`,
      [req.params.slug]
    );
    if (!r.rows[0]) return fail(res, 404, '新闻不存在');
    return ok(res, { article: r.rows[0] });
  } catch (e) {
    return fail(res, 500, '获取新闻详情失败', { error: e.message });
  }
});

// ---------- 新闻（管理） ----------
app.get('/api/admin/news', requireAuth, requireAdmin, async (req, res) => {
  try {
    const page = parsePositiveInt(req.query.page, 1);
    const pageSize = Math.min(parsePositiveInt(req.query.pageSize, 20), 100);
    const q = req.query.q;
    const params = [];
    let where = '';
    if (q) { params.push(`%${q}%`); where = `where (title ilike $1 or summary ilike $1)`; }
    const count = await dbQuery(`select count(*)::int as total from public.news_articles ${where}`, params);
    const offset = (page - 1) * pageSize;
    const r = await dbQuery(
      `select id, slug, title, summary, category, author, is_published, published_at, view_count, created_at, updated_at
       from public.news_articles ${where}
       order by published_at desc
       limit $${params.length + 1} offset $${params.length + 2}`,
      [...params, pageSize, offset]
    );
    return ok(res, { total: count.rows[0].total, page, pageSize, items: r.rows });
  } catch (e) {
    return fail(res, 500, '获取新闻列表失败', { error: e.message });
  }
});

app.post('/api/admin/news', requireAuth, requireAdmin, async (req, res) => {
  try {
    const b = req.body || {};
    const title = String(b.title || '').trim();
    if (!title) return fail(res, 400, '标题不能为空');
    const slug = String(b.slug || '').trim() || slugify(title);
    const publishedAt = b.published_at || new Date().toISOString();
    const r = await dbQuery(
      `insert into public.news_articles
       (slug, title, summary, content, cover_url, category, author, source, is_published, published_at, created_by)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
       returning *`,
      [slug, title, b.summary || null, b.content || null, b.cover_url || null, b.category || '综合', b.author || null, b.source || null, b.is_published !== false, publishedAt, req.user.admin_id]
    );
    await audit(req, 'news_create', 'news_article', r.rows[0].id, { title });
    return ok(res, { article: r.rows[0], message: '新闻已发布' });
  } catch (e) {
    return fail(res, 500, '发布新闻失败：' + (e.message || e), { error: e.message });
  }
});

app.patch('/api/admin/news/:id', requireAuth, requireAdmin, async (req, res) => {
  try {
    const b = req.body || {};
    const title = String(b.title || '').trim();
    if (!title) return fail(res, 400, '标题不能为空');
    const r = await dbQuery(
      `update public.news_articles set
        title=$1, summary=$2, content=$3, cover_url=$4, category=$5, author=$6, source=$7,
        is_published=$8, published_at=$9, updated_at=now()
       where id=$10 returning *`,
      [title, b.summary || null, b.content || null, b.cover_url || null, b.category || '综合', b.author || null, b.source || null, b.is_published !== false, b.published_at || new Date().toISOString(), req.params.id]
    );
    if (!r.rows[0]) return fail(res, 404, '新闻不存在');
    await audit(req, 'news_update', 'news_article', req.params.id, { title });
    return ok(res, { article: r.rows[0], message: '新闻已更新' });
  } catch (e) {
    return fail(res, 500, '更新新闻失败：' + (e.message || e), { error: e.message });
  }
});

app.delete('/api/admin/news/:id', requireAuth, requireAdmin, async (req, res) => {
  try {
    const r = await dbQuery(`delete from public.news_articles where id=$1 returning id`, [req.params.id]);
    if (!r.rows[0]) return fail(res, 404, '新闻不存在');
    await audit(req, 'news_delete', 'news_article', req.params.id, {});
    return ok(res, { message: '新闻已删除' });
  } catch (e) {
    return fail(res, 500, '删除新闻失败', { error: e.message });
  }
});

// ---------- 新闻栏目管理 ----------
// 栏目 = news_articles.category 的受管清单；news_categories 存名称与顺序，
// 老库里直接存在的分类（没有对应记录）以 id=null、managed=false 的形式一并返回。
async function listNewsCategories() {
  const rows = await dbQuery(
    `select id, name, sort_order from public.news_categories order by sort_order asc, id asc`
  );
  const counts = await dbQuery(
    `select category, count(*)::int as total from public.news_articles
     where category is not null and category <> '' group by category`
  );
  const cnt = new Map(counts.rows.map((r) => [r.category, r.total]));
  const list = rows.rows.map((r) => ({
    id: r.id, name: r.name, sort_order: r.sort_order,
    count: cnt.get(r.name) || 0, managed: true
  }));
  const known = new Set(rows.rows.map((r) => r.name));
  counts.rows.forEach((r) => {
    if (!known.has(r.category)) {
      list.push({ id: null, name: r.category, sort_order: 9999, count: r.total, managed: false });
    }
  });
  return list;
}

app.get('/api/news-categories', async (req, res) => {
  try {
    const items = await listNewsCategories();
    return ok(res, { items, categories: items.map((x) => x.name) });
  } catch (e) {
    return fail(res, 500, '获取栏目列表失败', { error: e.message });
  }
});

app.get('/api/admin/news-categories', requireAuth, requireAdmin, async (req, res) => {
  try {
    const items = await listNewsCategories();
    return ok(res, { items, categories: items.map((x) => x.name) });
  } catch (e) {
    return fail(res, 500, '获取栏目列表失败', { error: e.message });
  }
});

app.post('/api/admin/news-categories', requireAuth, requireAdmin, async (req, res) => {
  try {
    const name = String((req.body || {}).name || '').trim();
    if (!name) return fail(res, 400, '栏目名称不能为空');
    if (name.length > 20) return fail(res, 400, '栏目名称不要超过 20 个字');
    const dup = await dbQuery(`select id from public.news_categories where name = $1`, [name]);
    if (dup.rows[0]) return fail(res, 409, '该栏目已存在');
    const used = await dbQuery(`select 1 from public.news_articles where category = $1 limit 1`, [name]);
    if (used.rows[0]) return fail(res, 409, '该栏目名已被现有新闻使用，请直接使用');
    const so = await dbQuery(`select coalesce(max(sort_order), 0) + 1 as n from public.news_categories`);
    const r = await dbQuery(
      `insert into public.news_categories (name, sort_order) values ($1, $2) returning *`,
      [name, so.rows[0].n]
    );
    await audit(req, 'news_category_create', 'news_category', r.rows[0].id, { name });
    return ok(res, { category: r.rows[0], message: '栏目已添加' });
  } catch (e) {
    return fail(res, 500, '添加栏目失败：' + (e.message || e), { error: e.message });
  }
});

// 重命名：改栏目记录 + 把该栏目下的新闻整体迁移到新名字
app.post('/api/admin/news-categories/rename', requireAuth, requireAdmin, async (req, res) => {
  try {
    const b = req.body || {};
    const from = String(b.from || '').trim();
    const to = String(b.to || '').trim();
    if (!from || !to) return fail(res, 400, '原栏目名和新栏目名都不能为空');
    if (from === to) return ok(res, { message: '名称未修改' });
    if (to.length > 20) return fail(res, 400, '栏目名称不要超过 20 个字');
    const dup = await dbQuery(`select id from public.news_categories where name = $1`, [to]);
    if (dup.rows[0]) return fail(res, 409, '「' + to + '」已存在，请换一个名称');
    const upd = await dbQuery(
      `update public.news_categories set name = $1 where name = $2 returning id`, [to, from]
    );
    const mv = await dbQuery(
      `update public.news_articles set category = $1, updated_at = now() where category = $2`,
      [to, from]
    );
    if (!upd.rows[0] && !mv.rowCount) return fail(res, 404, '栏目不存在');
    await audit(req, 'news_category_rename', 'news_category', upd.rows[0] ? upd.rows[0].id : null, { from, to });
    return ok(res, { moved: mv.rowCount, message: '已改名为「' + to + '」' + (mv.rowCount ? '，同步迁移 ' + mv.rowCount + ' 篇新闻' : '') });
  } catch (e) {
    return fail(res, 500, '栏目改名失败：' + (e.message || e), { error: e.message });
  }
});

// 删除：栏目下还有新闻时必须指定迁移目标（?to=栏目名），否则拒绝
app.delete('/api/admin/news-categories/:id', requireAuth, requireAdmin, async (req, res) => {
  try {
    const id = parsePositiveInt(req.params.id, 0);
    if (!id) return fail(res, 400, '栏目 ID 不正确');
    const row = await dbQuery(`select * from public.news_categories where id = $1`, [id]);
    if (!row.rows[0]) return fail(res, 404, '栏目不存在');
    const name = row.rows[0].name;
    const to = String(req.query.to || '').trim();
    const cnt = await dbQuery(`select count(*)::int as n from public.news_articles where category = $1`, [name]);
    const n = cnt.rows[0].n;
    if (n > 0) {
      if (!to) return fail(res, 400, '该栏目下还有 ' + n + ' 篇新闻，请先指定要迁移到的栏目');
      if (to === name) return fail(res, 400, '迁移目标不能是栏目本身');
      await dbQuery(`update public.news_articles set category = $1, updated_at = now() where category = $2`, [to, name]);
    }
    await dbQuery(`delete from public.news_categories where id = $1`, [id]);
    await audit(req, 'news_category_delete', 'news_category', id, { name, moved_to: to || null });
    return ok(res, { message: '栏目已删除' + (n ? '，' + n + ' 篇新闻已迁移到「' + to + '」' : '') });
  } catch (e) {
    return fail(res, 500, '删除栏目失败：' + (e.message || e), { error: e.message });
  }
});

// 老库遗留分类（没有栏目记录）的删除：按名称迁移后即可消失
app.delete('/api/admin/news-categories', requireAuth, requireAdmin, async (req, res) => {
  try {
    const name = String(req.query.name || '').trim();
    const to = String(req.query.to || '').trim();
    if (!name) return fail(res, 400, '请提供栏目名称');
    if (!to) return fail(res, 400, '请指定要迁移到的栏目');
    if (to === name) return fail(res, 400, '迁移目标不能是栏目本身');
    const mv = await dbQuery(
      `update public.news_articles set category = $1, updated_at = now() where category = $2`, [to, name]
    );
    if (!mv.rowCount) return fail(res, 404, '该栏目下没有新闻');
    await audit(req, 'news_category_merge', 'news_category', null, { from: name, to });
    return ok(res, { moved: mv.rowCount, message: mv.rowCount + ' 篇新闻已迁移到「' + to + '」' });
  } catch (e) {
    return fail(res, 500, '迁移失败：' + (e.message || e), { error: e.message });
  }
});

// ---------- 活动中心（公开） ----------
app.get('/api/events', async (req, res) => {
  try {
    const mode = req.query.mode || 'upcoming';
    const q = req.query.q;
    const params = [];
    const wheres = [`e.is_published = true`];
    if (mode === 'upcoming') wheres.push(`(e.end_time >= now() or e.end_time is null)`);
    if (mode === 'past') wheres.push(`(e.end_time < now())`);
    if (q) { params.push(`%${q}%`); wheres.push(`(e.title ilike $${params.length} or e.summary ilike $${params.length})`); }
    const where = wheres.join(' and ');
    const order = mode === 'past' ? `e.start_time desc` : `e.start_time asc`;
    const r = await dbQuery(
      `select e.id, e.slug, e.title, e.summary, e.cover_url, e.category, e.location,
              e.start_time, e.end_time, e.signup_deadline, e.capacity,
              (select count(*) from public.event_registrations er where er.event_id = e.id) as registrations_count
       from public.events e
       where ${where}
       order by ${order}
       limit 100`,
      params
    );
    return ok(res, { items: r.rows });
  } catch (e) {
    return fail(res, 500, '获取活动列表失败', { error: e.message });
  }
});

app.get('/api/events/:id', async (req, res) => {
  try {
    const r = await dbQuery(
      `select e.*, (select count(*) from public.event_registrations er where er.event_id = e.id) as registrations_count
       from public.events e
       where (e.id::text = $1 or e.slug = $1) and e.is_published = true
       limit 1`,
      [req.params.id]
    );
    if (!r.rows[0]) return fail(res, 404, '活动不存在');
    return ok(res, { event: r.rows[0] });
  } catch (e) {
    return fail(res, 500, '获取活动详情失败', { error: e.message });
  }
});

app.post('/api/events/:id/register', async (req, res) => {
  try {
    const b = req.body || {};
    const name = String(b.name || '').trim();
    const phone = String(b.phone || '').trim();
    if (!name || !phone) return fail(res, 400, '姓名和手机号不能为空');
    const ev = await dbQuery(`select * from public.events where (id::text=$1 or slug=$1) and is_published=true limit 1`, [req.params.id]);
    if (!ev.rows[0]) return fail(res, 404, '活动不存在');
    const event = ev.rows[0];
    if (event.signup_deadline && new Date(event.signup_deadline) < new Date()) return fail(res, 400, '报名已截止');
    if (event.capacity) {
      const cnt = await dbQuery(`select count(*)::int as c from public.event_registrations where event_id::text=$1`, [event.id]);
      if (cnt.rows[0].c >= event.capacity) return fail(res, 400, '活动名额已满');
    }
    const me = getOptionalUser(req);
    const email = b.email || null;
    const remark = b.remark || null;
    const duplicate = await dbQuery(
      `select id from public.event_registrations where event_id::text=$1 and phone=$2 limit 1`,
      [event.id, phone]
    );
    const r = duplicate.rows[0]
      ? await dbQuery(
          `update public.event_registrations set name=$2, email=$3, remark=$4, updated_at=now()
           where id::text=$1 returning *`,
          [duplicate.rows[0].id, name, email, remark]
        )
      : await dbQuery(
          `insert into public.event_registrations (event_id, user_id, name, phone, email, remark, status)
           values ($1,$2,$3,$4,$5,$6,'registered')
           returning *`,
          [event.id, me?.user_id || null, name, phone, email, remark]
        );
    return ok(res, { registration: r.rows[0], message: '报名成功，期待与你在活动中相见' });
  } catch (e) {
    return fail(res, 500, `报名失败：${e.message}`, { error: e.message });
  }
});

// ---------- 活动中心（管理） ----------
app.get('/api/admin/events', requireAuth, requireAdmin, async (req, res) => {
  try {
    const page = parsePositiveInt(req.query.page, 1);
    const pageSize = Math.min(parsePositiveInt(req.query.pageSize, 20), 100);
    const r = await dbQuery(
      `select e.*, (select count(*) from public.event_registrations er where er.event_id = e.id) as registrations_count
       from public.events e
       order by e.start_time desc nulls last
       limit $1 offset $2`,
      [pageSize, (page - 1) * pageSize]
    );
    const count = await dbQuery(`select count(*)::int as total from public.events`);
    return ok(res, { total: count.rows[0].total, page, pageSize, items: r.rows });
  } catch (e) {
    return fail(res, 500, '获取活动列表失败', { error: e.message });
  }
});

app.post('/api/admin/events', requireAuth, requireAdmin, async (req, res) => {
  try {
    const b = req.body || {};
    const title = String(b.title || '').trim();
    if (!title) return fail(res, 400, '标题不能为空');
    const slug = String(b.slug || '').trim() || slugify(title);
    const r = await dbQuery(
      `insert into public.events
       (slug, title, summary, content, cover_url, category, location, start_time, end_time, signup_deadline, capacity, is_published, created_by)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
       returning *`,
      [slug, title, b.summary || null, b.content || null, b.cover_url || null, b.category || '校友活动', b.location || null, b.start_time || null, b.end_time || null, b.signup_deadline || null, b.capacity ? Number(b.capacity) : null, b.is_published !== false, req.user.admin_id]
    );
    await audit(req, 'event_create', 'event', r.rows[0].id, { title });
    return ok(res, { event: r.rows[0], message: '活动已创建' });
  } catch (e) {
    return fail(res, 500, '创建活动失败', { error: e.message });
  }
});

app.patch('/api/admin/events/:id', requireAuth, requireAdmin, async (req, res) => {
  try {
    const b = req.body || {};
    const title = String(b.title || '').trim();
    if (!title) return fail(res, 400, '标题不能为空');
    const r = await dbQuery(
      `update public.events set
        title=$1, summary=$2, content=$3, cover_url=$4, category=$5, location=$6,
        start_time=$7, end_time=$8, signup_deadline=$9, capacity=$10, is_published=$11, updated_at=now()
       where id=$12 returning *`,
      [title, b.summary || null, b.content || null, b.cover_url || null, b.category || '校友活动', b.location || null, b.start_time || null, b.end_time || null, b.signup_deadline || null, b.capacity ? Number(b.capacity) : null, b.is_published !== false, req.params.id]
    );
    if (!r.rows[0]) return fail(res, 404, '活动不存在');
    await audit(req, 'event_update', 'event', req.params.id, { title });
    return ok(res, { event: r.rows[0], message: '活动已更新' });
  } catch (e) {
    return fail(res, 500, '更新活动失败', { error: e.message });
  }
});

app.delete('/api/admin/events/:id', requireAuth, requireAdmin, async (req, res) => {
  try {
    const r = await dbQuery(`delete from public.events where id=$1 returning id`, [req.params.id]);
    if (!r.rows[0]) return fail(res, 404, '活动不存在');
    await audit(req, 'event_delete', 'event', req.params.id, {});
    return ok(res, { message: '活动已删除' });
  } catch (e) {
    return fail(res, 500, '删除活动失败', { error: e.message });
  }
});

app.get('/api/admin/events/:id/registrations', requireAuth, requireAdmin, async (req, res) => {
  try {
    const r = await dbQuery(
      `select er.*, e.title as event_title
       from public.event_registrations er
       join public.events e on e.id = er.event_id
       where er.event_id = $1
       order by er.created_at desc
       limit 1000`,
      [req.params.id]
    );
    return ok(res, { registrations: r.rows });
  } catch (e) {
    return fail(res, 500, '获取报名列表失败', { error: e.message });
  }
});

app.patch('/api/admin/event-registrations/:id', requireAuth, requireAdmin, async (req, res) => {
  try {
    const status = req.body.status;
    if (!['registered', 'cancelled', 'checked_in'].includes(status)) return fail(res, 400, '状态不正确');
    const r = await dbQuery(`update public.event_registrations set status=$1, updated_at=now() where id=$2 returning *`, [status, req.params.id]);
    if (!r.rows[0]) return fail(res, 404, '报名记录不存在');
    return ok(res, { registration: r.rows[0], message: '报名状态已更新' });
  } catch (e) {
    return fail(res, 500, '更新报名状态失败', { error: e.message });
  }
});

// ---------- 文件上传（学信网截图等，暂存数据库，正式接入 R2/S3 后替换） ----------
app.post('/api/uploads', async (req, res) => {
  try {
    const b = req.body || {};
    const data = String(b.data || '');
    if (!data) return fail(res, 400, '请选择文件');
    const base64 = data.replace(/^data:[^;]+;base64,/, '');
    const buf = Buffer.from(base64, 'base64');
    if (!buf.length) return fail(res, 400, '文件内容为空');
    if (buf.length > 5 * 1024 * 1024) return fail(res, 400, '文件不能超过 5MB');
    const mime = String(b.mime_type || '').toLowerCase();
    if (mime && !mime.startsWith('image/')) return fail(res, 400, '仅支持图片文件');
    const id = crypto.randomBytes(12).toString('hex');
    const me = getOptionalUser(req);
    await dbQuery(
      `insert into public.uploads (id, user_id, filename, mime_type, size_bytes, purpose, data)
       values ($1,$2,$3,$4,$5,$6,$7)`,
      [id, me?.user_id || null, String(b.filename || 'upload').slice(0, 255), mime || 'application/octet-stream', buf.length, String(b.purpose || 'other').slice(0, 40), base64]
    );
    return ok(res, { upload: { id, url: `/api/uploads/${id}`, mime_type: mime, size_bytes: buf.length } });
  } catch (e) {
    return fail(res, 500, '上传失败', { error: e.message });
  }
});

app.get('/api/uploads/:id', async (req, res) => {
  try {
    const r = await dbQuery(`select mime_type, data from public.uploads where id=$1 limit 1`, [req.params.id]);
    if (!r.rows[0]) return fail(res, 404, '文件不存在');
    res.set('Content-Type', r.rows[0].mime_type || 'application/octet-stream');
    res.set('Cache-Control', 'public, max-age=31536000, immutable');
    res.set('X-Content-Type-Options', 'nosniff');
    return res.send(Buffer.from(r.rows[0].data, 'base64'));
  } catch (e) {
    return fail(res, 500, '读取文件失败', { error: e.message });
  }
});

// 素材库：列出全部上传的图片（管理员）
app.get('/api/admin/uploads', requireAuth, requireAdmin, async (req, res) => {
  try {
    const r = await dbQuery(
      `select id, filename, mime_type, size_bytes, purpose, created_at
       from public.uploads order by created_at desc limit 300`
    );
    return ok(res, { items: r.rows });
  } catch (e) {
    return fail(res, 500, '获取素材列表失败', { error: e.message });
  }
});

// 删除素材（管理员）
app.delete('/api/uploads/:id', requireAuth, requireAdmin, async (req, res) => {
  try {
    const r = await dbQuery(`delete from public.uploads where id=$1 returning id`, [req.params.id]);
    if (!r.rows[0]) return fail(res, 404, '素材不存在');
    return ok(res, { message: '素材已删除' });
  } catch (e) {
    return fail(res, 500, '删除素材失败', { error: e.message });
  }
});

// ---------- 校友中心 ----------
app.get('/api/alumni/me', requireAuth, async (req, res) => {
  try {
    const userResult = await dbQuery(
      `select id, display_name, email, phone, role, status, card_number, created_at, last_login_at
       from public.app_users where id=$1 limit 1`,
      [req.user.user_id]
    );
    if (!userResult.rows[0]) return fail(res, 404, '用户不存在');
    const profileResult = await dbQuery(`select * from public.alumni_profiles where user_id=$1 limit 1`, [req.user.user_id]);
    const verifyResult = await dbQuery(
      `select id, applicant_type, name, phone, graduation_year, class_name, homeroom_teacher,
              university_graduated, chsi_proof_url, student_card_url, admission_notice_url, status, reject_reason, created_at
       from public.alumni_verifications
       where phone = $1
       order by created_at desc limit 5`,
      [userResult.rows[0].phone || '']
    );
    return ok(res, { user: userResult.rows[0], profile: profileResult.rows[0] || null, verifications: verifyResult.rows });
  } catch (e) {
    return fail(res, 500, '获取个人信息失败', { error: e.message });
  }
});

app.put('/api/alumni/me', requireAuth, async (req, res) => {
  try {
    const b = req.body || {};
    // 电子校友卡卡号同步（存于 app_users，登录时可用卡号匹配）
    if (b.card_number) {
      await dbQuery(
        `update public.app_users set card_number=$1, updated_at=now() where id=$2`,
        [String(b.card_number).slice(0, 40), req.user.user_id]
      ).catch(() => {});
    }
    // 基础资料同步（真实姓名/邮箱，供校友个人信息页修改）
    if (b.display_name) {
      await dbQuery(
        `update public.app_users set display_name=$1, email=coalesce($2, email), updated_at=now() where id=$3`,
        [String(b.display_name).slice(0, 40), b.email ? String(b.email).slice(0, 120) : null, req.user.user_id]
      ).catch(() => {});
    }
    const profile = await dbQuery(`select id from public.alumni_profiles where user_id=$1 limit 1`, [req.user.user_id]);
    if (!profile.rows[0]) return fail(res, 400, '请先完成校友认证');
    const r = await dbQuery(
      `update public.alumni_profiles set
        industry=$1, company=$2, position_title=$3, wechat=$4, bio=$5,
        avatar_url=$6, public_contact=$7,
        current_province=coalesce($8, current_province), current_city=coalesce($9, current_city),
        enrollment_year=coalesce($11, enrollment_year), graduation_year=coalesce($12, graduation_year),
        class_name=coalesce($13, class_name), homeroom_teacher=coalesce($14, homeroom_teacher),
        updated_at=now()
       where user_id=$10 returning *`,
      [b.industry || null, b.company || null, b.position_title || null, b.wechat || null, b.bio || null, b.avatar_url || null, b.public_contact === true, b.current_province || null, b.current_city || null, req.user.user_id, b.enrollment_year || null, b.graduation_year || null, b.class_name || null, b.homeroom_teacher || null]
    );
    return ok(res, { profile: r.rows[0], message: '资料已更新' });
  } catch (e) {
    return fail(res, 500, '更新资料失败', { error: e.message });
  }
});

// ---------- 用户收藏（真实持久化） ----------
app.get('/api/favorites', requireAuth, async (req, res) => {
  try {
    const r = await dbQuery(
      `select service_key from public.favorites where user_id=$1 order by created_at desc`,
      [req.user.user_id]
    );
    return ok(res, { favorites: r.rows.map((x) => x.service_key) });
  } catch (e) {
    return fail(res, 500, '获取收藏失败', { error: e.message });
  }
});

app.post('/api/favorites', requireAuth, async (req, res) => {
  try {
    const key = String(req.body?.service_key || '').trim();
    if (!key) return fail(res, 400, '缺少服务标识');
    await dbQuery(
      `insert into public.favorites (user_id, service_key) values ($1,$2)
       on conflict (user_id, service_key) do nothing`,
      [req.user.user_id, key]
    );
    return ok(res, { message: '已收藏', favorite: true });
  } catch (e) {
    return fail(res, 500, '收藏失败', { error: e.message });
  }
});

app.delete('/api/favorites/:service_key', requireAuth, async (req, res) => {
  try {
    const key = String(req.params.service_key || '').trim();
    await dbQuery(`delete from public.favorites where user_id=$1 and service_key=$2`, [req.user.user_id, key]);
    return ok(res, { message: '已取消收藏', favorite: false });
  } catch (e) {
    return fail(res, 500, '取消收藏失败', { error: e.message });
  }
});

// ---------- 数据统计与导出 ----------
app.get('/api/admin/stats', requireAuth, requireAdmin, async (req, res) => {
  try {
    const [users, alumni, verifications, news, events, registrations] = await Promise.all([
      dbQuery(`select count(*)::int as total from public.app_users`),
      dbQuery(`select count(*)::int as total from public.app_users where role='alumni'`),
      dbQuery(`select status, count(*)::int as total from public.alumni_verifications group by status`),
      dbQuery(`select count(*)::int as total from public.news_articles`),
      dbQuery(`select count(*)::int as total from public.events`),
      dbQuery(`select count(*)::int as total from public.event_registrations`)
    ]);
    const byStatus = {};
    verifications.rows.forEach((row) => { byStatus[row.status] = row.total; });
    return ok(res, {
      stats: {
        users: users.rows[0].total,
        alumni: alumni.rows[0].total,
        news: news.rows[0].total,
        events: events.rows[0].total,
        registrations: registrations.rows[0].total,
        verifications: byStatus
      }
    });
  } catch (e) {
    return fail(res, 500, '获取统计数据失败', { error: e.message });
  }
});

app.get('/api/admin/alumni', requireAuth, requireAdmin, async (req, res) => {
  try {
    const page = parsePositiveInt(req.query.page, 1);
    const pageSize = Math.min(parsePositiveInt(req.query.pageSize, 20), 100);
    const q = req.query.q;
    const params = [];
    const wheres = [`p.status = 'active'`];
    if (q) { params.push(`%${q}%`); wheres.push(`(p.name ilike $${params.length} or p.company ilike $${params.length} or p.phone ilike $${params.length})`); }
    const where = wheres.length ? 'where ' + wheres.join(' and ') : '';
    const count = await dbQuery(`select count(*)::int as total from public.alumni_profiles p ${where}`, params);
    const offset = (page - 1) * pageSize;
    const r = await dbQuery(
      `select p.*, coalesce(u1.email, u2.email) as email, u1.status as user_status, u1.created_at as user_created_at
       from public.alumni_profiles p
       left join public.app_users u1 on u1.id = p.user_id
       left join public.app_users u2 on u2.phone = p.phone and u2.email is not null
       ${where}
       order by p.id desc
       limit $${params.length + 1} offset $${params.length + 2}`,
      [...params, pageSize, offset]
    );
    return ok(res, { total: count.rows[0].total, page, pageSize, items: r.rows });
  } catch (e) {
    return fail(res, 500, '获取校友列表失败', { error: e.message });
  }
});

app.get('/api/admin/alumni/export', requireAuth, requireAdmin, async (req, res) => {
  try {
    const r = await dbQuery(
      `select p.name, p.phone, p.graduation_year, p.class_name, p.province, p.city, p.county,
              p.current_province, p.current_city, p.industry, p.company, p.position_title,
              p.public_contact, p.created_at
       from public.alumni_profiles p
       order by p.graduation_year desc nulls last, p.name asc`
    );
    const csvEscape = (value) => {
      const s = value === null || value === undefined ? '' : String(value);
      return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    const headers = ['姓名', '手机号', '毕业届别', '班级', '生源地省', '生源地市', '生源地县', '现居省', '现居市', '行业', '单位', '职务', '公开电话', '入库时间'];
    const rows = r.rows.map((row) => [
      row.name, row.phone, row.graduation_year, row.class_name, row.province, row.city, row.county,
      row.current_province, row.current_city, row.industry, row.company, row.position_title,
      row.public_contact ? '是' : '否', row.created_at ? new Date(row.created_at).toLocaleString('zh-CN') : ''
    ]);
    const csv = '\ufeff' + [headers, ...rows].map((line) => line.map(csvEscape).join(',')).join('\r\n');
    res.set('Content-Type', 'text/csv; charset=utf-8');
    res.set('Content-Disposition', `attachment; filename="alumni-${new Date().toISOString().slice(0, 10)}.csv"`);
    return res.send(csv);
  } catch (e) {
    return fail(res, 500, '导出通讯录失败', { error: e.message });
  }
});


app.get('/api/admin/news/:id', requireAuth, requireAdmin, async (req, res) => {
  try {
    const r = await dbQuery(`select * from public.news_articles where id=$1 limit 1`, [req.params.id]);
    if (!r.rows[0]) return fail(res, 404, '新闻不存在');
    return ok(res, { article: r.rows[0] });
  } catch (e) {
    return fail(res, 500, '获取新闻失败', { error: e.message });
  }
});

app.get('/api/admin/events/:id', requireAuth, requireAdmin, async (req, res) => {
  try {
    const r = await dbQuery(
      `select e.*, (select count(*) from public.event_registrations er where er.event_id = e.id) as registrations_count
       from public.events e
       where e.id::text = $1
       limit 1`,
      [req.params.id]
    );
    if (!r.rows[0]) return fail(res, 404, '活动不存在');
    return ok(res, { event: r.rows[0] });
  } catch (e) {
    return fail(res, 500, '获取活动失败', { error: e.message });
  }
});
// ==================== 用户管理 / 校友导入 / 微信登录（V1 追加） ====================

const WECHAT_APPID = process.env.WECHAT_APPID || '';
const WECHAT_SECRET = process.env.WECHAT_SECRET || '';
const WECHAT_LOGIN_REDIRECT = (process.env.WECHAT_LOGIN_REDIRECT || `${PUBLIC_SITE_URL}/account.html`).replace(/\/$/, '');

async function ensureUserTableExtras() {
  if (!pool) return;
  await dbQuery(`alter table public.app_users add column if not exists wechat_openid text`);
  await dbQuery(`alter table public.app_users add column if not exists card_number text`).catch(() => {});
  await dbQuery(`create unique index if not exists idx_app_users_wechat_openid on public.app_users(wechat_openid) where wechat_openid is not null`);
  await dbQuery(`create index if not exists idx_app_users_card_number on public.app_users(card_number) where card_number is not null`).catch(() => {});
  await dbQuery(`alter table public.app_users add column if not exists enabled_l1 boolean default false`).catch(() => {});
  await dbQuery(`alter table public.app_users add column if not exists enabled_l2 boolean default false`).catch(() => {});
  await dbQuery(`alter table public.app_users add column if not exists l1_locked_until timestamptz`).catch(() => {});
  await dbQuery(`alter table public.app_users add column if not exists l2_locked boolean default false`).catch(() => {});
  await dbQuery(`alter table public.app_users add column if not exists l1_fail_count integer default 0`).catch(() => {});
  await dbQuery(`alter table public.app_users add column if not exists l2_fail_count integer default 0`).catch(() => {});
}

async function ensureAdminSecurityTables() {
  if (!pool) return;
  await dbQuery(`alter table public.admin_accounts add column if not exists login_fail_count integer default 0`).catch(() => {});
  await dbQuery(`alter table public.admin_accounts add column if not exists locked_until timestamptz`).catch(() => {});
  await dbQuery(`alter table public.admin_accounts add column if not exists must_change_password boolean default false`).catch(() => {});
  await dbQuery(`alter table public.admin_accounts add column if not exists pwd_changed_at timestamptz`).catch(() => {});
  await dbQuery(`alter table public.admin_accounts add column if not exists mfa_secret text`).catch(() => {});
  await dbQuery(`alter table public.admin_accounts add column if not exists mfa_enabled boolean default false`).catch(() => {});
  await dbQuery(`create table if not exists public.admin_password_history (
    id bigserial primary key,
    admin_id bigint not null,
    password_hash text not null,
    created_at timestamptz default now()
  )`);
  await dbQuery(`create index if not exists idx_admin_pwd_history on public.admin_password_history(admin_id, created_at desc)`);
  await dbQuery(`create table if not exists public.admin_login_logs (
    id bigserial primary key,
    admin_id bigint,
    username text,
    result text,
    fail_reason text,
    ip_address text,
    user_agent text,
    created_at timestamptz default now()
  )`);
  await dbQuery(`create index if not exists idx_admin_login_logs on public.admin_login_logs(admin_id, created_at desc)`);
}

async function ensureResetTables() {
  if (!pool) return;
  await dbQuery(`create table if not exists public.user_security_answers (
    id bigserial primary key,
    user_id bigint not null references public.app_users(id) on delete cascade,
    question_id text not null,
    question_text text not null,
    answer_hash text not null,
    created_at timestamptz default now(),
    unique (user_id, question_id)
  )`);
  await dbQuery(`create table if not exists public.recovery_codes (
    id bigserial primary key,
    user_id bigint not null references public.app_users(id) on delete cascade,
    code_hash text not null,
    status integer default 0,
    used_at timestamptz,
    created_at timestamptz default now()
  )`);
  await dbQuery(`create index if not exists idx_recovery_codes_user on public.recovery_codes(user_id)`);
  await dbQuery(`create table if not exists public.reset_tickets (
    id bigserial primary key,
    ticket_no text unique,
    user_id bigint not null references public.app_users(id) on delete cascade,
    info jsonb default '{}',
    status text default 'pending',
    reviewer_id bigint,
    reject_reason text,
    reset_code text,
    reset_token text,
    token_expire timestamptz,
    created_at timestamptz default now(),
    reviewed_at timestamptz,
    reset_at timestamptz
  )`);
  await dbQuery(`create index if not exists idx_reset_tickets_user on public.reset_tickets(user_id)`);
  await dbQuery(`create table if not exists public.reset_logs (
    id bigserial primary key,
    user_id bigint,
    action text,
    result text,
    detail jsonb default '{}',
    ip_address text,
    created_at timestamptz default now()
  )`);
  await dbQuery(`create table if not exists public.system_settings (
    key text primary key,
    value text,
    updated_at timestamptz default now()
  )`);
}

// 校友主题安全问题库（适配校友场景）
const SECURITY_QUESTIONS = [
  { id: 'q1', text: '您高中班主任的姓氏是什么？' },
  { id: 'q2', text: '您毕业的届别是哪一年（如 2006）？' },
  { id: 'q3', text: '您就读高中的班级是几班？' },
  { id: 'q4', text: '您初中的校名是什么？' },
  { id: 'q5', text: '您第一只宠物的名字是什么？' },
  { id: 'q6', text: '您父亲的出生城市是哪里？' },
  { id: 'q7', text: '您最好的童年朋友叫什么？' },
  { id: 'q8', text: '您最喜欢的老师的全名是什么？' },
  { id: 'q9', text: '您最要好的同桌叫什么？' },
  { id: 'q10', text: '您祖父的职业是什么？' }
];

function genRecoveryCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const part = () => Array.from({ length: 4 }, () => chars[Math.floor(Math.random() * chars.length)]).join('');
  return `${part()}-${part()}`;
}

// ---------- 用户管理 ----------
app.get('/api/admin/users', requireAuth, requireAdmin, async (req, res) => {
  try {
    const page = parsePositiveInt(req.query.page, 1);
    const pageSize = Math.min(parsePositiveInt(req.query.pageSize, 20), 100);
    const q = req.query.q;
    const params = [];
    const wheres = [];
    if (q) {
      params.push(`%${q}%`);
      wheres.push(`(u.display_name ilike $${params.length} or u.phone ilike $${params.length} or u.email ilike $${params.length})`);
    }
    const where = wheres.length ? 'where ' + wheres.join(' and ') : '';
    const count = await dbQuery(`select count(*)::int as total from public.app_users u ${where}`, params);
    const offset = (page - 1) * pageSize;
    const r = await dbQuery(
      `select u.id, u.display_name, u.email, u.phone, u.role, u.status, u.created_at, u.last_login_at, u.wechat_openid,
              (u.password_hash is not null) as has_password,
              a.admin_level, a.status as admin_status,
              p.graduation_year, p.class_name,
              (select v.status from public.alumni_verifications v where v.phone = u.phone order by v.created_at desc limit 1) as verification_status
       from public.app_users u
       left join public.admin_accounts a on a.user_id = u.id
       left join public.alumni_profiles p on p.user_id = u.id
       ${where}
       order by u.id desc
       limit $${params.length + 1} offset $${params.length + 2}`,
      [...params, pageSize, offset]
    );
    return ok(res, { total: count.rows[0].total, page, pageSize, items: r.rows });
  } catch (e) {
    return fail(res, 500, '获取用户列表失败', { error: e.message });
  }
});

app.patch('/api/admin/users/:id', requireAuth, requireAdmin, async (req, res) => {
  try {
    const { id } = req.params;
    const b = req.body || {};
    const allowedRoles = ['pending_alumni', 'alumni', 'admin'];
    const allowedStatus = ['pending', 'active', 'disabled'];
    if (b.role && !allowedRoles.includes(b.role)) return fail(res, 400, '用户角色不正确');
    if (b.status && !allowedStatus.includes(b.status)) return fail(res, 400, '用户状态不正确');

    const current = await dbQuery(`select * from public.app_users where id=$1 limit 1`, [id]);
    if (!current.rows[0]) return fail(res, 404, '用户不存在');
    if (current.rows[0].phone === 'ROOT_ADMIN') return fail(res, 403, '不能修改主管理员账号');

    const r = await dbQuery(
      `update public.app_users set role=coalesce($1, role), status=coalesce($2, status), updated_at=now()
       where id=$3 returning id, display_name, role, status`,
      [b.role || null, b.status || null, id]
    );
    // 「取消认证」时同步删除校友档案，保证不再出现在名录/搜索/地图
    if (b.role === 'pending_alumni') {
      await dbQuery(`delete from public.alumni_profiles where user_id=$1`, [id]).catch(() => {});
    }
    clearUserAuthCache([Number(id)]);
    await audit(req, 'user_update', 'app_user', id, { role: b.role, status: b.status });
    return ok(res, { user: r.rows[0], message: '用户信息已更新' });
  } catch (e) {
    return fail(res, 500, '更新用户失败', { error: e.message });
  }
});

// 管理员删除用户（级联清理校友档案/邮箱账户/邮件/联系人/认证记录）
app.delete('/api/admin/users/:id', requireAuth, requireAdmin, async (req, res) => {
  try {
    const { id } = req.params;
    const current = await dbQuery(`select * from public.app_users where id=$1 limit 1`, [id]);
    if (!current.rows[0]) return fail(res, 404, '用户不存在');
    if (current.rows[0].phone === 'ROOT_ADMIN') return fail(res, 403, '不能删除主管理员账号');
    await dbQuery(`delete from public.alumni_mail_contacts where owner_user_id=$1`, [id]).catch(() => {});
    await dbQuery(`delete from public.alumni_mail_recipients where user_id=$1`, [id]).catch(() => {});
    await dbQuery(`delete from public.alumni_mail_recipients where mail_id in (select id from public.alumni_mails where sender_user_id=$1)`, [id]).catch(() => {});
    await dbQuery(`delete from public.alumni_mails where sender_user_id=$1`, [id]).catch(() => {});
    await dbQuery(`delete from public.alumni_mail_accounts where user_id=$1`, [id]).catch(() => {});
    await dbQuery(`delete from public.alumni_profiles where user_id=$1`, [id]).catch(() => {});
    await dbQuery(`delete from public.alumni_verifications where user_id=$1 or phone=(select phone from public.app_users where id=$1)`, [id]).catch(() => {});
    await dbQuery(`delete from public.app_users where id=$1`, [id]).catch(() => {});
    await audit(req, 'user_delete', 'app_user', id, {});
    return ok(res, { message: '用户已删除' });
  } catch (e) {
    return fail(res, 500, '删除用户失败', { error: e.message });
  }
});

app.post('/api/admin/users/:id/reset-password', requireAuth, requireAdmin, async (req, res) => {
  try {
    const { id } = req.params;
    const current = await dbQuery(`select * from public.app_users where id=$1 limit 1`, [id]);
    if (!current.rows[0]) return fail(res, 404, '用户不存在');
    if (current.rows[0].phone === 'ROOT_ADMIN') return fail(res, 403, '主管理员请通过环境变量修改密码');
    const newPassword = String(req.body?.password || '').trim() || makeAdminTempPassword();
    try { requireAdminPassword(newPassword, ''); } catch (e) {
      if (req.body?.password) return fail(res, 400, e.message);
    }
    const hash = await bcrypt.hash(newPassword, 10);
    const uInfo = current.rows[0];
    await dbQuery(
      `update public.app_users set password_hash=$1, updated_at=now()
       where id=$2
          or (email is not null and lower(email)=lower($3))
          or (phone is not null and phone=$4)`,
      [hash, id, uInfo.email || '', uInfo.phone || null]
    );
    // 管理员账号：标记强制改密 + 记录
    await dbQuery(
      `update public.admin_accounts set must_change_password=true, mfa_enabled=false, pwd_changed_at=null, updated_at=now()
       where user_id=$1`,
      [id]
    ).catch(() => {});
    await dbQuery(
      `insert into public.notifications (user_id, title, content, link)
       values ($1,'管理员密码已重置','超级管理员已重置您的后台密码，请使用临时密码登录并在登录后立即修改密码。','admin/')`,
      [id]
    ).catch(() => {});
    await audit(req, 'user_reset_password', 'app_user', id, {});
    return ok(res, { message: '密码已重置并标记为需修改', temp_password: newPassword });
  } catch (e) {
    return fail(res, 500, '重置密码失败', { error: e.message });
  }
});

// 密码策略 / 登录日志（后台）
app.get('/api/admin/config/password', requireAuth, requireAdmin, async (req, res) => {
  return ok(res, { config: await getAdminSecurityConfig() });
});

app.put('/api/admin/config/password', requireAuth, requireSuperAdmin, async (req, res) => {
  try {
    const b = req.body || {};
    const value = JSON.stringify({
      min_length: Number(b.min_length) || 12,
      history_count: Number(b.history_count) || 5,
      login_fail_threshold: Number(b.login_fail_threshold) || 5,
      lock_minutes: Number(b.lock_minutes) || 30,
      session_minutes: Number(b.session_minutes) || 30,
      pwd_expire_days: Number(b.pwd_expire_days) || 90,
      mfa_force_super: b.mfa_force_super === true
    });
    await dbQuery(
      `insert into public.system_settings (key, value, updated_at) values ('admin_security_config',$1,now())
       on conflict (key) do update set value=excluded.value, updated_at=now()`,
      [value]
    );
    return ok(res, { message: '安全配置已保存' });
  } catch (e) {
    return fail(res, 500, '保存配置失败', { error: e.message });
  }
});

app.get('/api/admin/logs/login', requireAuth, requireAdmin, async (req, res) => {
  try {
    const r = await dbQuery(
      `select l.*, u.display_name from public.admin_login_logs l
       left join public.admin_accounts a on a.id = l.admin_id
       left join public.app_users u on u.id = a.user_id
       order by l.created_at desc limit 200`
    );
    return ok(res, { items: r.rows });
  } catch (e) {
    return fail(res, 500, '获取登录日志失败', { error: e.message });
  }
});

// ---------- 校友数据导入（CSV，Excel 另存为 CSV 即可） ----------
function parseCsvLine(line) {
  const cells = [];
  let current = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"') {
        if (line[i + 1] === '"') { current += '"'; i++; } else { inQuotes = false; }
      } else { current += ch; }
    } else {
      if (ch === '"') { inQuotes = true; }
      else if (ch === ',') { cells.push(current.trim()); current = ''; }
      else { current += ch; }
    }
  }
  cells.push(current.trim());
  return cells;
}

app.post('/api/admin/alumni/import', requireAuth, requireAdmin, async (req, res) => {
  try {
    const csv = String(req.body?.csv || '').replace(/^\ufeff/, '').trim();
    if (!csv) return fail(res, 400, '请提供 CSV 内容');
    const lines = csv.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    if (lines.length < 2) return fail(res, 400, 'CSV 至少需要表头和一行数据');

    const headers = parseCsvLine(lines[0]);
    const map = {};
    headers.forEach((header, i) => {
      const key = String(header || '').toLowerCase();
      if (key.includes('姓名') || key === 'name') map.name = i;
      if (key.includes('手机') || key.includes('电话') || key === 'phone') map.phone = i;
      if (key.includes('届') || key.includes('毕业年份') || key.includes('年份')) map.graduation_year = i;
      if (key.includes('班级') || key === 'class') map.class_name = i;
      if (key.includes('行业')) map.industry = i;
      if (key.includes('单位') || key.includes('公司')) map.company = i;
      if (key.includes('职务')) map.position_title = i;
      if (key.includes('现居') || key.includes('所在城市')) map.current_city = i;
    });
    if (map.name === undefined || map.phone === undefined) return fail(res, 400, 'CSV 表头需包含「姓名」和「手机号」两列');

    let imported = 0;
    let skipped = 0;
    const errors = [];
    for (let idx = 1; idx < lines.length; idx++) {
      const cells = parseCsvLine(lines[idx]);
      const name = String(cells[map.name] || '').trim();
      const phone = String(cells[map.phone] || '').trim();
      if (!name || !phone) { skipped++; continue; }
      try {
        const u = await dbQuery(
          `insert into public.app_users (phone, display_name, role, status, is_phone_verified)
           values ($1,$2,'alumni','active',true)
           on conflict (phone) do update set display_name=excluded.display_name, role='alumni', status='active', updated_at=now()
           returning id`,
          [phone, name]
        );
        const userId = u.rows[0].id;
        await dbQuery(
          `insert into public.alumni_profiles
           (user_id, name, phone, graduation_year, class_name, industry, company, position_title, current_city, status)
           values ($1,$2,$3,$4,$5,$6,$7,$8,$9,'active')
           on conflict (user_id) do update set
            name=excluded.name, phone=excluded.phone, graduation_year=excluded.graduation_year, class_name=excluded.class_name,
            industry=excluded.industry, company=excluded.company, position_title=excluded.position_title,
            current_city=excluded.current_city, status='active', updated_at=now()`,
          [userId, name, phone, cells[map.graduation_year] || null, cells[map.class_name] || null, cells[map.industry] || null, cells[map.company] || null, cells[map.position_title] || null, cells[map.current_city] || null]
        );
        imported++;
      } catch (e) {
        skipped++;
        if (errors.length < 10) errors.push(`第 ${idx + 1} 行：${e.message}`);
      }
    }
    await audit(req, 'alumni_import', 'alumni_profile', null, { imported, skipped });
    return ok(res, { imported, skipped, errors, message: `导入完成：成功 ${imported} 条，跳过 ${skipped} 条` });
  } catch (e) {
    return fail(res, 500, '导入失败', { error: e.message });
  }
});

// ---------- 微信登录 ----------
app.get('/api/auth/wechat/config', (req, res) => {
  const enabled = Boolean(WECHAT_APPID && WECHAT_SECRET);
  return ok(res, {
    enabled,
    appid: WECHAT_APPID || '',
    authorize_url: enabled
      ? `https://open.weixin.qq.com/connect/qrconnect?appid=${encodeURIComponent(WECHAT_APPID)}&redirect_uri=${encodeURIComponent(WECHAT_LOGIN_REDIRECT)}&response_type=code&scope=snsapi_login#wechat_redirect`
      : ''
  });
});

app.post('/api/auth/wechat/login', async (req, res) => {
  try {
    const code = String(req.body?.code || '').trim();
    if (!code) return fail(res, 400, '缺少微信授权码');
    if (!WECHAT_APPID || !WECHAT_SECRET) return fail(res, 400, '微信登录尚未配置（缺少 WECHAT_APPID / WECHAT_SECRET 环境变量）');

    const tokenUrl = `https://api.weixin.qq.com/sns/oauth2/access_token?appid=${encodeURIComponent(WECHAT_APPID)}&secret=${encodeURIComponent(WECHAT_SECRET)}&code=${encodeURIComponent(code)}&grant_type=authorization_code`;
    const wxResponse = await fetch(tokenUrl);
    const wx = await wxResponse.json();
    if (!wx.openid) return fail(res, 401, '微信授权失败：' + (wx.errmsg || '未知错误'));

    const found = await dbQuery(
      `select id as user_id, display_name, email, phone, role, status, wechat_openid
       from public.app_users
       where wechat_openid = $1
       limit 1`,
      [wx.openid]
    );
    let user = found.rows[0];
    if (!user) {
      const created = await dbQuery(
        `insert into public.app_users (display_name, role, status, wechat_openid, is_phone_verified)
         values ($1,'pending_alumni','pending',$2,false)
         returning id as user_id, display_name, email, phone, role, status, wechat_openid`,
        ['微信用户', wx.openid]
      );
      user = created.rows[0];
    }
    if (user.status === 'disabled') return fail(res, 403, '账号已禁用');

    const token = signToken({ ...user, admin_id: null, admin_level: null });
    await dbQuery(`update public.app_users set last_login_at=now(), updated_at=now() where id=$1`, [user.user_id]).catch(() => {});
    return ok(res, { token, user: { name: user.display_name, email: user.email, phone: user.phone, role: user.role, status: user.status }, message: '微信登录成功' });
  } catch (e) {
    return fail(res, 500, '微信登录失败', { error: e.message });
  }
});

// ==================== 密码重置 / 修改密码（V1 追加） ====================

async function ensurePasswordResetTable() {
  if (!pool) return;
  await dbQuery(`create table if not exists public.password_resets (
    id bigserial primary key,
    user_id bigint not null references public.app_users(id) on delete cascade,
    token_hash text not null,
    expires_at timestamptz not null,
    used boolean default false,
    created_at timestamptz default now(),
    updated_at timestamptz default now()
  )`);
}

// 忘记密码：仅限已通过认证的校友。生成重置二维码（邀请码），扫码获取邀请码后填写并设置新密码
app.post('/api/auth/forgot-password', async (req, res) => {
  try {
    const email = normalizeEmail(req.body?.email);
    if (!email || !email.includes('@')) return fail(res, 400, '请输入有效邮箱');
    const r = await dbQuery(`select id, role, status from public.app_users where email=$1 limit 1`, [email]);
    const user = r.rows[0];
    if (!user) return fail(res, 404, '该邮箱未注册，请先注册账号');
    if (!['alumni', 'admin', 'super_admin'].includes(user.role) || user.status !== 'active') {
      return fail(res, 403, '该账号尚未完成校友认证，无法自助重置密码，请联系管理员处理');
    }
    await dbQuery(`delete from public.password_resets where user_id=$1 and used=false and expires_at < now()`, [user.id]).catch(() => {});
    const codeChars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    let code = '';
    for (let i = 0; i < 8; i++) code += codeChars[Math.floor(Math.random() * codeChars.length)];
    const token = code;
    const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
    await dbQuery(
      `insert into public.password_resets (user_id, token_hash, expires_at)
       values ($1,$2, now() + interval '30 minutes')`,
      [user.id, tokenHash]
    );
    return ok(res, {
      reset_code: code,
      qr_image_url: `https://api.qrserver.com/v1/create-qr-code/?size=320x320&data=${encodeURIComponent(code)}`,
      message: '已生成重置二维码：请用手机扫码查看「邀请码」，填写邀请码与新密码即可重置（30 分钟内有效）'
    });
  } catch (e) {
    return fail(res, 500, '生成重置码失败', { error: e.message });
  }
});

// 使用重置码设置新密码
app.post('/api/auth/reset-password', async (req, res) => {
  try {
    const email = normalizeEmail(req.body?.email);
    const token = String(req.body?.token || '').trim();
    const customPassword = String(req.body?.password || '').trim();
    if (!email || !token) return fail(res, 400, '邮箱与激活码不能为空');
    const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
    const r = await dbQuery(
      `select pr.id, pr.expires_at, u.id as user_id
       from public.password_resets pr
       join public.app_users u on u.id = pr.user_id
       where lower(u.email) = lower($1) and pr.token_hash = $2 and pr.used = false
       order by pr.created_at desc
       limit 1`,
      [email, tokenHash]
    );
    const row = r.rows[0];
    if (!row) return fail(res, 400, '激活码无效或已使用');
    if (new Date(row.expires_at) < new Date()) return fail(res, 400, '激活码已过期，请重新获取');
    const finalPassword = customPassword.length >= 8 ? customPassword : makeRandomPassword();
    const hash = await bcrypt.hash(finalPassword, 10);
    const userInfo = await dbQuery(`select email, phone from public.app_users where id=$1 limit 1`, [row.user_id]);
    // 同步到同一人的所有账号行（邮箱行 + 手机号行），保证用邮箱或手机号都能登录
    await dbQuery(
      `update public.app_users set password_hash=$1, updated_at=now()
       where id=$2
          or (email is not null and lower(email)=lower($3))
          or (phone is not null and phone=$4)`,
      [hash, row.user_id, userInfo.rows[0]?.email || email, userInfo.rows[0]?.phone || null]
    );
    await dbQuery(`update public.password_resets set used=true, updated_at=now() where id=$1`, [row.id]);
    return ok(res, { default_password: finalPassword, message: '激活成功！请用「邮箱 + 默认密码」登录，登录后可在个人中心修改密码。' });
  } catch (e) {
    return fail(res, 500, '激活失败', { error: e.message });
  }
});

// 已登录用户自助修改密码（校友/管理员通用）
app.post('/api/auth/change-password', requireAuth, async (req, res) => {
  try {
    const oldPassword = String(req.body?.old_password || '');
    const password = requireStrongPassword(req.body?.password);
    const r = await dbQuery(`select password_hash from public.app_users where id=$1 limit 1`, [req.user.user_id]);
    const user = r.rows[0];
    if (!user) return fail(res, 404, '用户不存在');
    if (user.password_hash) {
      const matched = await bcrypt.compare(oldPassword, user.password_hash);
      if (!matched) return fail(res, 401, '原密码不正确');
    }
    const hash = await bcrypt.hash(password, 10);
    const userInfo = await dbQuery(`select email, phone from public.app_users where id=$1 limit 1`, [req.user.user_id]);
    // 修改密码同样同步到同一人的所有账号行
    await dbQuery(
      `update public.app_users set password_hash=$1, updated_at=now()
       where id=$2
          or (email is not null and lower(email)=lower($3))
          or (phone is not null and phone=$4)`,
      [hash, req.user.user_id, userInfo.rows[0]?.email || '', userInfo.rows[0]?.phone || null]
    );
    await audit(req, 'user_change_password', 'app_user', req.user.user_id, {});
    return ok(res, { message: '密码已修改，下次登录请使用新密码' });
  } catch (e) {
    return fail(res, 500, '修改密码失败', { error: e.message });
  }
});

// ==================== 第二阶段：验证码登录 / 论坛 / 招聘 / 捐赠 / 通知 / 地图 / 签到 ====================

async function ensurePhase2Tables() {
  if (!pool) return;
  await dbQuery(`create table if not exists public.login_codes (
    id bigserial primary key,
    email text not null,
    code_hash text not null,
    purpose text default 'login',
    expires_at timestamptz not null,
    used boolean default false,
    created_at timestamptz default now()
  )`);
  await dbQuery(`create index if not exists idx_login_codes_email on public.login_codes (email)`);
  await dbQuery(`create table if not exists public.forum_categories (
    id bigserial primary key,
    name text not null,
    description text,
    sort_order integer default 0,
    is_active boolean default true,
    created_at timestamptz default now()
  )`);
  await dbQuery(`create table if not exists public.forum_posts (
    id bigserial primary key,
    category_id bigint references public.forum_categories(id) on delete set null,
    user_id bigint references public.app_users(id) on delete set null,
    author_name text,
    title text not null,
    content text not null,
    view_count integer default 0,
    reply_count integer default 0,
    is_pinned boolean default false,
    is_locked boolean default false,
    status text default 'published',
    created_at timestamptz default now(),
    updated_at timestamptz default now()
  )`);
  await dbQuery(`create table if not exists public.forum_replies (
    id bigserial primary key,
    post_id bigint not null references public.forum_posts(id) on delete cascade,
    user_id bigint references public.app_users(id) on delete set null,
    author_name text,
    content text not null,
    created_at timestamptz default now()
  )`);
  await dbQuery(`create table if not exists public.jobs (
    id bigserial primary key,
    company text not null,
    title text not null,
    location text,
    type text default '全职',
    salary text,
    description text,
    requirements text,
    contact text,
    is_published boolean default true,
    created_by bigint,
    created_at timestamptz default now(),
    updated_at timestamptz default now()
  )`);
  await dbQuery(`create table if not exists public.job_applications (
    id bigserial primary key,
    job_id bigint not null references public.jobs(id) on delete cascade,
    user_id bigint references public.app_users(id) on delete set null,
    name text not null,
    phone text,
    email text,
    resume_url text,
    note text,
    status text default 'submitted',
    created_at timestamptz default now()
  )`);
  await dbQuery(`create table if not exists public.donations (
    id bigserial primary key,
    user_id bigint references public.app_users(id) on delete set null,
    donor_name text not null,
    amount numeric(12,2) not null,
    purpose text default '校友基金',
    message text,
    payment_method text default '线下转账',
    payment_ref text,
    status text default 'pending',
    created_at timestamptz default now(),
    updated_at timestamptz default now()
  )`);
  await dbQuery(`create table if not exists public.notifications (
    id bigserial primary key,
    user_id bigint references public.app_users(id) on delete cascade,
    title text not null,
    content text,
    link text,
    is_read boolean default false,
    created_at timestamptz default now()
  )`);
  await dbQuery(`create index if not exists idx_notifications_user on public.notifications (user_id, is_read)`);
  await dbQuery(`create table if not exists public.map_points (
    id bigserial primary key,
    name text not null,
    province text,
    city text,
    longitude text,
    latitude text,
    category text default '联络站',
    description text,
    is_active boolean default true,
    created_by bigint,
    created_at timestamptz default now(),
    updated_at timestamptz default now()
  )`);
}

// ---------- 邮箱验证码登录 ----------
app.post('/api/auth/send-login-code', async (req, res) => {
  try {
    const identifier = normalizeEmail(req.body?.email || req.body?.account || '');
    if (!identifier) return fail(res, 400, '请输入邮箱或手机号');
    const isPhone = /^\d{6,}$/.test(identifier);
    if (!isPhone && !identifier.includes('@')) return fail(res, 400, '请输入有效的邮箱或手机号');
    const r = isPhone
      ? await dbQuery(`select id, phone from public.app_users where phone=$1 limit 1`, [identifier])
      : await dbQuery(`select id, phone from public.app_users where lower(email)=lower($1) limit 1`, [identifier]);
    if (!r.rows[0]) return fail(res, 404, '该账号未注册，请先在「注册」页完成注册认证');
    const code = String(crypto.randomInt(100000, 999999));
    const codeHash = crypto.createHash('sha256').update(code).digest('hex');
    const recent = await dbQuery(
      `select id from public.login_codes where email=$1 and used=false and created_at > now() - interval '60 seconds' limit 1`,
      [identifier]
    ).catch(() => ({ rows: [] }));
    if (recent.rows[0]) return fail(res, 429, '验证码刚刚已发送，请 60 秒后再试');
    await dbQuery(`delete from public.login_codes where email=$1 and used=false and expires_at < now()`, [identifier]).catch(() => {});
    await dbQuery(
      `insert into public.login_codes (email, code_hash, purpose, expires_at)
       values ($1,$2,'login', now() + interval '10 minutes')
       returning id`,
      [identifier, codeHash]
    );
    return ok(res, {
      login_code: code,
      message: '验证码已生成（当前未接入邮件/短信服务，请使用页面上的验证码，10 分钟内有效）'
    });
  } catch (e) {
    return fail(res, 500, '发送验证码失败', { error: e.message });
  }
});

app.post('/api/auth/code-login', async (req, res) => {
  try {
    const identifier = normalizeEmail(req.body?.email || req.body?.account || '');
    const code = String(req.body?.code || '').trim();
    if (!identifier || !/^\d{6}$/.test(code)) return fail(res, 400, '请输入邮箱/手机号和 6 位验证码');
    const codeHash = crypto.createHash('sha256').update(code).digest('hex');
    const r = await dbQuery(
      `select lc.id, lc.expires_at, u.id as user_id, u.display_name, u.phone, u.role, u.status
       from public.login_codes lc
       join public.app_users u on (lower(u.email) = lower($1) or u.phone = $1)
       where lc.email = $1 and lc.code_hash = $2 and lc.used = false and lc.purpose = 'login'
       order by lc.created_at desc
       limit 1`,
      [identifier, codeHash]
    );
    const row = r.rows[0];
    if (!row) return fail(res, 400, '验证码无效或已使用');
    if (new Date(row.expires_at) < new Date()) return fail(res, 400, '验证码已过期，请重新获取');
    if (row.status === 'disabled') return fail(res, 403, '该账号已被停用（校友认证未通过），请联系管理员');
    await dbQuery(`update public.login_codes set used=true where id=$1`, [row.id]);
    const token = jwt.sign(
      { user_id: row.user_id, role: row.role, type: 'alumni' },
      TOKEN_SECRET,
      { expiresIn: '7d' }
    );
    await audit(req, 'auth_login_code', 'app_user', row.user_id, { identifier });
    return ok(res, {
      token,
      user: { name: row.display_name, email: identifier, phone: row.phone, role: row.role, status: row.status },
      message: '验证码登录成功'
    });
  } catch (e) {
    return fail(res, 500, '验证码登录失败', { error: e.message });
  }
});

// ---------- 校友论坛（公开） ----------
app.get('/api/forum/categories', async (req, res) => {
  try {
    const r = await dbQuery(
      `select fc.*, (select count(*)::int from public.forum_posts p where p.category_id=fc.id and p.status='published') as post_count
       from public.forum_categories fc
       where fc.is_active = true
       order by fc.sort_order asc, fc.id asc`
    );
    return ok(res, { categories: r.rows });
  } catch (e) {
    return fail(res, 500, '获取论坛版块失败', { error: e.message });
  }
});

app.get('/api/forum/posts', async (req, res) => {
  try {
    const page = parsePositiveInt(req.query.page, 1);
    const pageSize = Math.min(parsePositiveInt(req.query.pageSize, 10), 50);
    const categoryId = parsePositiveInt(req.query.categoryId, 0);
    const q = req.query.q;
    const params = [];
    const wheres = [`p.status = 'published'`];
    if (categoryId) { params.push(categoryId); wheres.push(`p.category_id = $${params.length}`); }
    if (q) { params.push(`%${q}%`); wheres.push(`(p.title ilike $${params.length} or p.content ilike $${params.length})`); }
    const where = wheres.join(' and ');
    const count = await dbQuery(`select count(*)::int as total from public.forum_posts p where ${where}`, params);
    const total = count.rows[0].total;
    const offset = (page - 1) * pageSize;
    const r = await dbQuery(
      `select p.id, p.category_id, c.name as category_name, p.user_id, p.author_name, p.title, p.view_count,
              p.reply_count, p.is_pinned, p.created_at, p.updated_at
       from public.forum_posts p
       left join public.forum_categories c on c.id = p.category_id
       where ${where}
       order by p.is_pinned desc, p.updated_at desc
       limit $${params.length + 1} offset $${params.length + 2}`,
      [...params, pageSize, offset]
    );
    return ok(res, { total, page, pageSize, items: r.rows });
  } catch (e) {
    return fail(res, 500, '获取帖子失败', { error: e.message });
  }
});

app.get('/api/forum/posts/:id', async (req, res) => {
  try {
    const id = parsePositiveInt(req.params.id, 0);
    if (!id) return fail(res, 400, '帖子不存在');
    await dbQuery(`update public.forum_posts set view_count = view_count + 1 where id=$1 and status='published'`, [id]).catch(() => {});
    const r = await dbQuery(
      `select p.*, c.name as category_name
       from public.forum_posts p
       left join public.forum_categories c on c.id = p.category_id
       where p.id=$1 and p.status='published'`,
      [id]
    );
    const post = r.rows[0];
    if (!post) return fail(res, 404, '帖子不存在');
    const replies = await dbQuery(
      `select * from public.forum_replies where post_id=$1 order by created_at asc`,
      [id]
    );
    return ok(res, { post, replies: replies.rows });
  } catch (e) {
    return fail(res, 500, '获取帖子详情失败', { error: e.message });
  }
});

app.post('/api/forum/posts', requireAuth, requireAlumni, async (req, res) => {
  try {
    const b = req.body || {};
    const title = String(b.title || '').trim();
    const content = String(b.content || '').trim();
    const categoryId = parsePositiveInt(b.category_id, 0);
    if (!title) return fail(res, 400, '标题不能为空');
    if (content.length < 5) return fail(res, 400, '内容至少 5 个字');
    if (!categoryId) return fail(res, 400, '请选择版块');
    const me = await dbQuery(`select display_name from public.app_users where id=$1 limit 1`, [req.user.user_id]);
    const authorName = (me.rows[0] && me.rows[0].display_name) || '校友';
    const r = await dbQuery(
      `insert into public.forum_posts (category_id, user_id, author_name, title, content)
       values ($1,$2,$3,$4,$5) returning *`,
      [categoryId, req.user.user_id, authorName, title, content]
    );
    await audit(req, 'forum_post_create', 'forum_post', r.rows[0].id, { title });
    return ok(res, { post: r.rows[0], message: '发布成功' });
  } catch (e) {
    return fail(res, 500, '发布失败', { error: e.message });
  }
});

app.post('/api/forum/posts/:id/replies', requireAuth, requireAlumni, async (req, res) => {
  try {
    const id = parsePositiveInt(req.params.id, 0);
    const content = String(req.body?.content || '').trim();
    if (!id) return fail(res, 400, '帖子不存在');
    if (content.length < 2) return fail(res, 400, '回复内容至少 2 个字');
    const post = await dbQuery(`select id, is_locked, status from public.forum_posts where id=$1 limit 1`, [id]);
    if (!post.rows[0]) return fail(res, 404, '帖子不存在');
    if (post.rows[0].is_locked) return fail(res, 403, '该帖已锁定，无法回复');
    const me = await dbQuery(`select display_name from public.app_users where id=$1 limit 1`, [req.user.user_id]);
    const authorName = (me.rows[0] && me.rows[0].display_name) || '校友';
    const r = await dbQuery(
      `insert into public.forum_replies (post_id, user_id, author_name, content)
       values ($1,$2,$3,$4) returning *`,
      [id, req.user.user_id, authorName, content]
    );
    await dbQuery(`update public.forum_posts set reply_count = reply_count + 1, updated_at = now() where id=$1`, [id]);
    return ok(res, { reply: r.rows[0], message: '回复成功' });
  } catch (e) {
    return fail(res, 500, '回复失败', { error: e.message });
  }
});

// ---------- 校友论坛（管理） ----------
app.get('/api/admin/forum/posts', requireAuth, requireAdmin, async (req, res) => {
  try {
    const r = await dbQuery(
      `select p.*, c.name as category_name
       from public.forum_posts p
       left join public.forum_categories c on c.id = p.category_id
       order by p.created_at desc
       limit 500`
    );
    return ok(res, { items: r.rows });
  } catch (e) {
    return fail(res, 500, '获取帖子失败', { error: e.message });
  }
});

app.patch('/api/admin/forum/posts/:id', requireAuth, requireAdmin, async (req, res) => {
  try {
    const id = parsePositiveInt(req.params.id, 0);
    const b = req.body || {};
    const sets = [];
    const params = [];
    ['status', 'is_pinned', 'is_locked', 'title', 'content', 'category_id'].forEach((key) => {
      if (b[key] !== undefined) {
        params.push(b[key]);
        sets.push(`${key} = $${params.length}`);
      }
    });
    if (!sets.length) return fail(res, 400, '没有可更新的内容');
    params.push(id);
    const r = await dbQuery(
      `update public.forum_posts set ${sets.join(', ')}, updated_at = now() where id = $${params.length} returning *`,
      params
    );
    if (!r.rows[0]) return fail(res, 404, '帖子不存在');
    await audit(req, 'forum_post_update', 'forum_post', id, {});
    return ok(res, { post: r.rows[0], message: '已更新' });
  } catch (e) {
    return fail(res, 500, '更新帖子失败', { error: e.message });
  }
});

app.delete('/api/admin/forum/posts/:id', requireAuth, requireAdmin, async (req, res) => {
  try {
    const id = parsePositiveInt(req.params.id, 0);
    await dbQuery(`delete from public.forum_posts where id=$1`, [id]);
    await audit(req, 'forum_post_delete', 'forum_post', id, {});
    return ok(res, { message: '已删除' });
  } catch (e) {
    return fail(res, 500, '删除帖子失败', { error: e.message });
  }
});

app.post('/api/admin/forum/categories', requireAuth, requireAdmin, async (req, res) => {
  try {
    const b = req.body || {};
    const name = String(b.name || '').trim();
    if (!name) return fail(res, 400, '版块名称不能为空');
    const r = await dbQuery(
      `insert into public.forum_categories (name, description, sort_order, is_active)
       values ($1,$2,$3,$4) returning *`,
      [name, b.description || null, parsePositiveInt(b.sort_order, 0), b.is_active !== false]
    );
    await audit(req, 'forum_category_create', 'forum_category', r.rows[0].id, { name });
    return ok(res, { category: r.rows[0], message: '版块已创建' });
  } catch (e) {
    return fail(res, 500, '创建版块失败', { error: e.message });
  }
});

app.patch('/api/admin/forum/categories/:id', requireAuth, requireAdmin, async (req, res) => {
  try {
    const id = parsePositiveInt(req.params.id, 0);
    const b = req.body || {};
    const sets = [];
    const params = [];
    ['name', 'description', 'sort_order', 'is_active'].forEach((key) => {
      if (b[key] !== undefined) {
        params.push(b[key]);
        sets.push(`${key} = $${params.length}`);
      }
    });
    if (!sets.length) return fail(res, 400, '没有可更新的内容');
    params.push(id);
    const r = await dbQuery(`update public.forum_categories set ${sets.join(', ')} where id=$${params.length} returning *`, params);
    if (!r.rows[0]) return fail(res, 404, '版块不存在');
    return ok(res, { category: r.rows[0], message: '已更新' });
  } catch (e) {
    return fail(res, 500, '更新版块失败', { error: e.message });
  }
});

// ---------- 校友招聘（公开） ----------
app.get('/api/jobs', async (req, res) => {
  try {
    const page = parsePositiveInt(req.query.page, 1);
    const pageSize = Math.min(parsePositiveInt(req.query.pageSize, 10), 50);
    const q = req.query.q;
    const params = [];
    let where = `where is_published = true`;
    if (q) {
      params.push(`%${q}%`);
      where += ` and (company ilike $${params.length} or title ilike $${params.length} or location ilike $${params.length})`;
    }
    const count = await dbQuery(`select count(*)::int as total from public.jobs ${where}`, params);
    const offset = (page - 1) * pageSize;
    const r = await dbQuery(
      `select id, company, title, location, type, salary, is_published, created_at
       from public.jobs ${where}
       order by created_at desc
       limit $${params.length + 1} offset $${params.length + 2}`,
      [...params, pageSize, offset]
    );
    return ok(res, { total: count.rows[0].total, page, pageSize, items: r.rows });
  } catch (e) {
    return fail(res, 500, '获取招聘信息失败', { error: e.message });
  }
});

app.get('/api/jobs/:id', async (req, res) => {
  try {
    const id = parsePositiveInt(req.params.id, 0);
    const r = await dbQuery(`select * from public.jobs where id=$1 and is_published=true`, [id]);
    if (!r.rows[0]) return fail(res, 404, '招聘信息不存在');
    return ok(res, { job: r.rows[0] });
  } catch (e) {
    return fail(res, 500, '获取招聘详情失败', { error: e.message });
  }
});

app.post('/api/jobs/:id/apply', async (req, res) => {
  try {
    const id = parsePositiveInt(req.params.id, 0);
    const b = req.body || {};
    const name = String(b.name || '').trim();
    const phone = String(b.phone || '').trim();
    if (!name || !phone) return fail(res, 400, '姓名和联系电话不能为空');
    const job = await dbQuery(`select id from public.jobs where id=$1 and is_published=true`, [id]);
    if (!job.rows[0]) return fail(res, 404, '招聘信息不存在');
    const r = await dbQuery(
      `insert into public.job_applications (job_id, user_id, name, phone, email, resume_url, note)
       values ($1,$2,$3,$4,$5,$6,$7) returning *`,
      [id, req.user ? req.user.user_id : null, name, phone, b.email || null, b.resume_url || null, b.note || null]
    );
    return ok(res, { application: r.rows[0], message: '简历已投递，招聘方会尽快联系你' });
  } catch (e) {
    return fail(res, 500, '投递失败', { error: e.message });
  }
});

// ---------- 校友招聘（管理） ----------
app.get('/api/admin/jobs', requireAuth, requireAdmin, async (req, res) => {
  try {
    const r = await dbQuery(`select j.*, (select count(*)::int from public.job_applications ja where ja.job_id = j.id) as applications_count from public.jobs j order by j.created_at desc limit 500`);
    return ok(res, { items: r.rows });
  } catch (e) {
    return fail(res, 500, '获取招聘列表失败', { error: e.message });
  }
});

app.post('/api/admin/jobs', requireAuth, requireAdmin, async (req, res) => {
  try {
    const b = req.body || {};
    const company = String(b.company || '').trim();
    const title = String(b.title || '').trim();
    if (!company || !title) return fail(res, 400, '公司和职位不能为空');
    const r = await dbQuery(
      `insert into public.jobs (company, title, location, type, salary, description, requirements, contact, is_published, created_by)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) returning *`,
      [company, title, b.location || null, b.type || '全职', b.salary || null, b.description || null, b.requirements || null, b.contact || null, b.is_published !== false, req.user.admin_id]
    );
    await audit(req, 'job_create', 'job', r.rows[0].id, { company, title });
    return ok(res, { job: r.rows[0], message: '招聘信息已发布' });
  } catch (e) {
    return fail(res, 500, '发布招聘失败', { error: e.message });
  }
});

app.patch('/api/admin/jobs/:id', requireAuth, requireAdmin, async (req, res) => {
  try {
    const id = parsePositiveInt(req.params.id, 0);
    const b = req.body || {};
    const sets = [];
    const params = [];
    ['company', 'title', 'location', 'type', 'salary', 'description', 'requirements', 'contact', 'is_published'].forEach((key) => {
      if (b[key] !== undefined) {
        params.push(b[key]);
        sets.push(`${key} = $${params.length}`);
      }
    });
    if (!sets.length) return fail(res, 400, '没有可更新的内容');
    params.push(id);
    const r = await dbQuery(`update public.jobs set ${sets.join(', ')}, updated_at = now() where id=$${params.length} returning *`, params);
    if (!r.rows[0]) return fail(res, 404, '招聘信息不存在');
    await audit(req, 'job_update', 'job', id, {});
    return ok(res, { job: r.rows[0], message: '已更新' });
  } catch (e) {
    return fail(res, 500, '更新招聘失败', { error: e.message });
  }
});

app.delete('/api/admin/jobs/:id', requireAuth, requireAdmin, async (req, res) => {
  try {
    const id = parsePositiveInt(req.params.id, 0);
    await dbQuery(`delete from public.jobs where id=$1`, [id]);
    await audit(req, 'job_delete', 'job', id, {});
    return ok(res, { message: '已删除' });
  } catch (e) {
    return fail(res, 500, '删除招聘失败', { error: e.message });
  }
});

app.get('/api/admin/jobs/:id', requireAuth, requireAdmin, async (req, res) => {
  try {
    const id = parsePositiveInt(req.params.id, 0);
    const r = await dbQuery(`select * from public.jobs where id=$1`, [id]);
    if (!r.rows[0]) return fail(res, 404, '招聘信息不存在');
    return ok(res, { job: r.rows[0] });
  } catch (e) {
    return fail(res, 500, '获取招聘详情失败', { error: e.message });
  }
});
app.get('/api/admin/jobs/:id/applications', requireAuth, requireAdmin, async (req, res) => {
  try {
    const id = parsePositiveInt(req.params.id, 0);
    const r = await dbQuery(
      `select ja.*, j.company, j.title
       from public.job_applications ja
       join public.jobs j on j.id = ja.job_id
       where ja.job_id = $1
       order by ja.created_at desc`,
      [id]
    );
    return ok(res, { items: r.rows });
  } catch (e) {
    return fail(res, 500, '获取投递记录失败', { error: e.message });
  }
});

app.patch('/api/admin/job-applications/:id', requireAuth, requireAdmin, async (req, res) => {
  try {
    const id = parsePositiveInt(req.params.id, 0);
    const status = String(req.body?.status || '').trim();
    if (!['submitted', 'contacted', 'interview', 'accepted', 'rejected'].includes(status)) return fail(res, 400, '状态不正确');
    const r = await dbQuery(`update public.job_applications set status=$1 where id=$2 returning *`, [status, id]);
    if (!r.rows[0]) return fail(res, 404, '投递记录不存在');
    return ok(res, { application: r.rows[0], message: '状态已更新' });
  } catch (e) {
    return fail(res, 500, '更新失败', { error: e.message });
  }
});

// ---------- 在线捐赠 ----------
app.get('/api/donations', async (req, res) => {
  try {
    const r = await dbQuery(
      `select id, donor_name, amount, purpose, message, created_at
       from public.donations where status='confirmed'
       order by created_at desc
       limit 100`
    );
    const sum = await dbQuery(`select coalesce(sum(amount),0)::numeric(12,2) as total, count(*)::int as count from public.donations where status='confirmed'`);
    return ok(res, { items: r.rows, total: sum.rows[0].total, count: sum.rows[0].count });
  } catch (e) {
    return fail(res, 500, '获取捐赠记录失败', { error: e.message });
  }
});

app.post('/api/donations', async (req, res) => {
  try {
    const b = req.body || {};
    const donorName = String(b.donor_name || '').trim();
    const amount = Number(b.amount);
    if (!donorName) return fail(res, 400, '请填写捐赠人姓名');
    if (!Number.isFinite(amount) || amount <= 0) return fail(res, 400, '捐赠金额必须大于 0');
    const orderNo = genOrderNo();
    const r = await dbQuery(
      `insert into public.donations (user_id, donor_name, amount, purpose, message, payment_method, payment_ref, order_no, payment_status)
       values ($1,$2,$3,$4,$5,$6,$7,$8,'pending') returning *`,
      [req.user ? req.user.user_id : null, donorName, amount.toFixed(2), b.purpose || '校友基金', b.message || null, b.payment_method || '线下转账', b.payment_ref || null, orderNo]
    );
    const paymentHint = (b.payment_method === '微信' || b.payment_method === '支付宝')
      ? '在线收款网关待接入，请按后台确认流程线下转账或联系校友会。'
      : '请按校友会提供的收款账户完成转账，转账时备注订单号。';
    return ok(res, { donation: r.rows[0], order_no: orderNo, message: `捐赠意向已提交（订单号：${orderNo}）。${paymentHint} 管理员确认后将在捐赠榜展示。` });
  } catch (e) {
    return fail(res, 500, '提交捐赠失败', { error: e.message });
  }
});

app.get('/api/admin/donations', requireAuth, requireAdmin, async (req, res) => {
  try {
    const r = await dbQuery(`select * from public.donations order by created_at desc limit 500`);
    const sum = await dbQuery(`select coalesce(sum(amount),0)::numeric(12,2) as total, count(*)::int as count from public.donations where status='confirmed'`);
    return ok(res, { items: r.rows, total: sum.rows[0].total, count: sum.rows[0].count });
  } catch (e) {
    return fail(res, 500, '获取捐赠列表失败', { error: e.message });
  }
});

app.patch('/api/admin/donations/:id', requireAuth, requireAdmin, async (req, res) => {
  try {
    const id = parsePositiveInt(req.params.id, 0);
    const status = String(req.body?.status || '').trim();
    if (!['pending', 'confirmed', 'rejected'].includes(status)) return fail(res, 400, '状态不正确');
    const r = await dbQuery(`update public.donations set status=$1, updated_at=now() where id=$2 returning *`, [status, id]);
    if (!r.rows[0]) return fail(res, 404, '捐赠记录不存在');
    await audit(req, 'donation_' + status, 'donation', id, {});
    return ok(res, { donation: r.rows[0], message: '已更新' });
  } catch (e) {
    return fail(res, 500, '更新捐赠失败', { error: e.message });
  }
});

// ---------- 消息通知 ----------
app.get('/api/notifications', requireAuth, async (req, res) => {
  try {
    const page = parsePositiveInt(req.query.page, 1);
    const pageSize = Math.min(parsePositiveInt(req.query.pageSize, 20), 100);
    const offset = (page - 1) * pageSize;
    const count = await dbQuery(`select count(*)::int as total from public.notifications where user_id=$1`, [req.user.user_id]);
    const r = await dbQuery(
      `select * from public.notifications where user_id=$1 order by created_at desc limit $2 offset $3`,
      [req.user.user_id, pageSize, offset]
    );
    return ok(res, { total: count.rows[0].total, page, pageSize, items: r.rows });
  } catch (e) {
    return fail(res, 500, '获取通知失败', { error: e.message });
  }
});

app.get('/api/notifications/unread-count', requireAuth, async (req, res) => {
  try {
    const r = await dbQuery(`select count(*)::int as count from public.notifications where user_id=$1 and is_read=false`, [req.user.user_id]);
    return ok(res, { count: r.rows[0].count });
  } catch (e) {
    return fail(res, 500, '获取未读数量失败', { error: e.message });
  }
});

app.post('/api/notifications/read', requireAuth, async (req, res) => {
  try {
    const body = req.body || {};
    if (body.all) {
      await dbQuery(`update public.notifications set is_read=true where user_id=$1`, [req.user.user_id]);
    } else {
      const ids = Array.isArray(body.ids) ? body.ids.map(Number).filter(Boolean) : [];
      if (ids.length) {
        await dbQuery(
          `update public.notifications set is_read=true where user_id=$1 and id = any($2::bigint[])`,
          [req.user.user_id, ids]
        );
      }
    }
    return ok(res, { message: '已标记为已读' });
  } catch (e) {
    return fail(res, 500, '操作失败', { error: e.message });
  }
});

let wechatAccessTokenCache = null;
async function wechatAccessToken() {
  if (!process.env.WECHAT_APPID || !process.env.WECHAT_SECRET) return null;
  if (wechatAccessTokenCache && wechatAccessTokenCache.expiresAt > Date.now()) return wechatAccessTokenCache.token;
  const url = `https://api.weixin.qq.com/cgi-bin/token?grant_type=client_credential&appid=${encodeURIComponent(process.env.WECHAT_APPID)}&secret=${encodeURIComponent(process.env.WECHAT_SECRET)}`;
  const response = await fetch(url);
  const data = await response.json();
  if (!data.access_token) return null;
  wechatAccessTokenCache = { token: data.access_token, expiresAt: Date.now() + (data.expires_in - 300) * 1000 };
  return data.access_token;
}

async function pushWechatTemplate(openid, title, content, link) {
  const token = await wechatAccessToken();
  if (!token) return { ok: false, message: '微信未配置或获取 token 失败' };
  const templateId = process.env.WECHAT_TEMPLATE_ID;
  if (!templateId) return { ok: false, message: '未配置 WECHAT_TEMPLATE_ID' };
  const url = `https://api.weixin.qq.com/cgi-bin/message/template/send?access_token=${encodeURIComponent(token)}`;
  const payload = {
    touser: openid,
    template_id: templateId,
    page: link || 'pages/index/index',
    data: {
      thing1: { value: String(title).slice(0, 20) },
      thing2: { value: String(content).slice(0, 20) },
      time3: { value: new Date().toLocaleString('zh-CN', { hour12: false }) }
    }
  };
  try {
    const response = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
    const data = await response.json();
    return data.errcode === 0 ? { ok: true } : { ok: false, message: data.errmsg || '微信推送失败' };
  } catch (e) {
    return { ok: false, message: '微信推送异常' };
  }
}

app.post('/api/admin/notifications/send', requireAuth, requireAdmin, async (req, res) => {
  try {
    const b = req.body || {};
    const title = String(b.title || '').trim();
    if (!title) return fail(res, 400, '通知标题不能为空');
    const content = String(b.content || '').trim() || title;
    const link = b.link ? String(b.link) : null;
    const channel = ['site', 'wechat', 'email', 'all'].includes(b.channel) ? b.channel : 'site';
    let result;
    if (b.user_id) {
      const r = await dbQuery(
        `insert into public.notifications (user_id, title, content, link, channel)
         values ($1,$2,$3,$4,$5) returning *`,
        [b.user_id, title, content, link, channel]
      );
      result = { rows: r.rows, sent: 1 };
    } else {
      // 广播给所有已注册用户
      const users = await dbQuery(`select id from public.app_users`);
      for (const row of users.rows) {
        await dbQuery(
          `insert into public.notifications (user_id, title, content, link, channel) values ($1,$2,$3,$4,$5)`,
          [row.id, title, content, link, channel]
        );
      }
      result = { rows: [{ id: null }], sent: users.rows.length };
    }
    // 微信/邮件渠道推送（尽力而为，失败不影响站内通知）
    const channelNote = [];
    if (channel === 'wechat' || channel === 'all') {
      const targets = b.user_id
        ? await dbQuery(`select wechat_openid from public.app_users where id=$1 and wechat_openid is not null`, [b.user_id])
        : await dbQuery(`select wechat_openid from public.app_users where wechat_openid is not null and wechat_openid <> ''`);
      let pushed = 0;
      let failed = 0;
      for (const t of targets.rows) {
        const r = await pushWechatTemplate(t.wechat_openid, title, content, link);
        if (r.ok) pushed += 1; else failed += 1;
      }
      channelNote.push(`微信模板消息 ${pushed} 成功${failed ? `、${failed} 失败` : ''}`);
    }
    if (channel === 'email' || channel === 'all') {
      channelNote.push(process.env.SMTP_HOST ? '邮件已按配置尝试发送（邮件网关待接入）' : '未配置 SMTP，邮件渠道跳过');
    }
    await audit(req, 'notification_send', 'notification', result.rows[0].id, { title, broadcast: !b.user_id, channel });
    const base = b.user_id ? '通知已发送' : `通知已广播给 ${result.sent} 位用户`;
    return ok(res, { message: channelNote.length ? `${base}；${channelNote.join('；')}` : base });
  } catch (e) {
    return fail(res, 500, '发送通知失败', { error: e.message });
  }
});

// ---------- 校友地图（公网公开聚合数据） ----------
app.get('/api/alumni/map', async (req, res) => {
  try {
    const r = await dbQuery(
      `select current_province, current_city, count(*)::int as count
       from public.alumni_profiles
       where status='approved' and current_province is not null and current_province <> ''
       group by current_province, current_city
       order by count desc`
    );
    const provinces = await dbQuery(
      `select current_province, count(*)::int as count
       from public.alumni_profiles
       where status='approved' and current_province is not null and current_province <> ''
       group by current_province
       order by count desc`
    );
    return ok(res, { cities: r.rows, provinces: provinces.rows });
  } catch (e) {
    return fail(res, 500, '获取校友分布失败', { error: e.message });
  }
});

// 地图标注点（公开，前台展示）
app.get('/api/map/points', async (req, res) => {
  try {
    const r = await dbQuery(
      `select id, name, province, city, longitude, latitude, category, description
       from public.map_points
       where is_active = true
       order by province asc, city asc, id asc
       limit 500`
    );
    return ok(res, { items: r.rows });
  } catch (e) {
    return fail(res, 500, '获取地图标注点失败', { error: e.message });
  }
});

// 地图标注点（管理端）
app.get('/api/admin/map/points', requireAuth, requireAdmin, async (req, res) => {
  try {
    const r = await dbQuery(
      `select * from public.map_points order by province asc, city asc, id desc limit 500`
    );
    return ok(res, { items: r.rows });
  } catch (e) {
    return fail(res, 500, '获取地图标注点失败', { error: e.message });
  }
});

app.post('/api/admin/map/points', requireAuth, requireAdmin, async (req, res) => {
  try {
    const b = req.body || {};
    const name = String(b.name || '').trim();
    if (!name) return fail(res, 400, '标注点名称不能为空');
    const r = await dbQuery(
      `insert into public.map_points (name, province, city, longitude, latitude, category, description, is_active, created_by)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9)
       returning *`,
      [name, b.province || null, b.city || null, b.longitude || null, b.latitude || null,
       b.category || '联络站', b.description || null, b.is_active !== false, req.user.admin_id]
    );
    await audit(req, 'map_point_create', 'map_point', r.rows[0].id, { name });
    return ok(res, { point: r.rows[0], message: '标注点已添加' });
  } catch (e) {
    return fail(res, 500, '添加标注点失败', { error: e.message });
  }
});

app.patch('/api/admin/map/points/:id', requireAuth, requireAdmin, async (req, res) => {
  try {
    const id = parsePositiveInt(req.params.id, 0);
    const b = req.body || {};
    const r = await dbQuery(
      `update public.map_points set
         name=$1, province=$2, city=$3, longitude=$4, latitude=$5,
         category=$6, description=$7, is_active=$8, updated_at=now()
       where id=$9 returning *`,
      [String(b.name || '').trim(), b.province || null, b.city || null, b.longitude || null,
       b.latitude || null, b.category || '联络站', b.description || null, b.is_active !== false, id]
    );
    if (!r.rows[0]) return fail(res, 404, '标注点不存在');
    await audit(req, 'map_point_update', 'map_point', id, { name: r.rows[0].name });
    return ok(res, { point: r.rows[0], message: '标注点已更新' });
  } catch (e) {
    return fail(res, 500, '更新标注点失败', { error: e.message });
  }
});

app.delete('/api/admin/map/points/:id', requireAuth, requireAdmin, async (req, res) => {
  try {
    const id = parsePositiveInt(req.params.id, 0);
    const r = await dbQuery(`delete from public.map_points where id=$1 returning id`, [id]);
    if (!r.rows[0]) return fail(res, 404, '标注点不存在');
    await audit(req, 'map_point_delete', 'map_point', id, {});
    return ok(res, { message: '标注点已删除' });
  } catch (e) {
    return fail(res, 500, '删除标注点失败', { error: e.message });
  }
});

// ---------- 活动二维码签到 ----------
function checkinToken(eventId) {
  const payload = `checkin:${eventId}`;
  return crypto.createHmac('sha256', TOKEN_SECRET).update(payload).digest('hex').slice(0, 24);
}

app.post('/api/admin/events/:id/checkin-code', requireAuth, requireAdmin, async (req, res) => {
  try {
    const id = parsePositiveInt(req.params.id, 0);
    const r = await dbQuery(`select id, title from public.events where id=$1`, [id]);
    if (!r.rows[0]) return fail(res, 404, '活动不存在');
    const token = checkinToken(id);
    const checkinUrl = `${PUBLIC_SITE_URL}/checkin.html?event=${id}&code=${token}`;
    const qrUrl = `https://api.qrserver.com/v1/create-qr-code/?size=300x300&data=${encodeURIComponent(checkinUrl)}`;
    return ok(res, { checkin_url: checkinUrl, qr_image_url: qrUrl, token });
  } catch (e) {
    return fail(res, 500, '生成签到码失败', { error: e.message });
  }
});

app.post('/api/events/checkin', async (req, res) => {
  try {
    const b = req.body || {};
    const eventId = parsePositiveInt(b.event_id, 0);
    const code = String(b.code || '').trim();
    const name = String(b.name || '').trim();
    const phone = String(b.phone || '').trim();
    if (!eventId || !code) return fail(res, 400, '参数不完整');
    if (checkinToken(eventId) !== code) return fail(res, 403, '签到码无效');
    if (!name || !phone) return fail(res, 400, '请填写姓名和手机号');
    const reg = await dbQuery(
      `select id from public.event_registrations where event_id=$1 and phone=$2 limit 1`,
      [eventId, phone]
    );
    if (reg.rows[0]) {
      await dbQuery(`update public.event_registrations set status='checked_in', updated_at=now() where id=$1`, [reg.rows[0].id]);
    } else {
      await dbQuery(
        `insert into public.event_registrations (event_id, user_id, name, phone, status)
         values ($1,$2,$3,$4,'checked_in')`,
        [eventId, req.user ? req.user.user_id : null, name, phone]
      ).catch(async () => {
        const dup = await dbQuery(`select id from public.event_registrations where event_id=$1 and phone=$2 limit 1`, [eventId, phone]);
        if (dup.rows[0]) await dbQuery(`update public.event_registrations set status='checked_in', updated_at=now() where id=$1`, [dup.rows[0].id]);
      });
    }
    await audit(req, 'event_checkin', 'event', eventId, { name, phone });
    return ok(res, { message: `${name}，签到成功！` });
  } catch (e) {
    return fail(res, 500, '签到失败', { error: e.message });
  }
});

// ==================== 第三轮补充：管理端通知/版块/内容区块种子 ====================

async function ensureSitePagesSeed() {
  if (!pool) return;
  const pages = [
    { slug: 'home', title: '首页', description: '海林市高级中学校友（新海高人）官方网站首页' },
    { slug: 'about', title: '新海高人概况', description: '海林市高级中学校友（新海高人）简介' },
    { slug: 'news', title: '新海高人新闻网', description: '校友会新闻与资讯' },
    { slug: 'events', title: '活动中心', description: '校友会活动' },
    { slug: 'contact', title: '联系我们', description: '联系我们' },
    { slug: 'alumni', title: '校友风采', description: '杰出校友风采展示' },
    { slug: 'directory', title: '校友名录', description: '已认证校友名录查询' },
    { slug: 'forum', title: '校友论坛', description: '校友交流互助' },
    { slug: 'jobs', title: '新海高人招聘', description: '新海高人招聘' },
    { slug: 'companies', title: '校友企业', description: '校友企业黄页' },
    { slug: 'map', title: '校友地图', description: '校友分布与地标' },
    { slug: 'messages', title: '校友私信', description: '校友站内沟通' },
    { slug: 'checkin', title: '活动签到', description: '活动扫码签到' },
    { slug: 'news-detail', title: '新闻详情', description: '新闻详情页' }
  ];
  for (const p of pages) {
    const exists = await dbQuery("select id from public.site_pages where slug=$1 limit 1", [p.slug]);
    if (!exists.rows[0]) {
      await dbQuery('insert into public.site_pages (slug, title, description, is_public, sort_order) ' + 'values ($1,$2,$3,true,0) on conflict (slug) do nothing', [p.slug, p.title, p.description]);
    }
  }
  // 统一旧数据：页面标题/区块名称中的「校友会介绍」全部改为「新海高人概况」
  await dbQuery(`update public.site_pages set title='新海高人概况', updated_at=now() where slug='about' and (title is null or title like '%校友会%')`).catch(() => {});
  await dbQuery(`update public.site_sections set section_name='新海高人概况' where section_key='about_intro'`).catch(() => {});
}

async function ensureSiteSectionsSeed() {
  if (!pool) return;
  const seed = [
    { page_slug: 'home', section_key: 'home_hero', section_name: '首页横幅', content: { hero_title: '共忆青春海高路，同筑未来校友情', hero_subtitle: '海林市高级中学校友（新海高人）欢迎你', hero_bg_url: '', btn_text: '加入我们', btn_link: 'account.html' } },
    { page_slug: 'home', section_key: 'home_notice', section_name: '首页公告', content: { notice_text: '欢迎校友回家！请登录后完成校友认证。' } },
    { page_slug: 'home', section_key: 'home_stats', section_name: '数据概览', content: { stats: [{ label: '校友会员', value: '0' }, { label: '活动组织', value: '0' }, { label: '服务母校', value: '0' }] } },
    { page_slug: 'home', section_key: 'home_figures', section_name: '校友论坛', content: { title: '校友论坛', subtitle: '校友交流互助，分享工作生活，重逢海高情谊。', items: [] } },
    { page_slug: 'home', section_key: 'home_services', section_name: '校友服务', content: { title: '校友服务', subtitle: '为校友提供更贴心的服务', items: [] } },
    { page_slug: 'about', section_key: 'about_intro', section_name: '新海高人概况', content: { title: '新海高人概况', content: '' } },
    { page_slug: 'about', section_key: 'about_contact', section_name: '联系方式', content: { email: 'xinhaigaoren@126.com', address: '黑龙江省牡丹江市海林市', phone: '' } },
    { page_slug: 'about', section_key: 'about_body', section_name: '介绍页正文', content: { html: '' } },
    { page_slug: 'contact', section_key: 'contact_info', section_name: '联系我们', content: { email: 'xinhaigaoren@126.com', address: '黑龙江省牡丹江市海林市', phone: '', wechat: '' } },
    { page_slug: 'about', section_key: 'about_hero', section_name: '介绍页横幅', content: { eyebrow: 'About', title: '新海高人', subtitle: '联络校友、服务校友、回馈母校、助力家乡。' } },
    { page_slug: 'news', section_key: 'news_hero', section_name: '新闻页横幅', content: { eyebrow: 'News', title: '新海高人新闻网', subtitle: '记录母校发展，发布校友资讯，传递海高声音。' } },
    { page_slug: 'events', section_key: 'events_hero', section_name: '活动页横幅', content: { eyebrow: 'Events', title: '活动中心', subtitle: '返校日、主题论坛、班级聚会、志愿服务……期待与你重逢。' } },
    { page_slug: 'directory', section_key: 'directory_hero', section_name: '名录页横幅', content: { eyebrow: 'Directory', title: '校友名录', subtitle: '已认证校友专属：查询同窗、找到同行。' } },
    { page_slug: 'forum', section_key: 'forum_hero', section_name: '论坛页横幅', content: { eyebrow: 'Forum', title: '校友论坛', subtitle: '校友交流互助，分享工作生活，重逢海高情谊。' } },
    { page_slug: 'jobs', section_key: 'jobs_hero', section_name: '招聘页横幅', content: { eyebrow: 'Jobs', title: '新海高人招聘', subtitle: '新海高人企业发布职位，校友人才精准对接。' } },
    { page_slug: 'companies', section_key: 'companies_hero', section_name: '企业页横幅', content: { eyebrow: 'Companies', title: '校友企业', subtitle: '凝聚校友企业力量，促进合作共赢。' } },
    { page_slug: 'map', section_key: 'map_hero', section_name: '地图页横幅', content: { eyebrow: 'Map', title: '校友地图', subtitle: '天涯海角，海高人同在。看看校友们都分布在哪里。' } },
    { page_slug: 'messages', section_key: 'messages_hero', section_name: '私信页横幅', content: { eyebrow: 'Messages', title: '校友私信', subtitle: '站内即时沟通，聊聊近况、约场球、叙叙旧。' } },
    { page_slug: 'checkin', section_key: 'checkin_hero', section_name: '签到页横幅', content: { eyebrow: 'Check-in', title: '活动签到', subtitle: '扫码签到，记录你的每一次到场。' } },
    { page_slug: 'contact', section_key: 'contact_hero', section_name: '联系页横幅', content: { eyebrow: 'Contact', title: '联系我们', subtitle: '校友会秘书处欢迎校友来信来访。' } }
  ];
  for (const item of seed) {
    const exists = await dbQuery(`select id from public.site_sections where section_key=$1 limit 1`, [item.section_key]);
    if (!exists.rows[0]) {
      await dbQuery(
        `insert into public.site_sections (page_slug, section_key, section_name, content, display_order)
         values ($1,$2,$3,$4,$5) on conflict (section_key) do nothing`,
        [item.page_slug, item.section_key, item.section_name, JSON.stringify(item.content), 0]
      );
    }
  }
}

// 品牌名统一：把旧名称自动更新为新名称（覆盖已存在数据）
async function ensureBrandRename() {
  if (!pool) return;
  const oldName = '海林市高级中学校友会';
  const newName = '海林市高级中学校友（新海高人）';
  const walk = async (sectionKey) => {
    const rows = await dbQuery(
      `select id, content from public.site_sections where section_key=$1 limit 1`,
      [sectionKey]
    ).catch(() => ({ rows: [] }));
    for (const row of rows.rows || []) {
      let c = row.content;
      if (typeof c === 'string') { try { c = JSON.parse(c); } catch (_) { c = {}; } }
      if (!c || typeof c !== 'object') continue;
      let changed = false;
      for (const key of Object.keys(c)) {
        if (typeof c[key] === 'string' && c[key].includes(oldName)) {
          c[key] = c[key].split(oldName).join(newName);
          changed = true;
        }
      }
      if (changed) await dbQuery(
        `update public.site_sections set content=$1, updated_at=now() where id=$2`,
        [JSON.stringify(c), row.id]
      );
    }
  };
  await walk('footer_info');
  await walk('home_hero');
}

// 存量数据修复：凡有已通过认证记录的手机号，对应 app_users 一律提升为已认证校友
async function ensureAlumniRoleSync() {
  if (!pool) return;
  await dbQuery(
    `update public.app_users u
     set role='alumni', status='active', updated_at=now()
     where (u.role='pending_alumni' or u.status='pending')
       and u.phone is not null
       and exists (select 1 from public.alumni_verifications v
                   where v.phone = u.phone and v.status='approved')`
  ).catch(() => {});
}

// 官网栏目改名 / 删除捐赠板块：把数据库里已存的内容同步到新版
async function ensureHomeRename() {
  if (!pool) return;
  const patchSection = async (sectionKey, mutate) => {
    const rows = await dbQuery(
      `select id, content from public.site_sections where section_key=$1 limit 1`,
      [sectionKey]
    ).catch(() => ({ rows: [] }));
    for (const row of rows.rows || []) {
      let c = row.content;
      if (typeof c === 'string') { try { c = JSON.parse(c); } catch (_) { c = {}; } }
      if (!c || typeof c !== 'object') continue;
      mutate(c);
      await dbQuery(
        `update public.site_sections set content=$1, updated_at=now() where id=$2`,
        [JSON.stringify(c), row.id]
      ).catch(() => {});
    }
  };
  await patchSection('home_figures', (c) => {
    if (c.title === '校友风采') c.title = '校友论坛';
    if (typeof c.subtitle === 'string' && c.subtitle.includes('杰出')) c.subtitle = '校友交流互助，分享工作生活，重逢海高情谊。';
  });
  await patchSection('home_join', (c) => {
    if (c.title === '加入海高校友会') c.title = '加入新海高人';
  });
  await patchSection('about_hero', (c) => {
    if (c.title === '校友会介绍') c.title = '新海高人概况';
  });
  await patchSection('about_intro', (c) => {
    if (c.title === '校友会介绍') c.title = '新海高人概况';
  });
  // 概况四宫格改为后台可单独编辑：去掉旧的整段 HTML，回退到四个可编辑字段
  await patchSection('home_about_body', (c) => {
    if ('html' in c) delete c.html;
  });
  await patchSection('home_about', (c) => {
    if (c.title === '校友会概况') c.title = '新海高人概况';
  });
  // 联系邮箱统一改为新邮箱（覆盖页脚、联系页等所有已存内容）
  const allSections = await dbQuery(`select id, content from public.site_sections`).catch(() => ({ rows: [] }));
  for (const row of allSections.rows || []) {
    let c = row.content;
    if (typeof c === 'string') { try { c = JSON.parse(c); } catch (_) { c = {}; } }
    if (!c || typeof c !== 'object') continue;
    let changed = false;
    for (const key of Object.keys(c)) {
      if (typeof c[key] === 'string' && c[key].includes('alumni@example.com')) {
        c[key] = c[key].split('alumni@example.com').join('xinhaigaoren@126.com');
        changed = true;
      }
    }
    if (changed) await dbQuery(
      `update public.site_sections set content=$1, updated_at=now() where id=$2`,
      [JSON.stringify(c), row.id]
    ).catch(() => {});
  }
  await patchSection('jobs_hero', (c) => {
    if (c.title === '校友招聘') c.title = '新海高人招聘';
  });
  await patchSection('home_services_body', (c) => {
    if (typeof c.html === 'string' && c.html) {
      c.html = c.html
        .replace(/<a href="donate\.html"[^>]*><span>03<\/span>[^<]*<\/a>/, '<a href="forum.html"><span>03</span>校友论坛</a>')
        .replace(/地区联络站与班级联络人/g, '地区联络站和地区联络人')
        .replace(/奖助学金与公益项目/g, '校友论坛');
    }
  });
  // 删除已不存在的捐赠板块
  await dbQuery(`delete from public.site_sections where section_key in ('home_donate','donate_hero')`).catch(() => {});
  await dbQuery(`delete from public.site_pages where slug='donate'`).catch(() => {});
}

app.get('/api/admin/forum/categories', requireAuth, requireAdmin, async (req, res) => {
  try {
    const r = await dbQuery(
      `select fc.*, (select count(*)::int from public.forum_posts p where p.category_id=fc.id) as post_count
       from public.forum_categories fc
       order by fc.sort_order asc, fc.id asc`
    );
    return ok(res, { items: r.rows });
  } catch (e) {
    return fail(res, 500, '获取版块失败', { error: e.message });
  }
});

app.get('/api/admin/notifications', requireAuth, requireAdmin, async (req, res) => {
  try {
    const page = parsePositiveInt(req.query.page, 1);
    const pageSize = Math.min(parsePositiveInt(req.query.pageSize, 50), 200);
    const offset = (page - 1) * pageSize;
    const count = await dbQuery(`select count(*)::int as total from public.notifications`);
    const r = await dbQuery(
      `select n.*, u.display_name as user_name
       from public.notifications n
       left join public.app_users u on u.id = n.user_id
       order by n.created_at desc
       limit $1 offset $2`,
      [pageSize, offset]
    );
    return ok(res, { total: count.rows[0].total, page, pageSize, items: r.rows });
  } catch (e) {
    return fail(res, 500, '获取通知记录失败', { error: e.message });
  }
});

app.delete('/api/admin/notifications/:id', requireAuth, requireAdmin, async (req, res) => {
  try {
    const id = parsePositiveInt(req.params.id, 0);
    if (!id) return fail(res, 400, '通知不存在');
    await dbQuery(`delete from public.notifications where id=$1`, [id]);
    await audit(req, 'notification_delete', 'notification', id, {});
    return ok(res, { message: '已删除' });
  } catch (e) {
    return fail(res, 500, '删除通知失败', { error: e.message });
  }
});

// 管理端读取全部内容区块（含未公开页面）
app.get('/api/admin/content/sections', requireAuth, requireAdmin, async (req, res) => {
  try {
    const page = req.query.page;
    const params = [];
    let where = '';
    if (page) { params.push(page); where = 'where page_slug=$1'; }
    const r = await dbQuery(`select * from public.site_sections ${where} order by page_slug asc, display_order asc, created_at asc`, params);
    return ok(res, { sections: r.rows });
  } catch (e) {
    return fail(res, 500, '获取内容区块失败', { error: e.message });
  }
});
// ==================== 第三阶段：私信聊天 / 企业黄页 / 通知渠道 / 捐赠订单 / 智能搜索 ====================

async function ensurePhase3Tables() {
  if (!pool) return;
  await dbQuery(`create table if not exists public.conversations (
    id bigserial primary key,
    user_a bigint not null references public.app_users(id) on delete cascade,
    user_b bigint not null references public.app_users(id) on delete cascade,
    last_message_at timestamptz default now(),
    created_at timestamptz default now(),
    unique (user_a, user_b)
  )`);
  await dbQuery(`create table if not exists public.messages (
    id bigserial primary key,
    conversation_id bigint not null references public.conversations(id) on delete cascade,
    sender_id bigint references public.app_users(id) on delete set null,
    content text not null,
    is_read boolean default false,
    created_at timestamptz default now()
  )`);
  await dbQuery(`create index if not exists idx_messages_conversation on public.messages(conversation_id, created_at)`);
  await dbQuery(`create table if not exists public.companies (
    id bigserial primary key,
    name text not null,
    logo_url text,
    industry text,
    city text,
    website text,
    intro text,
    contact text,
    owner_user_id bigint references public.app_users(id) on delete set null,
    status text default 'published',
    created_at timestamptz default now(),
    updated_at timestamptz default now()
  )`);
  await dbQuery(`alter table public.notifications add column if not exists channel text default 'site'`);
  await dbQuery(`alter table public.donations add column if not exists order_no text`);
  await dbQuery(`alter table public.donations add column if not exists payment_status text default 'pending'`);
}

// 会话双方规范化：始终 user_a < user_b，保证唯一
function conversationPair(a, b) {
  return a < b ? [a, b] : [b, a];
}

// ---------- 即时聊天（站内私信，轮询） ----------
app.post('/api/messages/conversations', requireAuth, requireAlumni, async (req, res) => {
  try {
    const peerId = parsePositiveInt(req.body?.peer_id, 0);
    if (!peerId) return fail(res, 400, '请选择聊天对象');
    if (peerId === req.user.user_id) return fail(res, 400, '不能和自己聊天');
    const peer = await dbQuery(`select id from public.app_users where id=$1 and status='active' limit 1`, [peerId]);
    if (!peer.rows[0]) return fail(res, 404, '对方不存在');
    const [a, b] = conversationPair(req.user.user_id, peerId);
    const r = await dbQuery(
      `insert into public.conversations (user_a, user_b)
       values ($1,$2)
       on conflict (user_a, user_b) do update set last_message_at = now()
       returning *`,
      [a, b]
    );
    return ok(res, { conversation: r.rows[0] });
  } catch (e) {
    return fail(res, 500, '创建会话失败', { error: e.message });
  }
});

app.get('/api/messages/conversations', requireAuth, requireAlumni, async (req, res) => {
  try {
    const r = await dbQuery(
      `select c.id, c.user_a, c.user_b, c.last_message_at,
              (select count(*)::int from public.messages m where m.conversation_id=c.id and m.sender_id <> $1 and m.is_read=false) as unread_count,
              (select content from public.messages m where m.conversation_id=c.id order by m.created_at desc limit 1) as last_message,
              (select created_at from public.messages m where m.conversation_id=c.id order by m.created_at desc limit 1) as last_message_at2,
              (case when c.user_a = $1 then c.user_b else c.user_a end) as peer_id,
              (select display_name from public.app_users u where u.id = (case when c.user_a = $1 then c.user_b else c.user_a end)) as peer_name
       from public.conversations c
       where c.user_a = $1 or c.user_b = $1
       order by c.last_message_at desc
       limit 200`,
      [req.user.user_id]
    );
    return ok(res, { conversations: r.rows });
  } catch (e) {
    return fail(res, 500, '获取会话列表失败', { error: e.message });
  }
});

app.get('/api/messages/conversations/:id', requireAuth, requireAlumni, async (req, res) => {
  try {
    const id = parsePositiveInt(req.params.id, 0);
    const convo = await dbQuery(
      `select * from public.conversations where id=$1 and (user_a=$2 or user_b=$2) limit 1`,
      [id, req.user.user_id]
    );
    if (!convo.rows[0]) return fail(res, 404, '会话不存在');
    const r = await dbQuery(
      `select m.*, u.display_name as sender_name
       from public.messages m
       left join public.app_users u on u.id = m.sender_id
       where m.conversation_id=$1
       order by m.created_at asc
       limit 500`,
      [id]
    );
    await dbQuery(
      `update public.messages set is_read=true where conversation_id=$1 and sender_id <> $2 and is_read=false`,
      [id, req.user.user_id]
    );
    const peerId = convo.rows[0].user_a === req.user.user_id ? convo.rows[0].user_b : convo.rows[0].user_a;
    const peer = await dbQuery(`select display_name from public.app_users where id=$1 limit 1`, [peerId]);
    return ok(res, { messages: r.rows, peer_id: peerId, peer_name: (peer.rows[0] && peer.rows[0].display_name) || '校友', conversation_id: id });
  } catch (e) {
    return fail(res, 500, '获取消息失败', { error: e.message });
  }
});

app.post('/api/messages/conversations/:id', requireAuth, requireAlumni, async (req, res) => {
  try {
    const id = parsePositiveInt(req.params.id, 0);
    const content = String(req.body?.content || '').trim();
    if (!content) return fail(res, 400, '消息不能为空');
    if (content.length > 2000) return fail(res, 400, '消息过长（最多 2000 字）');
    const convo = await dbQuery(
      `select * from public.conversations where id=$1 and (user_a=$2 or user_b=$2) limit 1`,
      [id, req.user.user_id]
    );
    if (!convo.rows[0]) return fail(res, 404, '会话不存在');
    const r = await dbQuery(
      `insert into public.messages (conversation_id, sender_id, content) values ($1,$2,$3) returning *`,
      [id, req.user.user_id, content]
    );
    await dbQuery(`update public.conversations set last_message_at=now() where id=$1`, [id]);
    return ok(res, { message: r.rows[0] });
  } catch (e) {
    return fail(res, 500, '发送失败', { error: e.message });
  }
});

app.get('/api/messages/unread-count', requireAuth, requireAlumni, async (req, res) => {
  try {
    const r = await dbQuery(
      `select count(*)::int as count
       from public.messages m
       join public.conversations c on c.id = m.conversation_id
       where (c.user_a=$1 or c.user_b=$1) and m.sender_id <> $1 and m.is_read=false`,
      [req.user.user_id]
    );
    return ok(res, { count: r.rows[0].count });
  } catch (e) {
    return fail(res, 500, '获取未读数量失败', { error: e.message });
  }
});

app.get('/api/admin/messages', requireAuth, requireAdmin, async (req, res) => {
  try {
    const r = await dbQuery(
      `select m.id, m.content, m.created_at, m.is_read, m.sender_id,
              s.display_name as sender_name,
              c.user_a, c.user_b,
              (select display_name from public.app_users u where u.id = c.user_a) as user_a_name,
              (select display_name from public.app_users u where u.id = c.user_b) as user_b_name
       from public.messages m
       join public.conversations c on c.id = m.conversation_id
       left join public.app_users s on s.id = m.sender_id
       order by m.created_at desc
       limit 300`
    );
    return ok(res, { items: r.rows });
  } catch (e) {
    return fail(res, 500, '获取消息记录失败', { error: e.message });
  }
});

// ---------- 校友企业黄页 ----------
app.get('/api/companies', async (req, res) => {
  try {
    const page = parsePositiveInt(req.query.page, 1);
    const pageSize = Math.min(parsePositiveInt(req.query.pageSize, 12), 50);
    const q = req.query.q;
    const industry = req.query.industry;
    const params = [];
    const wheres = [`status='published'`];
    if (q) { params.push(`%${q}%`); wheres.push(`(name ilike $${params.length} or intro ilike $${params.length} or city ilike $${params.length})`); }
    if (industry) { params.push(industry); wheres.push(`industry = $${params.length}`); }
    const where = wheres.join(' and ');
    const count = await dbQuery(`select count(*)::int as total from public.companies where ${where}`, params);
    const offset = (page - 1) * pageSize;
    const r = await dbQuery(
      `select id, name, logo_url, industry, city, website, intro, contact, created_at
       from public.companies where ${where}
       order by created_at desc
       limit $${params.length + 1} offset $${params.length + 2}`,
      [...params, pageSize, offset]
    );
    const industries = await dbQuery(`select distinct industry from public.companies where status='published' and industry is not null and industry <> '' order by industry`);
    return ok(res, { total: count.rows[0].total, page, pageSize, items: r.rows, industries: industries.rows.map((row) => row.industry) });
  } catch (e) {
    return fail(res, 500, '获取企业列表失败', { error: e.message });
  }
});

app.get('/api/companies/:id', async (req, res) => {
  try {
    const id = parsePositiveInt(req.params.id, 0);
    const r = await dbQuery(`select * from public.companies where id=$1 and status='published'`, [id]);
    if (!r.rows[0]) return fail(res, 404, '企业不存在');
    return ok(res, { company: r.rows[0] });
  } catch (e) {
    return fail(res, 500, '获取企业详情失败', { error: e.message });
  }
});

app.post('/api/companies', requireAuth, async (req, res) => {
  try {
    const b = req.body || {};
    const name = String(b.name || '').trim();
    if (!name) return fail(res, 400, '企业名称不能为空');
    const r = await dbQuery(
      `insert into public.companies (name, logo_url, industry, city, website, intro, contact, owner_user_id, status)
       values ($1,$2,$3,$4,$5,$6,$7,$8,'pending') returning *`,
      [name, b.logo_url || null, b.industry || null, b.city || null, b.website || null, b.intro || null, b.contact || null, req.user.user_id]
    );
    await audit(req, 'company_submit', 'company', r.rows[0].id, { name });
    return ok(res, { company: r.rows[0], message: '企业信息已提交，管理员审核后展示在黄页' });
  } catch (e) {
    return fail(res, 500, '提交企业失败', { error: e.message });
  }
});

// ---------- 校友企业黄页（管理） ----------
app.get('/api/admin/companies', requireAuth, requireAdmin, async (req, res) => {
  try {
    const r = await dbQuery(
      `select c.*, u.display_name as owner_name
       from public.companies c
       left join public.app_users u on u.id = c.owner_user_id
       order by c.created_at desc
       limit 500`
    );
    return ok(res, { items: r.rows });
  } catch (e) {
    return fail(res, 500, '获取企业列表失败', { error: e.message });
  }
});

app.post('/api/admin/companies', requireAuth, requireAdmin, async (req, res) => {
  try {
    const b = req.body || {};
    const name = String(b.name || '').trim();
    if (!name) return fail(res, 400, '企业名称不能为空');
    const r = await dbQuery(
      `insert into public.companies (name, logo_url, industry, city, website, intro, contact, owner_user_id, status)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9) returning *`,
      [name, b.logo_url || null, b.industry || null, b.city || null, b.website || null, b.intro || null, b.contact || null, b.owner_user_id || null, b.status || 'published']
    );
    await audit(req, 'company_create', 'company', r.rows[0].id, { name });
    return ok(res, { company: r.rows[0], message: '企业已创建' });
  } catch (e) {
    return fail(res, 500, '创建企业失败', { error: e.message });
  }
});

app.patch('/api/admin/companies/:id', requireAuth, requireAdmin, async (req, res) => {
  try {
    const id = parsePositiveInt(req.params.id, 0);
    const b = req.body || {};
    const sets = [];
    const params = [];
    ['name', 'logo_url', 'industry', 'city', 'website', 'intro', 'contact', 'status'].forEach((key) => {
      if (b[key] !== undefined) {
        params.push(b[key]);
        sets.push(`${key} = $${params.length}`);
      }
    });
    if (!sets.length) return fail(res, 400, '没有可更新的内容');
    params.push(id);
    const r = await dbQuery(`update public.companies set ${sets.join(', ')}, updated_at=now() where id=$${params.length} returning *`, params);
    if (!r.rows[0]) return fail(res, 404, '企业不存在');
    await audit(req, 'company_update', 'company', id, {});
    return ok(res, { company: r.rows[0], message: '已更新' });
  } catch (e) {
    return fail(res, 500, '更新企业失败', { error: e.message });
  }
});

app.delete('/api/admin/companies/:id', requireAuth, requireAdmin, async (req, res) => {
  try {
    const id = parsePositiveInt(req.params.id, 0);
    await dbQuery(`delete from public.companies where id=$1`, [id]);
    await audit(req, 'company_delete', 'company', id, {});
    return ok(res, { message: '已删除' });
  } catch (e) {
    return fail(res, 500, '删除企业失败', { error: e.message });
  }
});

// ---------- 捐赠订单升级 ----------
function genOrderNo() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `D${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
}

// ---------- 智能校友搜索（模糊搜索；配置 AI_API_KEY 后可启用 AI 增强） ----------
app.get('/api/alumni/search', requireAuth, requireAlumni, async (req, res) => {
  try {
    const q = String(req.query.q || '').trim();
    if (q.length < 2) return fail(res, 400, '请输入至少 2 个字');
    const params = [`%${q}%`];
    const r = await dbQuery(
      `select p.id, p.name, p.graduation_year, p.class_name, p.current_province, p.current_city,
              p.industry, p.company, p.position_title, p.bio
       from public.alumni_profiles p
       where p.status='approved'
         and (p.name ilike $1 or p.company ilike $1 or p.position_title ilike $1 or p.industry ilike $1
              or p.current_city ilike $1 or p.current_province ilike $1 or p.bio ilike $1)
       order by case when p.name ilike $1 then 0 when p.company ilike $1 then 1 else 2 end, p.graduation_year desc
       limit 50`,
      params
    );
    const aiEnabled = Boolean(process.env.AI_API_KEY);
    return ok(res, {
      items: r.rows,
      mode: aiEnabled ? 'ai' : 'fuzzy',
      note: aiEnabled ? 'AI 增强搜索' : '当前为模糊搜索（配置 AI_API_KEY 后可启用 AI 增强）'
    });
  } catch (e) {
    return fail(res, 500, '搜索失败', { error: e.message });
  }
});
// 当前登录用户信息（含 user_id）
app.get('/api/auth/me', requireAuth, async (req, res) => {
  try {
    const r = await dbQuery(`select id, display_name, email, phone, role, status from public.app_users where id=$1 limit 1`, [req.user.user_id]);
    if (!r.rows[0]) return fail(res, 404, '用户不存在');
    const u = r.rows[0];
    return ok(res, { user: { user_id: u.id, name: u.display_name, email: u.email, phone: u.phone, role: u.role, status: u.status } });
  } catch (e) {
    return fail(res, 500, '获取用户信息失败', { error: e.message });
  }
});

// ==================== 多层级密码重置（安全设置 + L1/L2/L3） ====================
async function getResetConfig() {
  const r = await dbQuery(`select value from public.system_settings where key='reset_config' limit 1`).catch(() => ({ rows: [] }));
  let cfg = {};
  if (r.rows[0]) { try { cfg = JSON.parse(r.rows[0].value); } catch (_) { cfg = {}; } }
  return {
    enable_l1: cfg.enable_l1 !== false,
    enable_l2: cfg.enable_l2 !== false,
    enable_l3: cfg.enable_l3 === true,
    l1_threshold: Math.min(5, Math.max(3, Number(cfg.l1_threshold) || 3)),
    l2_threshold: Math.min(10, Math.max(3, Number(cfg.l2_threshold) || 5))
  };
}

async function resetLog(userId, action, result, detail = {}, req) {
  await dbQuery(
    `insert into public.reset_logs (user_id, action, result, detail, ip_address)
     values ($1,$2,$3,$4,$5)`,
    [userId || null, action, result, JSON.stringify(detail), req && req.ip || null]
  ).catch(() => {});
}

// 安全设置：设置密码 / 安全问题 / 生成恢复码（需登录）
app.post('/api/auth/security/setup', requireAuth, async (req, res) => {
  try {
    const b = req.body || {};
    const userId = req.user.user_id;
    if (b.password) {
      const cur = await dbQuery(`select password_hash from public.app_users where id=$1 limit 1`, [userId]);
      if (cur.rows[0] && cur.rows[0].password_hash) {
        const old = String(b.old_password || '');
        if (!old || !(await bcrypt.compare(old, cur.rows[0].password_hash))) {
          return fail(res, 401, '原密码不正确');
        }
      }
      const hash = await bcrypt.hash(String(b.password), 10);
      await dbQuery(`update public.app_users set password_hash=$1, updated_at=now() where id=$2`, [hash, userId]);
    }
    if (Array.isArray(b.security_answers) && b.security_answers.length) {
      for (const item of b.security_answers.slice(0, 3)) {
        const question = SECURITY_QUESTIONS.find((q) => q.id === item.question_id);
        const answer = String(item.answer || '').trim();
        if (!question || answer.length < 2) continue;
        const answerHash = await bcrypt.hash(answer, 10);
        await dbQuery(
          `insert into public.user_security_answers (user_id, question_id, question_text, answer_hash)
           values ($1,$2,$3,$4)
           on conflict (user_id, question_id) do update set answer_hash=excluded.answer_hash, question_text=excluded.question_text`,
          [userId, question.id, question.text, answerHash]
        );
      }
      await dbQuery(`update public.app_users set enabled_l1=true, updated_at=now() where id=$1`, [userId]);
    }
    let codes = [];
    if (b.enable_l2) {
      await dbQuery(`delete from public.recovery_codes where user_id=$1`, [userId]);
      for (let i = 0; i < 10; i++) {
        const code = genRecoveryCode();
        const codeHash = await bcrypt.hash(code, 10);
        await dbQuery(`insert into public.recovery_codes (user_id, code_hash) values ($1,$2)`, [userId, codeHash]);
        codes.push(code);
      }
      await dbQuery(`update public.app_users set enabled_l2=true, l2_fail_count=0, updated_at=now() where id=$1`, [userId]);
    }
    return ok(res, { codes, message: '安全设置已保存。恢复码仅显示这一次，请立即截图或抄写保存。' });
  } catch (e) {
    return fail(res, 500, '保存安全设置失败', { error: e.message });
  }
});

app.get('/api/auth/security/status', requireAuth, async (req, res) => {
  try {
    const u = await dbQuery(
      `select enabled_l1, enabled_l2, l1_locked_until, l2_locked from public.app_users where id=$1 limit 1`,
      [req.user.user_id]
    );
    const row = u.rows[0] || {};
    const answers = await dbQuery(
      `select question_id, question_text from public.user_security_answers where user_id=$1 order by id asc`,
      [req.user.user_id]
    );
    const codeCount = await dbQuery(
      `select count(*)::int as c from public.recovery_codes where user_id=$1 and status=0`,
      [req.user.user_id]
    );
    return ok(res, {
      enabled_l1: !!row.enabled_l1,
      enabled_l2: !!row.enabled_l2,
      l1_locked_until: row.l1_locked_until || null,
      l2_locked: !!row.l2_locked,
      answers: answers.rows,
      unused_recovery_codes: codeCount.rows[0] ? codeCount.rows[0].c : 0,
      questions: SECURITY_QUESTIONS
    });
  } catch (e) {
    return fail(res, 500, '获取安全设置失败', { error: e.message });
  }
});

// 忘记密码：根据账号返回可用重置方式
const resetSessions = new Map(); // session_token -> { user_id, account, questions, created }
// 重置流程限流：同一账号/IP 15 分钟内最多 5 次请求，防止滥用
const resetRateMap = new Map();
function resetRateLimited(account, ip) {
  const key = `${account || 'anon'}|${ip || ''}`;
  const now = Date.now();
  const entry = resetRateMap.get(key);
  if (!entry || now - entry.ts > 15 * 60 * 1000) {
    resetRateMap.set(key, { ts: now, count: 1 });
    if (resetRateMap.size > 5000) resetRateMap.clear();
    return false;
  }
  entry.count += 1;
  if (entry.count > 5) return true;
  entry.ts = now;
  return false;
}

app.post('/api/reset/start', async (req, res) => {
  try {
    const account = normalizeEmail(req.body?.account || req.body?.email || '');
    if (resetRateLimited(account, req.ip)) return fail(res, 429, '操作过于频繁，请 15 分钟后再试');
    const config = await getResetConfig();
    const find = account
      ? await dbQuery(
          `select id, display_name, enabled_l1, enabled_l2, l1_locked_until, l2_locked
           from public.app_users where lower(email)=lower($1) or phone=$1 limit 1`,
          [account]
        ).catch(() => ({ rows: [] }))
      : { rows: [] };
    const user = find.rows[0];
    if (!user) return ok(res, { methods: [], message: '若该账号存在，请按流程操作' });
    const sessionToken = crypto.randomBytes(16).toString('hex');
    let questions = [];
    if (user.enabled_l1 && !user.l1_locked_until) {
      const ans = await dbQuery(
        `select question_id, question_text from public.user_security_answers where user_id=$1 order by id asc`,
        [user.id]
      );
      const pool = ans.rows;
      if (pool.length >= 2) {
        const shuffled = pool.slice().sort(() => Math.random() - 0.5).slice(0, 2);
        questions = shuffled.map((q) => ({ question_id: q.question_id, question_text: q.question_text }));
      }
    }
    resetSessions.set(sessionToken, { user_id: user.id, account, questions, l1_done: 0, created: Date.now() });
    const methods = [];
    if (config.enable_l1 && user.enabled_l1) {
      methods.push({ type: 'l1', name: '安全问题验证', locked: !!user.l1_locked_until, remaining_seconds: user.l1_locked_until ? Math.max(0, Math.floor((new Date(user.l1_locked_until) - new Date()) / 1000)) : 0, has_questions: questions.length >= 2 });
    }
    if (config.enable_l2 && user.enabled_l2) {
      methods.push({ type: 'l2', name: '备用恢复码', locked: !!user.l2_locked, remaining_seconds: 0 });
    }
    if (config.enable_l3) methods.push({ type: 'l3', name: '人工客服审核', locked: false, remaining_seconds: 0 });
    return ok(res, { session_token: sessionToken, methods, questions, l3_enabled: config.enable_l3 });
  } catch (e) {
    return fail(res, 500, '获取重置方式失败', { error: e.message });
  }
});

function getResetSession(sessionToken, res) {
  const s = sessionToken && resetSessions.get(sessionToken);
  if (!s) { fail(res, 400, '会话无效或已过期，请重新发起'); return null; }
  if (Date.now() - s.created > 30 * 60 * 1000) { resetSessions.delete(sessionToken); fail(res, 400, '会话已过期，请重新发起'); return null; }
  return s;
}

// L1：验证安全问题（逐题）
app.post('/api/reset/l1/verify', async (req, res) => {
  try {
    const rs = req.body?.session_token && resetSessions.get(req.body.session_token);
    if (resetRateLimited(rs ? rs.account : '', req.ip)) return fail(res, 429, '操作过于频繁，请 15 分钟后再试');
    const s = getResetSession(req.body?.session_token, res);
    if (!s) return;
    const config = await getResetConfig();
    const u = await dbQuery(
      `select l1_fail_count, l1_locked_until from public.app_users where id=$1 limit 1`,
      [s.user_id]
    );
    const user = u.rows[0];
    if (!user) return fail(res, 404, '账号不存在');
    if (user.l1_locked_until && new Date(user.l1_locked_until) > new Date()) {
      return fail(res, 403, '安全问题验证已锁定，请稍后再试或使用其他方式');
    }
    const question = s.questions[s.l1_done];
    if (!question) return fail(res, 400, '没有待验证的问题');
    if (String(req.body?.question_id) !== question.question_id) return fail(res, 400, '问题不匹配，请重新发起');
    const ans = await dbQuery(
      `select answer_hash from public.user_security_answers where user_id=$1 and question_id=$2 limit 1`,
      [s.user_id, question.question_id]
    );
    const okMatch = ans.rows[0] && await bcrypt.compare(String(req.body?.answer || '').trim(), ans.rows[0].answer_hash);
    if (!okMatch) {
      const fails = (user.l1_fail_count || 0) + 1;
      if (fails >= config.l1_threshold) {
        await dbQuery(`update public.app_users set l1_fail_count=0, l1_locked_until=now()+interval '24 hours' where id=$1`, [s.user_id]);
        await resetLog(s.user_id, 'l1_verify', 'locked', { question_id: question.question_id }, req);
        return fail(res, 403, '安全问题验证失败次数过多，该方式已锁定 24 小时，请使用其他方式');
      }
      await dbQuery(`update public.app_users set l1_fail_count=$1 where id=$2`, [fails, s.user_id]);
      await resetLog(s.user_id, 'l1_verify', 'fail', { question_id: question.question_id }, req);
      return fail(res, 400, `答案错误，剩余尝试次数：${config.l1_threshold - fails} 次`);
    }
    s.l1_done += 1;
    await resetLog(s.user_id, 'l1_verify', 'success', { question_id: question.question_id }, req);
    if (s.l1_done >= 2) {
      await dbQuery(`update public.app_users set l1_fail_count=0 where id=$1`, [s.user_id]);
      return ok(res, { passed: true, is_complete: true, message: '身份验证通过，请设置新密码' });
    }
    const next = s.questions[s.l1_done];
    return ok(res, { passed: true, is_complete: false, next_question: next, message: '回答正确，请回答下一题' });
  } catch (e) {
    return fail(res, 500, '验证失败', { error: e.message });
  }
});

// L2：验证恢复码
app.post('/api/reset/l2/verify', async (req, res) => {
  try {
    const rs = req.body?.session_token && resetSessions.get(req.body.session_token);
    if (resetRateLimited(rs ? rs.account : '', req.ip)) return fail(res, 429, '操作过于频繁，请 15 分钟后再试');
    const s = getResetSession(req.body?.session_token, res);
    if (!s) return;
    const config = await getResetConfig();
    const u = await dbQuery(`select l2_fail_count, l2_locked from public.app_users where id=$1 limit 1`, [s.user_id]);
    const user = u.rows[0];
    if (!user) return fail(res, 404, '账号不存在');
    if (user.l2_locked) return fail(res, 403, '恢复码验证已锁定，请联系客服人工重置');
    const code = String(req.body?.code || '').toUpperCase().trim();
    const codes = await dbQuery(
      `select id, code_hash, status from public.recovery_codes where user_id=$1 order by id asc`,
      [s.user_id]
    );
    let matched = null;
    for (const row of codes.rows) {
      if (row.status === 0 && await bcrypt.compare(code, row.code_hash)) { matched = row; break; }
    }
    if (!matched) {
      const fails = (user.l2_fail_count || 0) + 1;
      if (fails >= config.l2_threshold) {
        await dbQuery(`update public.app_users set l2_fail_count=0, l2_locked=true where id=$1`, [s.user_id]);
        await resetLog(s.user_id, 'l2_verify', 'locked', {}, req);
        return fail(res, 403, '恢复码验证失败次数过多，该方式已锁定，请联系客服人工重置');
      }
      await dbQuery(`update public.app_users set l2_fail_count=$1 where id=$2`, [fails, s.user_id]);
      await resetLog(s.user_id, 'l2_verify', 'fail', {}, req);
      return fail(res, 400, `恢复码错误，剩余尝试次数：${config.l2_threshold - fails} 次`);
    }
    await dbQuery(`update public.recovery_codes set status=1, used_at=now() where id=$1`, [matched.id]);
    const newCode = genRecoveryCode();
    await dbQuery(`insert into public.recovery_codes (user_id, code_hash) values ($1,$2)`, [s.user_id, await bcrypt.hash(newCode, 10)]);
    await dbQuery(`update public.app_users set l2_fail_count=0 where id=$1`, [s.user_id]);
    await resetLog(s.user_id, 'l2_verify', 'success', {}, req);
    return ok(res, { passed: true, message: '恢复码验证通过，请设置新密码' });
  } catch (e) {
    return fail(res, 500, '验证失败', { error: e.message });
  }
});

// L3：提交人工审核申请（校友信息，不含身份证）
app.post('/api/reset/l3/submit', async (req, res) => {
  try {
    const rs = req.body?.session_token && resetSessions.get(req.body.session_token);
    if (resetRateLimited(rs ? rs.account : '', req.ip)) return fail(res, 429, '操作过于频繁，请 15 分钟后再试');
    const s = getResetSession(req.body?.session_token, res);
    if (!s) return;
    const u = await dbQuery(
      `select u.display_name, u.email, u.phone, p.graduation_year, p.class_name, p.homeroom_teacher
       from public.app_users u
       left join public.alumni_profiles p on p.user_id = u.id
       where u.id=$1 limit 1`,
      [s.user_id]
    );
    if (!u.rows[0]) return fail(res, 404, '账号不存在');
    const b = req.body || {};
    const info = {
      real_name: String(b.real_name || '').trim(),
      phone_last4: String(b.phone_last4 || '').trim(),
      graduation_year: String(b.graduation_year || '').trim(),
      teacher_name: String(b.teacher_name || '').trim(),
      description: String(b.description || '').trim()
    };
    if (!info.real_name || !info.phone_last4) return fail(res, 400, '请填写姓名和手机号后四位');
    const pending = await dbQuery(`select id from public.reset_tickets where user_id=$1 and status='pending' limit 1`, [s.user_id]);
    if (pending.rows[0]) return fail(res, 400, '您已有一个待审核的申请，请耐心等待');
    const ticketNo = `RST-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}-${String(Math.floor(1000 + Math.random() * 9000))}`;
    await dbQuery(
      `insert into public.reset_tickets (ticket_no, user_id, info, status) values ($1,$2,$3,'pending')`,
      [ticketNo, s.user_id, JSON.stringify(info)]
    );
    await resetLog(s.user_id, 'l3_submit', 'success', { ticket_no: ticketNo }, req);
    return ok(res, { ticket_no: ticketNo, message: '申请已提交，请等待管理员审核（预计 1~4 小时）' });
  } catch (e) {
    return fail(res, 500, '提交失败', { error: e.message });
  }
});

// L3：使用管理员审核通过后生成的临时重置码
app.post('/api/reset/l3/use', async (req, res) => {
  try {
    const rs = req.body?.session_token && resetSessions.get(req.body.session_token);
    if (resetRateLimited(rs ? rs.account : '', req.ip)) return fail(res, 429, '操作过于频繁，请 15 分钟后再试');
    const s = getResetSession(req.body?.session_token, res);
    if (!s) return;
    const code = String(req.body?.code || '').trim();
    const t = await dbQuery(
      `select id, status, reset_code, token_expire from public.reset_tickets
       where user_id=$1 and status='approved' and reset_code=$2 order by id desc limit 1`,
      [s.user_id, code]
    );
    const row = t.rows[0];
    if (!row) return fail(res, 400, '重置码无效，请确认管理员提供的重置码');
    if (row.token_expire && new Date(row.token_expire) < new Date()) return fail(res, 400, '重置码已过期，请重新联系管理员');
    await dbQuery(`update public.reset_tickets set reset_token='used', reset_at=now() where id=$1`, [row.id]);
    return ok(res, { passed: true, message: '重置码验证通过，请设置新密码' });
  } catch (e) {
    return fail(res, 500, '验证失败', { error: e.message });
  }
});

// 重置成功：设置新密码
app.post('/api/reset/confirm', async (req, res) => {
  try {
    const rs = req.body?.session_token && resetSessions.get(req.body.session_token);
    if (resetRateLimited(rs ? rs.account : '', req.ip)) return fail(res, 429, '操作过于频繁，请 15 分钟后再试');
    const s = getResetSession(req.body?.session_token, res);
    if (!s) return;
    const password = String(req.body?.password || '');
    if (password.length < 8) return fail(res, 400, '密码至少 8 位');
    const hash = await bcrypt.hash(password, 10);
    const u = await dbQuery(`select email, phone from public.app_users where id=$1 limit 1`, [s.user_id]);
    await dbQuery(
      `update public.app_users set password_hash=$1, updated_at=now()
       where id=$2 or (email is not null and lower(email)=lower($3)) or (phone is not null and phone=$4)`,
      [hash, s.user_id, u.rows[0]?.email || '', u.rows[0]?.phone || null]
    );
    await resetLog(s.user_id, 'reset_success', 'success', {}, req);
    resetSessions.delete(req.body?.session_token);
    return ok(res, { message: '密码已重置成功，请用新密码登录' });
  } catch (e) {
    return fail(res, 500, '重置失败', { error: e.message });
  }
});

// 管理员：重置配置
app.get('/api/admin/reset/config', requireAuth, requireAdmin, async (req, res) => {
  return ok(res, { config: await getResetConfig() });
});

app.put('/api/admin/reset/config', requireAuth, requireSuperAdmin, async (req, res) => {
  try {
    const b = req.body || {};
    const value = JSON.stringify({
      enable_l1: b.enable_l1 !== false,
      enable_l2: b.enable_l2 !== false,
      enable_l3: b.enable_l3 === true,
      l1_threshold: Number(b.l1_threshold) || 3,
      l2_threshold: Number(b.l2_threshold) || 5
    });
    await dbQuery(
      `insert into public.system_settings (key, value, updated_at) values ('reset_config',$1,now())
       on conflict (key) do update set value=excluded.value, updated_at=now()`,
      [value]
    );
    return ok(res, { message: '重置配置已保存' });
  } catch (e) {
    return fail(res, 500, '保存配置失败', { error: e.message });
  }
});

// 管理员：重置工单
app.get('/api/admin/reset/tickets', requireAuth, requireAdmin, async (req, res) => {
  try {
    const r = await dbQuery(
      `select t.*, u.display_name, u.email, u.phone
       from public.reset_tickets t
       left join public.app_users u on u.id = t.user_id
       order by t.created_at desc limit 200`
    );
    return ok(res, { items: r.rows });
  } catch (e) {
    return fail(res, 500, '获取工单失败', { error: e.message });
  }
});

app.post('/api/admin/reset/tickets/:id/approve', requireAuth, requireSuperAdmin, async (req, res) => {
  try {
    const id = parsePositiveInt(req.params.id, 0);
    const resetCode = genRecoveryCode().replace('-', '').slice(0, 8);
    const r = await dbQuery(
      `update public.reset_tickets set status='approved', reviewer_id=$1, reset_code=$2, token_expire=now()+interval '10 minutes', reviewed_at=now()
       where id=$3 returning *`,
      [req.user.admin_id, resetCode, id]
    );
    if (!r.rows[0]) return fail(res, 404, '工单不存在');
    await dbQuery(
      `insert into public.notifications (user_id, title, content, link)
       values ($1,'密码重置申请已通过','管理员已审核通过您的密码重置申请。重置码：'||$2||'（10 分钟内有效）。请回到「忘记密码」页面选择人工客服方式并输入该重置码。','account.html')`,
      [r.rows[0].user_id, resetCode]
    ).catch(() => {});
    return ok(res, { reset_code: resetCode, message: `已通过，重置码：${resetCode}（10 分钟内有效）` });
  } catch (e) {
    return fail(res, 500, '审核失败', { error: e.message });
  }
});

app.post('/api/admin/reset/tickets/:id/reject', requireAuth, requireSuperAdmin, async (req, res) => {
  try {
    const id = parsePositiveInt(req.params.id, 0);
    const reason = String(req.body?.reason || '资料不符').trim();
    const r = await dbQuery(
      `update public.reset_tickets set status='rejected', reviewer_id=$1, reject_reason=$2, reviewed_at=now()
       where id=$3 returning *`,
      [req.user.admin_id, reason, id]
    );
    if (!r.rows[0]) return fail(res, 404, '工单不存在');
    await dbQuery(
      `insert into public.notifications (user_id, title, content)
       values ($1,'密码重置申请被拒绝','您的密码重置申请已被拒绝：$2。如有疑问请联系管理员。','account.html')`,
      [r.rows[0].user_id, reason]
    ).catch(() => {});
    return ok(res, { message: '已拒绝该申请' });
  } catch (e) {
    return fail(res, 500, '审核失败', { error: e.message });
  }
});

// ==================== 电子邮件系统 API ====================

// 我的校友邮箱账号（不存在则自动生成）
app.get('/api/mail/account', requireAuth, requireAlumni, async (req, res) => {
  try {
    const account = await getOrCreateMailAccount(req.user.user_id);
    return ok(res, { account });
  } catch (e) {
    return fail(res, 500, '获取邮箱账号失败', { error: e.message });
  }
});

// 收件箱
app.get('/api/mail/inbox', requireAuth, requireAlumni, async (req, res) => {
  try {
    const me = req.user.user_id;
    const r = await dbQuery(
      `select m.id, m.sender_user_id, m.sender_address, m.sender_name, m.subject, m.body, m.priority,
              m.read_receipt, m.sent_at, r.is_read, r.read_at, r.kind
       from public.alumni_mails m
       join public.alumni_mail_recipients r on r.mail_id = m.id
       where r.user_id = $1
       order by m.sent_at desc
       limit 200`,
      [me]
    );
    const unreadR = await dbQuery(
      `select count(*)::int as c from public.alumni_mail_recipients r
       join public.alumni_mails m on m.id = r.mail_id
       where r.user_id=$1 and r.is_read=false`,
      [me]
    );
    const list = r.rows.map(x => ({
      id: x.id, from: x.sender_name, from_address: x.sender_address,
      subject: x.subject, body: x.body, priority: x.priority,
      read_receipt: x.read_receipt, sent_at: x.sent_at,
      is_read: x.is_read, read_at: x.read_at, kind: x.kind
    }));
    return ok(res, { mails: list, unread_count: (unreadR.rows[0] && unreadR.rows[0].c) || 0 });
  } catch (e) {
    return fail(res, 500, '获取收件箱失败', { error: e.message });
  }
});

// 已发送（含每个收件人的已读状态）
app.get('/api/mail/sent', requireAuth, requireAlumni, async (req, res) => {
  try {
    const me = req.user.user_id;
    const r = await dbQuery(
      `select m.id, m.subject, m.sent_at, m.read_receipt,
              coalesce(json_agg(
                json_build_object('name', r.name, 'address', r.address, 'kind', r.kind, 'is_read', r.is_read, 'read_at', r.read_at)
                order by r.id
              ) filter (where r.id is not null), '[]') as recipients
       from public.alumni_mails m
       left join public.alumni_mail_recipients r on r.mail_id = m.id
       where m.sender_user_id = $1
       group by m.id
       order by m.sent_at desc
       limit 200`,
      [me]
    );
    const list = r.rows.map(x => {
      const recips = x.recipients || [];
      const toList = recips.filter(q => q.kind === 'to');
      return {
        id: x.id, subject: x.subject, sent_at: x.sent_at, read_receipt: x.read_receipt,
        recipients: recips,
        to_count: toList.length,
        read_count: recips.filter(q => q.is_read).length,
        to_display: toList.map(q => q.name || q.address).join('、') || '无收件人'
      };
    });
    return ok(res, { mails: list });
  } catch (e) {
    return fail(res, 500, '获取已发送失败', { error: e.message });
  }
});

// 未读邮件数（badge 用）
app.get('/api/mail/unread-count', requireAuth, requireAlumni, async (req, res) => {
  try {
    const r = await dbQuery(
      `select count(*)::int as c from public.alumni_mail_recipients r
       join public.alumni_mails m on m.id = r.mail_id
       where r.user_id=$1 and r.is_read=false`,
      [req.user.user_id]
    );
    return ok(res, { unread_count: (r.rows[0] && r.rows[0].c) || 0 });
  } catch (e) {
    return fail(res, 500, '获取未读数失败', { error: e.message });
  }
});

// ---------- 草稿箱 ----------
function safeParseJson(s) { try { const v = JSON.parse(s); return Array.isArray(v) ? v : []; } catch (_) { return []; } }

// 保存草稿（draft_id 存在时更新，否则新建）
app.post('/api/mail/drafts', requireAuth, requireAlumni, async (req, res) => {
  try {
    const b = req.body || {};
    const uid = req.user.user_id;
    const toList = JSON.stringify(Array.isArray(b.to) ? b.to : []);
    const ccList = JSON.stringify(Array.isArray(b.cc) ? b.cc : []);
    const subject = String(b.subject || '').trim();
    const body = String(b.body || '');
    const priority = b.priority === 'urgent' ? 'urgent' : 'normal';
    const readReceipt = b.read_receipt !== false;
    const draftId = b.draft_id ? Number(b.draft_id) : null;
    if (draftId) {
      await dbQuery(
        `update public.alumni_mail_drafts
         set to_list=$1, cc_list=$2, subject=$3, body=$4, priority=$5, read_receipt=$6, updated_at=now()
         where id=$7 and owner_user_id=$8`,
        [toList, ccList, subject, body, priority, readReceipt, draftId, uid]
      );
      return ok(res, { draft_id: draftId });
    }
    const ins = await dbQuery(
      `insert into public.alumni_mail_drafts (owner_user_id, to_list, cc_list, subject, body, priority, read_receipt)
       values ($1,$2,$3,$4,$5,$6,$7) returning id`,
      [uid, toList, ccList, subject, body, priority, readReceipt]
    );
    return ok(res, { draft_id: ins.rows[0].id });
  } catch (e) { return fail(res, 500, '保存草稿失败'); }
});

// 草稿列表
app.get('/api/mail/drafts', requireAuth, requireAlumni, async (req, res) => {
  try {
    const uid = req.user.user_id;
    const r = await dbQuery(
      `select id, to_list, cc_list, subject, body, priority, read_receipt, updated_at
       from public.alumni_mail_drafts
       where owner_user_id=$1
       order by updated_at desc`,
      [uid]
    );
    const items = (r.rows || []).map(x => ({
      id: x.id,
      to: safeParseJson(x.to_list) || [],
      cc: safeParseJson(x.cc_list) || [],
      subject: x.subject || '',
      body: x.body || '',
      priority: x.priority || 'normal',
      read_receipt: !!x.read_receipt,
      updated_at: x.updated_at
    }));
    return ok(res, { drafts: items });
  } catch (e) { return fail(res, 500, '读取草稿失败'); }
});

// 单条草稿
app.get('/api/mail/drafts/:id', requireAuth, requireAlumni, async (req, res) => {
  try {
    const uid = req.user.user_id;
    const id = Number(req.params.id);
    const r = await dbQuery(
      `select id, to_list, cc_list, subject, body, priority, read_receipt, updated_at
       from public.alumni_mail_drafts where id=$1 and owner_user_id=$2`,
      [id, uid]
    );
    if (!r.rows[0]) return fail(res, 404, '草稿不存在');
    const x = r.rows[0];
    return ok(res, { draft: {
      id: x.id,
      to: safeParseJson(x.to_list) || [],
      cc: safeParseJson(x.cc_list) || [],
      subject: x.subject || '',
      body: x.body || '',
      priority: x.priority || 'normal',
      read_receipt: !!x.read_receipt,
      updated_at: x.updated_at
    }});
  } catch (e) { return fail(res, 500, '读取草稿失败'); }
});

// 删除草稿
app.delete('/api/mail/drafts/:id', requireAuth, requireAlumni, async (req, res) => {
  try {
    const uid = req.user.user_id;
    const id = Number(req.params.id);
    await dbQuery(`delete from public.alumni_mail_drafts where id=$1 and owner_user_id=$2`, [id, uid]);
    return ok(res, { deleted: true });
  } catch (e) { return fail(res, 500, '删除草稿失败'); }
});

// 发信
app.post('/api/mail/send', requireAuth, requireAlumni, async (req, res) => {
  try {
    const b = req.body || {};
    const subject = String(b.subject || '').trim();
    const body = String(b.body || '');
    const readReceipt = b.read_receipt === true;
    const toInput = Array.isArray(b.to) ? b.to : [];
    const ccInput = Array.isArray(b.cc) ? b.cc : [];
    if (!toInput.length) return fail(res, 400, '请填写收件人');
    // ===== 定时发送 / 阅后即焚 / 口令加密 参数 =====
    const scheduledAt = b.scheduled_at ? new Date(b.scheduled_at) : null;
    const burnLimit = b.burn_read_limit != null && b.burn_read_limit !== '' ? Math.min(99, Math.max(1, Number(b.burn_read_limit))) : null;
    const burnExpire = b.burn_expire_at ? new Date(b.burn_expire_at) : null;
    const viewPwd = b.view_password ? String(b.view_password) : null;
    const savePwd = b.save_password === true;
    const isScheduled = !!(scheduledAt && scheduledAt.getTime() > Date.now() + 1000);
    if (scheduledAt && isScheduled === false && scheduledAt.getTime() < Date.now() - 60000) {
      return fail(res, 400, '定时发送时间已过期，请重新选择');
    }
    let pwdHash = null, pwdPlain = null;
    if (viewPwd) {
      pwdHash = bcrypt.hashSync(viewPwd, 8);
      pwdPlain = savePwd ? viewPwd : null;
    }
    const myAccount = await getOrCreateMailAccount(req.user.user_id);
    const toList = [];
    for (const item of toInput) {
      const email = typeof item === 'string' ? item : (item && (item.email || item.address));
      const r = await resolveMailRecipient(email);
      if (r) toList.push({ ...r, name: (typeof item === 'object' && item.name) || r.name });
    }
    const ccList = [];
    for (const item of ccInput) {
      const email = typeof item === 'string' ? item : (item && (item.email || item.address));
      const r = await resolveMailRecipient(email);
      if (r) ccList.push({ ...r, name: (typeof item === 'object' && item.name) || r.name });
    }
    if (!toList.length) return fail(res, 400, '没有可用的有效收件人邮箱');
    const ins = await dbQuery(
      `insert into public.alumni_mails
        (sender_user_id, sender_address, sender_name, subject, body, priority, read_receipt,
         status, scheduled_at, burn_read_limit, burn_expire_at, view_password, view_password_plain, save_password)
       values ($1,$2,$3,$4,$5,'normal',$6,$7,$8,$9,$10,$11,$12,$13) returning id`,
      [req.user.user_id, myAccount.mail_address, myAccount.display_name, subject, body, readReceipt,
       isScheduled ? 'scheduled' : 'sent', isScheduled ? scheduledAt : null,
       burnLimit, burnExpire, pwdHash, pwdPlain, savePwd]
    );
    const mailId = ins.rows[0].id;
    for (const item of [...toList.map(x => ({ ...x, kind: 'to' })), ...ccList.map(x => ({ ...x, kind: 'cc' }))]) {
      await dbQuery(
        `insert into public.alumni_mail_recipients (mail_id, user_id, address, name, kind)
         values ($1,$2,$3,$4,$5)
         on conflict (mail_id, address, kind) do nothing`,
        [mailId, item.user_id, item.address, item.name || null, item.kind]
      ).catch(() => {});
    }
    if (isScheduled) {
      return ok(res, { mail_id: mailId, scheduled: true, message: '邮件已定时，将在 ' + scheduledAt.toISOString() + ' 自动投递' });
    }
    // ===== 外部邮箱：真实外发（优先 Resend API，其次 SMTP；免费通道） =====
    const externalList = [...toList.map(x => ({ ...x, kind: 'to' })), ...ccList.map(x => ({ ...x, kind: 'cc' }))]
      .filter(x => !x.user_id && !/@xinhaigaoren\.org\.cn$/i.test(x.address));
    let smtpMsg = null;
    if (externalList.length) {
      const resendKey = process.env.RESEND_API_KEY;
      const resendFrom = process.env.RESEND_FROM || '';
      if (resendKey && resendFrom) {
        try {
          const ctrl = new AbortController();
          const t = setTimeout(() => ctrl.abort(), 30000);
          const resp = await fetch('https://api.resend.com/emails', {
            method: 'POST',
            headers: {
              'Authorization': 'Bearer ' + resendKey,
              'Content-Type': 'application/json'
            },
            body: JSON.stringify({
              from: `"${myAccount.display_name || '新海高人校友'}" <${resendFrom}>`,
              to: externalList.map(x => x.address),
              subject: subject || '（无主题）',
              text: body
            }),
            signal: ctrl.signal
          });
          clearTimeout(t);
          const j = await resp.json().catch(() => ({}));
          if (resp.ok) {
            smtpMsg = '外部收件人已通过 Resend 发送';
          } else {
            console.error('[resend] send failed:', resp.status, JSON.stringify(j));
            smtpMsg = '外部收件人 Resend 发送失败：' + (j.message || ('HTTP ' + resp.status));
          }
        } catch (e) {
          console.error('[resend] send error:', (e && e.message) || e);
          smtpMsg = '外部收件人 Resend 发送失败：' + ((e && e.message) || '未知错误');
        }
      } else if (nodemailer && process.env.SMTP_USER && process.env.SMTP_PASS) {
        try {
          const smtpPort = Number(process.env.SMTP_PORT || 465);
          const transporter = nodemailer.createTransport({
            host: process.env.SMTP_HOST || 'smtp.qq.com',
            port: smtpPort,
            secure: smtpPort === 465,
            requireTLS: smtpPort !== 465,
            auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
            connectionTimeout: 25000,
            greetingTimeout: 25000,
            socketTimeout: 35000
          });
          await transporter.sendMail({
            from: `"${myAccount.display_name || '新海高人校友'}" <${process.env.SMTP_USER}>`,
            to: externalList.map(x => x.address).join(', '),
            subject: subject || '（无主题）',
            text: body
          });
          smtpMsg = '外部收件人已通过 SMTP 发送';
        } catch (e) {
          console.error('[smtp] external send failed:', (e && e.message) || e, e && e.response && (' | response: ' + e.response));
          smtpMsg = '外部收件人 SMTP 发送失败：' + (e && e.message ? e.message : '未知错误');
        }
      } else {
        smtpMsg = '外部收件人未真实外发（未配置 Resend/SMTP）';
      }
    }
    return ok(res, { mail_id: mailId, message: smtpMsg ? '邮件已发送（' + smtpMsg + '）' : '邮件已发送', external: smtpMsg });
  } catch (e) {
    return fail(res, 500, '发送失败', { error: e.message });
  }
});

// 个人通讯录 + 校友联系人（按用户缓存 30s，避免免费库多轮查询慢）
const contactsCache = new Map();
const CONTACTS_TTL = 30000;
app.get('/api/mail/contacts', requireAuth, requireAlumni, async (req, res) => {
  try {
    const me = req.user.user_id;
    const cc = contactsCache.get(String(me));
    if (cc && Date.now() - cc.at < CONTACTS_TTL) return ok(res, cc.data);
    const my = await dbQuery(
      `select * from public.alumni_contacts where owner_user_id=$1 order by group_name, name`,
      [me]
    );
    // 以管理员审批数据（alumni_verifications approved）为准，不合并同名，排除自己（含按手机号）
    let myPhone = null;
    try {
      const mp = await dbQuery(`select phone from public.app_users where id=$1`, [me]);
      if (mp.rows[0]) myPhone = mp.rows[0].phone;
    } catch (_) {}
    const alumni = await dbQuery(
      `select v.id as ver_id, v.user_id, v.name, v.graduation_year, v.current_city,
              a.mail_address
       from public.alumni_verifications v
       left join public.alumni_mail_accounts a on a.user_id = v.user_id
       where v.status = 'approved' and (v.user_id is null or v.user_id <> $1)
         and (v.phone is null or $2::text is null or v.phone <> $2)
       order by v.name`,
      [me, myPhone]
    );
    // 批量：未绑定账号的按同名匹配已认证校友账号（排除自己）
    const rows = alumni.rows;
    const needMatch = rows.filter(x => !x.user_id).map(x => (x.name || '').trim()).filter(Boolean);
    const nameToUid = {};
    if (needMatch.length) {
      try {
        const mr = await dbQuery(
          `select u.id, u.display_name from public.app_users u
           where u.role='alumni' and u.id <> $1 and lower(u.display_name) = any($2::text[])
           order by u.id`,
          [me, needMatch.map(n => n.toLowerCase())]
        );
        for (const r of mr.rows) { if (!(r.display_name in nameToUid)) nameToUid[r.display_name] = r.id; }
      } catch (_) {}
    }
    // 批量：缺失邮箱的账号一次性补建
    const needAcct = [];
    for (const x of rows) {
      if (!x.user_id && nameToUid[x.name]) x.user_id = nameToUid[x.name];
      if (x.user_id && !x.mail_address) needAcct.push(x.user_id);
    }
    if (needAcct.length) {
      try {
        const ur = await dbQuery(
          `select u.id, u.display_name, p.graduation_year, p.enrollment_year, u.created_at
           from public.app_users u left join public.alumni_profiles p on p.user_id=u.id
           where u.id = any($1::bigint[])`,
          [needAcct]
        );
        const usedRows = await dbQuery(`select lower(mail_address) as a from public.alumni_mail_accounts`);
        const used = new Set(usedRows.rows.map(r => r.a));
        for (const row of ur.rows) {
          const initials = nameInitials(row.display_name) || 'xy';
          let year = String(row.graduation_year || row.enrollment_year || '').trim().replace(/[^\d]/g, '');
          if (year.length >= 4) year = year.slice(-2);
          if (!year) year = String(new Date(row.created_at || Date.now()).getFullYear()).slice(-2);
          let base = `${initials}${year}`;
          let address = `${base}@xinhaigaoren.org.cn`;
          let idx = 1;
          while (used.has(address.toLowerCase())) { idx += 1; address = `${base}${idx}@xinhaigaoren.org.cn`; }
          used.add(address.toLowerCase());
          await dbQuery(
            `insert into public.alumni_mail_accounts (user_id, mail_address, display_name)
             values ($1,$2,$3) on conflict (user_id) do nothing`,
            [row.id, address, row.display_name]
          ).catch(() => {});
        }
        const re = await dbQuery(
          `select user_id, mail_address from public.alumni_mail_accounts where user_id = any($1::bigint[])`,
          [needAcct]
        );
        const addrByUid = {};
        re.rows.forEach(r => { addrByUid[String(r.user_id)] = r.mail_address; });
        for (const x of rows) { if (x.user_id && addrByUid[String(x.user_id)]) x.mail_address = addrByUid[String(x.user_id)]; }
      } catch (_) {}
    }
    const alumniList = [];
    for (const x of rows) {
      alumniList.push({
        name: x.name || '校友',
        email: x.mail_address || '',
        city: x.current_city || '',
        graduation_year: x.graduation_year || ''
      });
    }
    const groups = {};
    for (const c of my.rows) {
      const g = c.group_name || '未分组联系人';
      if (!groups[g]) groups[g] = [];
      groups[g].push({ id: c.id, name: c.name, email: c.email, phone: c.phone, note: c.note });
    }
    const result = {
      personal: my.rows,
      groups,
      alumni: alumniList
    };
    contactsCache.set(String(me), { at: Date.now(), data: result });
    return ok(res, result);
  } catch (e) {
    return fail(res, 500, '获取通讯录失败', { error: e.message });
  }
});

// 新增个人联系人
app.post('/api/mail/contacts', requireAuth, requireAlumni, async (req, res) => {
  try {
    const b = req.body || {};
    const name = String(b.name || '').trim();
    if (!name) return fail(res, 400, '联系人姓名不能为空');
    const ins = await dbQuery(
      `insert into public.alumni_contacts (owner_user_id, name, email, phone, group_name, note)
       values ($1,$2,$3,$4,$5,$6) returning *`,
      [req.user.user_id, name, String(b.email || '').trim() || null, String(b.phone || '').trim() || null, String(b.group_name || '未分组联系人').trim(), String(b.note || '').trim() || null]
    );
    return ok(res, { contact: ins.rows[0], message: '联系人已添加' });
  } catch (e) {
    return fail(res, 500, '添加联系人失败', { error: e.message });
  }
});

// 删除个人联系人
app.delete('/api/mail/contacts/:id', requireAuth, requireAlumni, async (req, res) => {
  try {
    const id = Number(req.params.id);
    await dbQuery(`delete from public.alumni_contacts where id=$1 and owner_user_id=$2`, [id, req.user.user_id]);
    contactsCache.delete(String(req.user.user_id));
    return ok(res, { message: '联系人已删除' });
  } catch (e) {
    return fail(res, 500, '删除联系人失败', { error: e.message });
  }
});

// ===== 通讯录分组管理 =====

// 联系组列表（空组来自分组表 + 有联系人的组聚合），带数量
app.get('/api/mail/contact-groups', requireAuth, requireAlumni, async (req, res) => {
  try {
    const me = req.user.user_id;
    const g = await dbQuery(
      `select group_name from public.alumni_contact_groups where owner_user_id=$1 order by id`,
      [me]
    );
    const c = await dbQuery(
      `select group_name, count(*)::int as cnt from public.alumni_contacts
       where owner_user_id=$1 group by group_name`,
      [me]
    );
    const cntMap = {};
    (c.rows || []).forEach(r => { cntMap[r.group_name] = r.cnt; });
    const names = new Set([...(g.rows || []).map(r => r.group_name), ...Object.keys(cntMap)]);
    const list = [];
    names.forEach(n => list.push({ name: n, count: cntMap[n] || 0 }));
    // 排序：未分组联系人放最后
    list.sort((a, b) => (a.name === '未分组联系人' ? 1 : 0) - (b.name === '未分组联系人' ? 1 : 0));
    return ok(res, { groups: list, total: Object.values(cntMap).reduce((s, n) => s + n, 0) });
  } catch (e) {
    return fail(res, 500, '获取联系组失败', { error: e.message });
  }
});

// 新建联系组（空组）
app.post('/api/mail/contact-groups', requireAuth, requireAlumni, async (req, res) => {
  try {
    const name = String((req.body || {}).name || '').trim();
    if (!name) return fail(res, 400, '联系组名称不能为空');
    if (name === '未分组联系人') return fail(res, 400, '不能使用该组名');
    const ins = await dbQuery(
      `insert into public.alumni_contact_groups (owner_user_id, group_name)
       values ($1,$2) on conflict (owner_user_id, group_name) do nothing returning id`,
      [req.user.user_id, name]
    );
    if (!ins.rows[0]) return fail(res, 400, '该联系组已存在');
    contactsCache.delete(String(req.user.user_id));
    return ok(res, { message: '联系组已创建' });
  } catch (e) {
    return fail(res, 500, '创建联系组失败', { error: e.message });
  }
});

// 重命名联系组
app.put('/api/mail/contact-groups/:name', requireAuth, requireAlumni, async (req, res) => {
  try {
    const oldName = decodeURIComponent(req.params.name);
    const newName = String((req.body || {}).name || '').trim();
    if (!newName) return fail(res, 400, '新组名不能为空');
    if (newName === '未分组联系人') return fail(res, 400, '不能使用该组名');
    const me = req.user.user_id;
    await dbQuery(
      `update public.alumni_contact_groups set group_name=$3 where owner_user_id=$1 and group_name=$2`,
      [me, oldName, newName]
    ).catch(() => {});
    await dbQuery(
      `update public.alumni_contacts set group_name=$3 where owner_user_id=$1 and group_name=$2`,
      [me, oldName, newName]
    ).catch(() => {});
    contactsCache.delete(String(me));
    return ok(res, { message: '联系组已重命名' });
  } catch (e) {
    return fail(res, 500, '重命名失败', { error: e.message });
  }
});

// 删除联系组（组内联系人归为未分组）
app.delete('/api/mail/contact-groups/:name', requireAuth, requireAlumni, async (req, res) => {
  try {
    const name = decodeURIComponent(req.params.name);
    const me = req.user.user_id;
    if (name === '未分组联系人') return fail(res, 400, '未分组联系人不能删除');
    await dbQuery(`delete from public.alumni_contact_groups where owner_user_id=$1 and group_name=$2`, [me, name]).catch(() => {});
    await dbQuery(
      `update public.alumni_contacts set group_name='未分组联系人' where owner_user_id=$1 and group_name=$2`,
      [me, name]
    ).catch(() => {});
    contactsCache.delete(String(me));
    return ok(res, { message: '联系组已删除' });
  } catch (e) {
    return fail(res, 500, '删除联系组失败', { error: e.message });
  }
});

// 清空联系组（删除组内所有联系人）
app.delete('/api/mail/contact-groups/:name/clear', requireAuth, requireAlumni, async (req, res) => {
  try {
    const name = decodeURIComponent(req.params.name);
    const me = req.user.user_id;
    const del = await dbQuery(
      `delete from public.alumni_contacts where owner_user_id=$1 and group_name=$2`,
      [me, name]
    );
    contactsCache.delete(String(me));
    return ok(res, { message: `已清空 ${del.rowCount || 0} 位联系人` });
  } catch (e) {
    return fail(res, 500, '清空失败', { error: e.message });
  }
});

// ===== 模板信 CRUD（必须在 /api/mail/:id 之前注册，避免被 :id 捕获） =====
app.get('/api/mail/templates', requireAuth, requireAlumni, async (req, res) => {
  try {
    if (!pool) return ok(res, { templates: [] });
    const r = await dbQuery(
      `select id, name, content, updated_at from public.alumni_mail_templates where owner_user_id=$1 order by updated_at desc`,
      [req.user.user_id]
    );
    return ok(res, { templates: r.rows || [] });
  } catch (e) {
    return fail(res, 500, '获取模板失败', { error: e.message });
  }
});
app.post('/api/mail/templates', requireAuth, requireAlumni, async (req, res) => {
  try {
    const b = req.body || {};
    const nm = String(b.name || '').trim();
    if (!nm) return fail(res, 400, '请输入模板名称');
    const r = await dbQuery(
      `insert into public.alumni_mail_templates (owner_user_id, name, content) values ($1,$2,$3) returning id`,
      [req.user.user_id, nm, String(b.content || '')]
    );
    return ok(res, { template_id: r.rows[0].id });
  } catch (e) {
    return fail(res, 500, '保存模板失败', { error: e.message });
  }
});
app.delete('/api/mail/templates/:id', requireAuth, requireAlumni, async (req, res) => {
  try {
    await dbQuery(
      `delete from public.alumni_mail_templates where id=$1 and owner_user_id=$2`,
      [Number(req.params.id), req.user.user_id]
    );
    return ok(res, { message: '模板已删除' });
  } catch (e) {
    return fail(res, 500, '删除模板失败', { error: e.message });
  }
});

// 邮件详情（收件人打开自动标记已读；发件人可见已读回执）
app.get('/api/mail/:id', requireAuth, requireAlumni, async (req, res) => {
  try {
    const mailId = Number(req.params.id);
    const me = req.user.user_id;
    const m = await dbQuery(`select * from public.alumni_mails where id=$1 limit 1`, [mailId]);
    if (!m.rows[0]) return fail(res, 404, '邮件不存在');
    const mail = m.rows[0];
    const isSender = mail.sender_user_id === me;
    const r = await dbQuery(
      `select * from public.alumni_mail_recipients where mail_id=$1 order by id`,
      [mailId]
    );
    const recipients = r.rows || [];
    if (!isSender) {
      // 收件人视角：先做阅后即焚 / 口令加密 校验
      const myRec = recipients.find(x => x.user_id === me);
      if (!myRec) return fail(res, 403, '无权查看该邮件');
      // 邮件销毁时间已到 -> 全部销毁
      if (mail.burn_expire_at && new Date(mail.burn_expire_at).getTime() < Date.now()) {
        await dbQuery(`update public.alumni_mail_recipients set burn_destroyed=true where mail_id=$1`, [mailId]).catch(() => {});
        return fail(res, 410, '邮件已在设定时间自动销毁');
      }
      // 口令加密：需提供正确口令
      if (mail.view_password) {
        const pwd = (req.query && req.query.password) || (req.body && req.body.password) || '';
        const okPwd = mail.view_password_plain
          ? (pwd === mail.view_password_plain)
          : bcrypt.compareSync(String(pwd), mail.view_password);
        if (!okPwd) return fail(res, 403, '该邮件已加密，请输入查看口令');
      }
      if (myRec.burn_destroyed) return fail(res, 410, '邮件已销毁，无法查看');
      // 阅读次数 +1；达到上限后标记销毁（第 limit 次仍可读，之后失效）
      const newCount = (myRec.read_count || 0) + 1;
      await dbQuery(
        `update public.alumni_mail_recipients set is_read=true, read_at=now(), read_count=$1, burn_destroyed=$2 where id=$3`,
        [newCount, !!(mail.burn_read_limit && newCount >= mail.burn_read_limit), myRec.id]
      );
      myRec.is_read = true;
      myRec.read_at = new Date();
      myRec.read_count = newCount;
      if (mail.burn_read_limit && newCount >= mail.burn_read_limit) {
        myRec.burn_destroyed = true;
      }
    }
    const toList = recipients.filter(x => x.kind === 'to');
    const ccList = recipients.filter(x => x.kind === 'cc');
    return ok(res, {
      mail: {
        id: mail.id, sender_address: mail.sender_address, sender_name: mail.sender_name,
        subject: mail.subject, body: mail.body, priority: mail.priority,
        read_receipt: mail.read_receipt, sent_at: mail.sent_at,
        status: mail.status, scheduled_at: mail.scheduled_at,
        burn_read_limit: mail.burn_read_limit, burn_expire_at: mail.burn_expire_at,
        password_required: !!mail.view_password,
        save_password: mail.save_password === true,
        view_password_plain: isSender ? (mail.view_password_plain || null) : null
      },
      is_sender: isSender,
      recipients: recipients.map(x => ({ name: x.name, address: x.address, kind: x.kind, is_read: x.is_read, read_at: x.read_at, read_count: x.read_count || 0, burn_destroyed: x.burn_destroyed === true })),
      to: toList, cc: ccList,
      to_count: toList.length,
      read_count: recipients.filter(x => x.is_read).length
    });
  } catch (e) {
    return fail(res, 500, '获取邮件失败', { error: e.message });
  }
});

// 删除邮件（发件人删整封；收件人仅从本人收件箱移除）
app.delete('/api/mail/:id/delete', requireAuth, requireAlumni, async (req, res) => {
  try {
    const mailId = Number(req.params.id);
    const me = req.user.user_id;
    const m = await dbQuery(`select * from public.alumni_mails where id=$1 limit 1`, [mailId]);
    if (!m.rows[0]) return fail(res, 404, '邮件不存在');
    const mail = m.rows[0];
    if (mail.sender_user_id === me) {
      await dbQuery(`delete from public.alumni_mail_recipients where mail_id=$1`, [mailId]);
      await dbQuery(`delete from public.alumni_mails where id=$1`, [mailId]);
    } else {
      await dbQuery(`delete from public.alumni_mail_recipients where mail_id=$1 and user_id=$2`, [mailId, me]);
      const remain = await dbQuery(`select 1 from public.alumni_mail_recipients where mail_id=$1 limit 1`, [mailId]);
      if (!remain.rows[0]) {
        await dbQuery(`delete from public.alumni_mail_recipients where mail_id=$1`, [mailId]);
        await dbQuery(`delete from public.alumni_mails where id=$1`, [mailId]);
      }
    }
    return ok(res, { message: '邮件已删除' });
  } catch (e) {
    return fail(res, 500, '删除邮件失败', { error: e.message });
  }
});

// ===== 2027 年情系海高校友返校报名系统（独立模块，见 return-api/router.js） =====
app.use('/api/return', require('./return-api/router.js')({ dbQuery, ok, fail, requireAuth, requireAdmin, TOKEN_SECRET }));

app.use((req, res) => {
  fail(res, 404, '接口不存在');
});

// ===== 定时投递轮询：每 30 秒处理到期的定时邮件 =====
async function processScheduledMails() {
  if (!pool) return;
  try {
    const due = await dbQuery(
      `select * from public.alumni_mails where status='scheduled' and scheduled_at <= now() limit 20`
    );
    for (const mail of due.rows || []) {
      const claimed = await dbQuery(
        `update public.alumni_mails set status='sending' where id=$1 and status='scheduled' returning id`,
        [mail.id]
      );
      if (!claimed.rows[0]) continue;
      // 对已存储的外部收件人真实外发（Resend 优先，SMTP 备用）
      const recs = await dbQuery(`select * from public.alumni_mail_recipients where mail_id=$1`, [mail.id]);
      const ext = (recs.rows || []).filter(x => !x.user_id && !/@xinhaigaoren\.org\.cn$/i.test(x.address));
      if (ext.length) {
        const resendKey = process.env.RESEND_API_KEY;
        const resendFrom = process.env.RESEND_FROM || '';
        if (resendKey && resendFrom) {
          try {
            const ctrl = new AbortController();
            const t = setTimeout(() => ctrl.abort(), 30000);
            const resp = await fetch('https://api.resend.com/emails', {
              method: 'POST',
              headers: { 'Authorization': 'Bearer ' + resendKey, 'Content-Type': 'application/json' },
              body: JSON.stringify({
                from: `"${mail.sender_name || '新海高人校友'}" <${resendFrom}>`,
                to: ext.map(x => x.address),
                subject: mail.subject || '（无主题）',
                text: mail.body
              }),
              signal: ctrl.signal
            });
            clearTimeout(t);
            if (!resp.ok) console.error('[mail] scheduled external send failed:', resp.status, await resp.text().catch(() => ''));
          } catch (e) {
            console.error('[mail] scheduled external send error:', (e && e.message) || e);
          }
        }
      }
      await dbQuery(`update public.alumni_mails set status='sent', sent_at=now() where id=$1`, [mail.id]);
    }
  } catch (e) {
    console.error('[mail] scheduled process error:', (e && e.message) || e);
  }
}
setInterval(processScheduledMails, 30000).unref();
processScheduledMails();

bootstrapSchema()
  .then(() => ensureZhangSuperAdmin())
  .then(() => ensureContentTables())
  .then(() => ensureUserTableExtras())
  .then(() => ensurePasswordResetTable())
  .then(() => ensureAlumniProfileExtras())
  .then(() => ensureResetTables())
  .then(() => ensureAdminSecurityTables())
  .then(() => ensureMainAdminPwd())
  .then(() => ensurePhase2Tables())
  .then(() => ensureSitePagesSeed())
  .then(() => ensureSiteSectionsSeed())
  .then(() => ensurePhase3Tables())
  .then(() => ensureMailTables())
  .then(() => {
    app.listen(PORT, () => {
      console.log(`hailin alumni backend running on http://localhost:${PORT}`);
      // 内容改名/邮箱等迁移放后台执行，不阻塞启动，加快冷启动响应
      Promise.allSettled([
        ensureZhangSuperAdmin(),
        ensureBrandRename(),
        ensureAlumniRoleSync(),
        ensureHomeRename()
      ]).catch(() => {});
    });
  })
  .catch((e) => {
    console.error('startup failed:', e);
    app.listen(PORT, () => {
      console.log(`hailin alumni backend running without database init on http://localhost:${PORT}`);
    });
  });
