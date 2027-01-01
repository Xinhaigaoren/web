'use strict';
/**
 * 2027 年「情系海高」校友返校报名系统 —— 后端接口
 * 挂载方式：app.use('/api/return', require('./return-api/router.js')({ dbQuery, ok, fail, requireAuth, requireAdmin, TOKEN_SECRET }))
 * 数据表：public.return_users / public.return_signups（首次请求自动建表）
 */
const express = require('express');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
let QRCode = null;
try { QRCode = require('qrcode'); } catch (e) { QRCode = null; }

const MAX_SUBMISSIONS = 3;
const YEARS = ['综合', '高一', '高二', '高三'];
const API_VERSION = '2027.6.13';
const USERNAME_RE = /^[a-zA-Z0-9_]{3,20}$/;
const PHONE_RE = /^1\d{10}$/;
// 在校学生 / 工作人员账号：不参与校友返校报名（无可填报权限）
const STAFF_USERNAMES = new Set(['gongzuorenyuan']);
function isStaffUser(row) {
  return !!row && STAFF_USERNAMES.has(String(row.username || '').trim().toLowerCase());
}

// 班级池（与用户端 classDatabase 一致）：高一 20 个班、高二 20 个班、高三 17 个班
const CLASSES = [
  ...Array.from({ length: 20 }, (_, i) => `高一${i + 1}班`),
  ...Array.from({ length: 20 }, (_, i) => `高二${i + 1}班`),
  ...Array.from({ length: 17 }, (_, i) => `高三${i + 1}班`)
];
const CLASS_CAPACITY_DEFAULT = 5;

module.exports = function createReturnRouter(ctx = {}) {
  const { dbQuery, ok, fail, requireAuth, requireAdmin, TOKEN_SECRET } = ctx;
  if (typeof dbQuery !== 'function' || typeof ok !== 'function' || typeof fail !== 'function') {
    throw new Error('return-api: 需要 dbQuery / ok / fail 上下文');
  }
  const router = express.Router();

  // ---------------- 建表（幂等，仅执行一次） ----------------
  let tablesReady = false;
  async function ensureTables() {
    if (tablesReady) return;
    await dbQuery(`
      create table if not exists public.return_users (
        id bigserial primary key,
        username text not null,
        password_hash text not null,
        name text not null,
        grad_year text,
        witness text,
        school text,
        phone text,
        has_read_notice boolean not null default false,
        approval_status text not null default 'pending',
        submit_count integer not null default 0,
        last_login_at timestamptz,
        created_at timestamptz not null default now(),
        updated_at timestamptz not null default now(),
        constraint return_users_username_key unique (username)
      );
      create table if not exists public.return_signups (
        id bigserial primary key,
        user_id bigint not null references public.return_users(id) on delete cascade,
        year_key text not null,
        name text not null,
        phone text,
        school text,
        grad_year text,
        adjust text,
        certificate text,
        vol1 text,
        vol2 text,
        vol3 text,
        status text not null default 'pending',
        review_note text,
        reviewed_at timestamptz,
        created_at timestamptz not null default now(),
        updated_at timestamptz not null default now(),
        constraint return_signups_user_year_key unique (user_id, year_key)
      );
      create index if not exists return_signups_year_idx on public.return_signups (year_key);
      create index if not exists return_signups_status_idx on public.return_signups (status);
      create index if not exists return_signups_created_idx on public.return_signups (created_at desc);
    `);
    // 老账号默认保留使用权限；新注册账号必须由管理员审核。
    await dbQuery(`alter table public.return_users add column if not exists approval_status text not null default 'approved'`);
    await dbQuery(`alter table public.return_users alter column approval_status set default 'pending'`);
    await dbQuery(`create index if not exists return_users_approval_idx on public.return_users (approval_status)`);
    // 注册信息补充：所在院校/单位（初始可空，便于老账号兼容）
    await dbQuery(`alter table public.return_users add column if not exists school text`);
    // 历史账号没有登记院校时，用其最近一次报名填写的院校/单位回填
    await dbQuery(`
      update public.return_users u
         set school = s.school, updated_at = now()
        from (
          select distinct on (user_id) user_id, school
            from public.return_signups
           where coalesce(school,'') <> ''
           order by user_id, updated_at desc
        ) s
       where s.user_id = u.id and coalesce(u.school,'') = ''`);
    // 志愿排序（模拟高考平行志愿录取）结果字段
    await dbQuery(`alter table public.return_signups add column if not exists assign_class text`);
    await dbQuery(`alter table public.return_signups add column if not exists assign_source text`);
    await dbQuery(`alter table public.return_signups add column if not exists assign_at timestamptz`);
    // 仅返校参观预约（不参加宣讲，无需填报志愿）
    await dbQuery(`alter table public.return_signups add column if not exists only_visit boolean not null default false`);
    // 现场签到：签到场次 + 签到记录
    await dbQuery(`
      create table if not exists public.return_checkins (
        id bigserial primary key,
        mode text not null default 'code',
        title text not null default '现场签到',
        code text not null,
        lat double precision,
        lng double precision,
        radius integer not null default 500,
        status text not null default 'open',
        created_by text,
        created_at timestamptz not null default now(),
        closed_at timestamptz
      );
      create table if not exists public.return_checkin_records (
        id bigserial primary key,
        checkin_id bigint not null references public.return_checkins(id) on delete cascade,
        user_id bigint not null,
        name text,
        phone text,
        school text,
        mode text,
        lat double precision,
        lng double precision,
        distance integer,
        created_at timestamptz not null default now(),
        constraint return_checkin_records_key unique (checkin_id, user_id)
      );
      create index if not exists return_checkins_status_idx on public.return_checkins (status);
      create index if not exists return_checkin_records_checkin_idx on public.return_checkin_records (checkin_id);
    `);
    // 忘记密码：姓名比对 + 管理员批准后自动重置
    await dbQuery(`
      create table if not exists public.return_pwd_resets (
        id bigserial primary key,
        user_id bigint not null references public.return_users(id) on delete cascade,
        name text,
        username text,
        phone text,
        status text not null default 'pending',
        temp_password text,
        handled_at timestamptz,
        handled_by text,
        created_at timestamptz not null default now()
      );
      create index if not exists return_pwd_resets_status_idx on public.return_pwd_resets (status);
      create index if not exists return_pwd_resets_user_idx on public.return_pwd_resets (user_id);
    `);
    // 征集志愿：设置项（通道开关/名额）+ 征集报名表
    await dbQuery(`
      create table if not exists public.return_settings (
        key text primary key,
        value text,
        updated_at timestamptz not null default now()
      );
      create table if not exists public.return_collect (
        id bigserial primary key,
        user_id bigint not null references public.return_users(id) on delete cascade,
        name text,
        phone text,
        grad_year text,
        vol1 text,
        vol2 text,
        vol3 text,
        assign_class text,
        assign_source text,
        assign_at timestamptz,
        created_at timestamptz not null default now()
      );
      create unique index if not exists return_collect_user_idx on public.return_collect (user_id);
      create index if not exists return_collect_created_idx on public.return_collect (created_at);
    `);
    tablesReady = true;
  }

  router.use(async (req, res, next) => {
    try {
      await ensureTables();
      next();
    } catch (e) {
      return fail(res, 503, '报名系统数据库未就绪：' + (e && e.message ? e.message : 'unknown'));
    }
  });

  // ---------------- 工具函数 ----------------
  const str = (v, max = 200) => String(v == null ? '' : v).trim().slice(0, max);

  function maskName(name = '') {
    const s = String(name);
    if (!s) return '校友';
    if (s.length <= 1) return s + '*';
    return s[0] + '*'.repeat(Math.min(s.length - 1, 2));
  }
  function maskPhone(phone = '') {
    const s = String(phone);
    if (s.length !== 11) return s ? s.slice(0, 2) + '****' : '';
    return s.slice(0, 3) + '****' + s.slice(7);
  }

  function publicUser(row) {
    if (!row) return null;
    return {
      id: Number(row.id),
      username: row.username,
      name: row.name,
      grad_year: row.grad_year || '',
      witness: row.witness || '',
      school: row.school || '',
      phone: row.phone || '',
      has_read_notice: !!row.has_read_notice,
      approval_status: row.approval_status || 'approved',
      submit_count: Number(row.submit_count) || 0,
      remaining: Math.max(0, MAX_SUBMISSIONS - (Number(row.submit_count) || 0)),
      can_signup: !isStaffUser(row),
      created_at: row.created_at,
      last_login_at: row.last_login_at || null
    };
  }
  // 管理员可见注册信息全量（不做手机号脱敏）
  function fullUser(row) {
    const u = publicUser(row);
    if (u) u.phone = row.phone || '';
    return u;
  }
  function publicSignup(row) {
    if (!row) return null;
    return {
      id: Number(row.id),
      year_key: row.year_key,
      name: row.name,
      phone: row.phone || '',
      school: row.school || '',
      grad_year: row.grad_year || '',
      adjust: row.adjust || '',
      certificate: row.certificate || '',
      only_visit: !!row.only_visit,
      vol1: row.vol1 || '',
      vol2: row.vol2 || '',
      vol3: row.vol3 || '',
      assign_class: row.status === 'approved' ? (row.assign_class || '') : '',
      assign_source: row.status === 'approved' ? (row.assign_source || '') : '',
      status: row.status,
      voided: row.status === 'rejected',
      review_note: row.review_note || '',
      created_at: row.created_at,
      updated_at: row.updated_at
    };
  }

  // 本人/管理员可见完整手机号
  function fullSignup(row) {
    const s = publicSignup(row);
    if (s) s.phone = row.phone || '';
    return s;
  }

  function signUserToken(id) {
    return jwt.sign({ kind: 'return', id: Number(id) }, TOKEN_SECRET || 'dev-secret-change-me', { expiresIn: '30d' });
  }

  async function requireReturnUser(req, res, next) {
    const header = req.headers.authorization || '';
    const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
    if (!token) return fail(res, 401, '请先登录');
    try {
      const payload = jwt.verify(token, TOKEN_SECRET || 'dev-secret-change-me');
      if (payload.kind !== 'return') return fail(res, 401, '登录状态无效，请重新登录');
      const userId = Number(payload.id);
      const r = await dbQuery(`select approval_status from public.return_users where id=$1 limit 1`, [userId]);
      if (!r.rows[0]) return fail(res, 401, '账号不存在，请重新登录');
      if (r.rows[0].approval_status !== 'approved') return fail(res, 403, '账号尚未通过管理员审核，暂不能进入填报页');
      req.returnUserId = userId;
      return next();
    } catch (e) {
      return fail(res, 401, '登录已过期，请重新登录');
    }
  }

  async function loadUser(id) {
    const r = await dbQuery(`select * from public.return_users where id=$1 limit 1`, [id]);
    return r.rows[0] || null;
  }

  // 简易登录失败限流（进程内，防暴力猜密码）
  const loginFails = new Map();
  function failKey(username) { return 'u:' + username; }
  function isBlocked(key) {
    const rec = loginFails.get(key);
    if (!rec) return 0;
    if (Date.now() - rec.ts > 10 * 60 * 1000) { loginFails.delete(key); return 0; }
    return rec.count >= 8 ? Math.ceil((10 * 60 * 1000 - (Date.now() - rec.ts)) / 60000) : 0;
  }
  function noteFail(key) {
    const rec = loginFails.get(key);
    if (!rec || Date.now() - rec.ts > 10 * 60 * 1000) loginFails.set(key, { count: 1, ts: Date.now() });
    else rec.count += 1;
    if (loginFails.size > 2000) loginFails.clear();
  }

  // ======================= 健康检查（部署探针） =======================
  router.get('/health', (req, res) => ok(res, { service: 'return-2027-api', version: API_VERSION, time: new Date().toISOString() }));

  // ======================= 注册 =======================
  router.post('/register', async (req, res) => {
    try {
      const body = req.body || {};
      // 注册账号即手机号：仅支持 11 位手机号（已注册账号的用户名与资料保持不变，照常登录）
      const username = str(body.phone || body.username, 11).toLowerCase();
      // 账号与密码统一为本人手机号：未填密码时直接以手机号作为初始密码
      const password = String(body.password || body.phone || '');
      const name = str(body.name, 40);
      const gradYear = str(body.gradYear || body.grad_year, 20);
      const witness = str(body.witness, 40);
      const school = str(body.school, 80);
      const phone = str(body.phone, 11);
      const hasReadNotice = body.hasReadNotice === true || body.has_read_notice === true;

      if (!/^1[3-9]\d{9}$/.test(username)) return fail(res, 400, '注册账号仅支持 11 位手机号');
      if (password.length < 6) return fail(res, 400, '密码长度不能少于 6 位');
      if (!name) return fail(res, 400, '请填写真实姓名');
      if (!gradYear) return fail(res, 400, '请填写毕业届别');
      if (!witness) return fail(res, 400, '请填写证明人');
      if (!school) return fail(res, 400, '请填写所在院校或单位');
      if (!PHONE_RE.test(phone)) return fail(res, 400, '请输入正确的 11 位手机号');
      if (!hasReadNotice) return fail(res, 400, '请先阅读并同意《活动须知》');

      const exists = await dbQuery(`select username from public.return_users where username=$1 or phone=$1 limit 1`, [username]);
      if (exists.rows[0]) {
        const same = String(exists.rows[0].username || '').toLowerCase() === username;
        return fail(res, 409, same
          ? '该手机号已注册，请直接登录；忘记密码可用“忘记密码”申请重置'
          : '该手机号已绑定其他账号，请联系管理员处理');
      }

      const hash = await bcrypt.hash(password, 10);
      const r = await dbQuery(
        `insert into public.return_users (username, password_hash, name, grad_year, witness, school, phone, has_read_notice, approval_status)
         values ($1,$2,$3,$4,$5,$6,$7,true,'pending') returning *`,
        [username, hash, name, gradYear, witness, school, phone]
      );
      const row = r.rows[0];
      return ok(res, { message: '注册申请已提交，请等待管理员审核通过后登录', requiresApproval: true, user: publicUser(row) });
    } catch (e) {
      if (e && e.code === '23505') return fail(res, 409, '该手机号已注册，请直接登录；忘记密码可用“忘记密码”申请重置');
      return fail(res, 500, '注册失败：' + e.message);
    }
  });

  // ======================= 用户登录 =======================
  router.post('/login', async (req, res) => {
    try {
      // 登录账号统一为注册手机号；历史上用短用户名注册的账号，用其注册手机号同样可登录
      const username = str(req.body && (req.body.username || req.body.phone || req.body.account), 20).toLowerCase();
      const password = String((req.body && req.body.password) || '');
      if (!username || !password) return fail(res, 400, '请输入电话号码和密码');

      const key = failKey(username);
      const waitMins = isBlocked(key);
      if (waitMins) return fail(res, 429, `密码错误次数过多，请 ${waitMins} 分钟后再试`);

      const r = await dbQuery(
        `select * from public.return_users where username=$1 or phone=$1 order by (username=$1) desc, id asc`,
        [username]
      );
      let row = null;
      for (const cand of r.rows) {
        if (await bcrypt.compare(password, cand.password_hash)) { row = cand; break; }
        // 账号与密码统一为本人手机号：密码可直接填注册手机号
        const p = String(cand.phone || '');
        if (p && password === p) { row = cand; break; }
      }
      if (!row) { noteFail(key); return fail(res, 401, '电话号码或密码错误'); }
      loginFails.delete(key);
      if ((row.approval_status || 'approved') === 'pending') return fail(res, 403, '注册申请正在等待管理员审核，通过后才能进入用户界面');
      if ((row.approval_status || 'approved') === 'rejected') return fail(res, 403, '注册申请未通过，如有疑问请联系管理员');

      await dbQuery(`update public.return_users set last_login_at=now() where id=$1`, [row.id]);
      // 临时密码一旦登录成功即失效展示（避免长期暴露明文）
      try { await dbQuery(`update public.return_pwd_resets set status='used' where user_id=$1 and status='approved'`, [row.id]); } catch (e2) { }
      return ok(res, { message: '登录成功', token: signUserToken(row.id), user: publicUser(row) });
    } catch (e) {
      return fail(res, 500, '登录失败：' + e.message);
    }
  });

  // ======================= 当前用户 + 我的报名 =======================
  router.get('/me', requireReturnUser, async (req, res) => {
    try {
      const row = await loadUser(req.returnUserId);
      if (!row) return fail(res, 401, '账号不存在，请重新登录');
      const list = await dbQuery(`select * from public.return_signups where user_id=$1 order by updated_at desc`, [row.id]);
      // 本人查看自己的资料，手机号不脱敏，便于报名表自动带出
      const self = Object.assign(publicUser(row), { phone: row.phone || '' });
      return ok(res, { user: self, signups: list.rows.map(fullSignup) });
    } catch (e) {
      return fail(res, 500, '读取失败：' + e.message);
    }
  });

  // 修改密码
  router.post('/password', requireReturnUser, async (req, res) => {
    try {
      const oldPassword = String((req.body && req.body.oldPassword) || '');
      const newPassword = String((req.body && req.body.newPassword) || '');
      if (newPassword.length < 6) return fail(res, 400, '新密码长度不能少于 6 位');
      const row = await loadUser(req.returnUserId);
      if (!row) return fail(res, 401, '账号不存在');
      if (oldPassword && !(await bcrypt.compare(oldPassword, row.password_hash))) {
        return fail(res, 401, '原密码不正确');
      }
      const hash = await bcrypt.hash(newPassword, 10);
      await dbQuery(`update public.return_users set password_hash=$1, updated_at=now() where id=$2`, [hash, row.id]);
      return ok(res, { message: '密码已更新' });
    } catch (e) {
      return fail(res, 500, '修改密码失败：' + e.message);
    }
  });

  // ======================= 提交 / 修改报名 =======================
  router.post('/signup', requireReturnUser, async (req, res) => {
    try {
      const preUser = await loadUser(req.returnUserId);
      if (!preUser) return fail(res, 401, '账号不存在，请重新登录');
      if (isStaffUser(preUser)) {
        return fail(res, 403, '在校学生（工作人员账号）无需填报返校报名，请直接参加现场签到。');
      }
      const body = req.body || {};
      const yearKey = str(body.yearKey || body.year_key, 4);
      const name = str(body.name, 40);
      const phone = str(body.phone, 11);
      const school = str(body.school, 80);
      const gradYear = str(body.gradYear || body.grad_year, 20);
      const onlyVisit = body.onlyVisit === true || body.only_visit === true || body.only_visit === 'true';
      // 仅返校参观预约不涉及宣讲，调剂与盖章证明均不适用
      const adjust = onlyVisit ? '' : (str(body.adjust, 2) || '是');
      const certificate = onlyVisit ? '' : (str(body.certificate, 2) || '是');
      const vol1 = str(body.vol1, 40);
      const vol2 = str(body.vol2, 40);
      const vol3 = str(body.vol3, 40);

      if (!YEARS.includes(yearKey)) return fail(res, 400, '报名类型无效，请刷新页面后重试');
      if (!name || !school || !gradYear) return fail(res, 400, '请完整填写姓名、高校/单位和毕业年份');
      if (!PHONE_RE.test(phone)) return fail(res, 400, '请输入正确的 11 位手机号');
      if (!onlyVisit) {
        if (!vol1 || !vol2 || !vol3) return fail(res, 400, '请完整选择三个志愿');
        if (new Set([vol1, vol2, vol3]).size < 3) return fail(res, 400, '三个志愿不能重复');
      }

      const user = preUser;
      const used = Number(user.submit_count) || 0;
      if (used >= MAX_SUBMISSIONS) {
        return fail(res, 403, `您的 ${MAX_SUBMISSIONS} 次提交/修改机会已用尽`, { remaining: 0, submit_count: used });
      }

      const saved = await dbQuery(
        `insert into public.return_signups
           (user_id, year_key, name, phone, school, grad_year, adjust, certificate, vol1, vol2, vol3, only_visit, status, review_note, reviewed_at)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,'pending',null,null)
         on conflict (user_id, year_key) do update set
           name=excluded.name, phone=excluded.phone, school=excluded.school, grad_year=excluded.grad_year,
           adjust=excluded.adjust, certificate=excluded.certificate,
           vol1=excluded.vol1, vol2=excluded.vol2, vol3=excluded.vol3, only_visit=excluded.only_visit,
           assign_class=null, assign_source=null, assign_at=null,
           status='pending', review_note=null, reviewed_at=null, updated_at=now()
         returning *`,
        [user.id, yearKey, name, phone, school, gradYear, adjust, certificate,
         onlyVisit ? '' : vol1, onlyVisit ? '' : vol2, onlyVisit ? '' : vol3, onlyVisit]
      );
      const r2 = await dbQuery(
        `update public.return_users set submit_count=submit_count+1, updated_at=now() where id=$1 returning *`,
        [user.id]
      );
      const updated = r2.rows[0];
      return ok(res, {
        message: '报名提交成功',
        signup: publicSignup(saved.rows[0]),
        user: publicUser(updated)
      });
    } catch (e) {
      return fail(res, 500, '提交失败：' + e.message);
    }
  });

  // ======================= 公开数据看板 =======================
  router.get('/stats', async (req, res) => {
    try {
      const totals = await dbQuery(`
        select
          count(*) filter (where status='approved')::int as total,
          count(*) filter (where status='approved')::int as approved,
          count(*) filter (where status='pending')::int as pending,
          count(*) filter (where status='rejected')::int as rejected,
          count(distinct user_id) filter (where status='approved')::int as people,
          count(*) filter (where status='approved' and only_visit)::int as visits
        from public.return_signups`);
      // 班级人数与“录取名单”同一口径：以 assign_class 为准，未生成录取结果时才退回第一志愿
      const byClass = await dbQuery(`
        select substring(coalesce(nullif(assign_class,''), vol1) from 1 for 2) as year_key,
               coalesce(nullif(assign_class,''), vol1) as class_name,
               count(*)::int as n
        from public.return_signups
        where status='approved' and coalesce(nullif(assign_class,''), vol1, '') <> ''
        group by 1,2`);
      const byYear = await dbQuery(`
        select substring(coalesce(nullif(assign_class,''), vol1) from 1 for 2) as year_key, count(*)::int as n
        from public.return_signups
        where status='approved' and coalesce(nullif(assign_class,''), vol1, '') <> ''
        group by 1`);
      const recent = await dbQuery(`
        select name, phone, school, grad_year, year_key, vol1, vol2, vol3, adjust, certificate, assign_class, assign_source, only_visit, status, created_at
        from public.return_signups
        where status='approved'
        order by created_at desc limit 1000`);
      // 各班录取名单：有调剂/自动分配结果时以 assign_class 为准，否则以第一志愿视为录取
      const rosters = await dbQuery(`
        select coalesce(nullif(assign_class,''), vol1) as cls,
               name, phone, school, assign_source, created_at
        from public.return_signups
        where status='approved'
          and coalesce(nullif(assign_class,''), vol1) <> ''
        order by coalesce(nullif(assign_class,''), vol1), created_at`);

      const counts = {};
      byClass.rows.forEach((row) => { counts[row.class_name] = Number(row.n); });
      const yearTotals = { '高一': 0, '高二': 0, '高三': 0 };
      byYear.rows.forEach((row) => { if (yearTotals[row.year_key] !== undefined) yearTotals[row.year_key] = Number(row.n); });

      const t = totals.rows[0] || {};
      return ok(res, {
        total: Number(t.total) || 0,
        approved: Number(t.approved) || 0,
        pending: Number(t.pending) || 0,
        rejected: Number(t.rejected) || 0,
        people: Number(t.people) || 0,
        visits: Number(t.visits) || 0,
        year_totals: yearTotals,
        class_counts: counts,
        class_students: rosters.rows.reduce((acc, row) => {
          const key = row.cls || '';
          if (!acc[key]) acc[key] = [];
          acc[key].push({
            name: row.name || '',
            phone: row.phone || '',
            school: row.school || '',
            source: row.assign_source || 'vol1'
          });
          return acc;
        }, {}),
        recent: recent.rows.map((row) => ({
          name: row.name || '',
          phone: row.phone || '',
          school: row.school || '',
          grad_year: row.grad_year || '',
          year_key: row.year_key,
          vol1: row.vol1 || '',
          vol2: row.vol2 || '',
          vol3: row.vol3 || '',
          adjust: row.adjust || '',
          certificate: row.certificate || '',
          assign_class: row.assign_class || '',
          assign_source: row.assign_source || '',
          only_visit: !!row.only_visit,
          created_at: row.created_at
        })),
        recent_total: recent.rows.length
      });
    } catch (e) {
      return fail(res, 500, '读取统计数据失败：' + e.message);
    }
  });

  // ======================= 管理端 =======================
  const adminGuard = [requireAuth, requireAdmin];

  // 注册账号审核：未通过前不签发用户 token，也不能读取或提交报名。
  router.get('/admin/users', adminGuard, async (req, res) => {
    try {
      const r = await dbQuery(`
        select id, username, name, grad_year, witness, school, phone, has_read_notice,
               approval_status, submit_count, last_login_at, created_at
        from public.return_users
        order by case approval_status when 'pending' then 0 else 1 end, created_at desc
        limit 500`);
      return ok(res, { items: r.rows.map(fullUser), total: r.rows.length });
    } catch (e) {
      return fail(res, 500, '读取注册申请失败：' + e.message);
    }
  });

  router.post('/admin/users/review', adminGuard, async (req, res) => {
    try {
      const id = Number(req.body && req.body.id);
      const status = str(req.body && req.body.status, 20);
      if (!id) return fail(res, 400, '缺少账号 ID');
      if (!['approved', 'rejected', 'pending'].includes(status)) return fail(res, 400, '无效的审核状态');
      const r = await dbQuery(
        `update public.return_users set approval_status=$1, updated_at=now() where id=$2 returning *`,
        [status, id]
      );
      if (!r.rows[0]) return fail(res, 404, '账号不存在');
      return ok(res, { message: status === 'approved' ? '已批准该账号登录' : '注册审核状态已更新', user: publicUser(r.rows[0]) });
    } catch (e) {
      return fail(res, 500, '注册审核失败：' + e.message);
    }
  });

  router.get('/admin/signups', adminGuard, async (req, res) => {
    try {
      const status = str(req.query.status, 20);
      const q = str(req.query.q, 40);
      const params = [];
      const where = [];
      if (['pending', 'approved', 'rejected'].includes(status)) {
        params.push(status);
        where.push(`s.status=$${params.length}`);
      }
      if (q) {
        params.push('%' + q + '%');
        where.push(`(s.name ilike $${params.length} or s.phone ilike $${params.length} or s.grad_year ilike $${params.length} or s.school ilike $${params.length})`);
      }
      const sql = `
        select s.*, u.username, u.witness, u.has_read_notice
        from public.return_signups s
        join public.return_users u on u.id = s.user_id
        ${where.length ? 'where ' + where.join(' and ') : ''}
        order by case s.status when 'pending' then 0 else 1 end, s.created_at desc
        limit 500`;
      const r = await dbQuery(sql, params);
      const items = r.rows.map((row) => ({
        ...fullSignup(row),
        username: row.username,
        witness: row.witness || '',
        has_read_notice: !!row.has_read_notice
      }));
      return ok(res, { items, total: items.length });
    } catch (e) {
      return fail(res, 500, '读取报名列表失败：' + e.message);
    }
  });

  router.post('/admin/review', adminGuard, async (req, res) => {
    try {
      const id = Number(req.body && req.body.id);
      const status = str(req.body && req.body.status, 20);
      const note = str(req.body && req.body.note, 200);
      if (!id) return fail(res, 400, '缺少报名 ID');
      if (!['pending', 'approved', 'rejected'].includes(status)) return fail(res, 400, '无效的审核状态');
      const r = await dbQuery(
        `update public.return_signups set status=$1, review_note=$2, reviewed_at=now(), updated_at=now(),
           assign_class = case when $1='approved' then assign_class else null end,
           assign_source = case when $1='approved' then assign_source else null end,
           assign_at = case when $1='approved' then assign_at else null end
         where id=$3 returning *`,
        [status, note || null, id]
      );
      if (!r.rows[0]) return fail(res, 404, '报名记录不存在');
      // 自动提档：审核通过后立即按填报时间先后重排一次录取结果（存在手动/征集结果时自动跳过）
      let auto = null;
      if (status === 'approved') {
        try { auto = await autoAssignAndSave(); } catch (e2) { auto = { skipped: true, message: '自动提档失败：' + e2.message }; }
      }
      return ok(res, {
        message: (status === 'rejected' ? '已拒绝，该报名作废（不计入报名总数、不参与录取）' : '审核状态已更新') + (auto && !auto.skipped ? '；' + auto.message : ''),
        auto,
        voided: status !== 'approved',
        signup: fullSignup(r.rows[0])
      });
    } catch (e) {
      return fail(res, 500, '审核失败：' + e.message);
    }
  });

  router.post('/admin/review-batch', adminGuard, async (req, res) => {
    try {
      const ids = Array.isArray(req.body && req.body.ids) ? req.body.ids.map(Number).filter(Boolean) : [];
      const status = str(req.body && req.body.status, 20);
      if (!ids.length) return fail(res, 400, '请选择要处理的报名');
      if (!['approved', 'rejected', 'pending'].includes(status)) return fail(res, 400, '无效的审核状态');
      const r = await dbQuery(
        `update public.return_signups set status=$1, reviewed_at=now(), updated_at=now(),
           assign_class = case when $1='approved' then assign_class else null end,
           assign_source = case when $1='approved' then assign_source else null end,
           assign_at = case when $1='approved' then assign_at else null end
         where id = any($2::bigint[]) returning id`,
        [status, ids]
      );
      // 批量通过后同样按填报时间先后自动提档
      let auto = null;
      if (status === 'approved') {
        try { auto = await autoAssignAndSave(); } catch (e2) { auto = { skipped: true, message: '自动提档失败：' + e2.message }; }
      }
      return ok(res, {
        message: (status === 'rejected' ? '已批量拒绝，相关报名作废' : '批量处理完成') + (auto && !auto.skipped ? '；' + auto.message : ''),
        auto,
        updated: r.rowCount
      });
    } catch (e) {
      return fail(res, 500, '批量审核失败：' + e.message);
    }
  });

  router.get('/admin/overview', adminGuard, async (req, res) => {
    try {
      const t = await dbQuery(`
        select count(*)::int as submitted,
          count(*) filter (where status='approved')::int as total,
          count(*) filter (where status='pending')::int as pending,
          count(*) filter (where status='approved')::int as approved,
          count(*) filter (where status='rejected')::int as rejected
        from public.return_signups`);
      const years = await dbQuery(`select substring(vol1 from 1 for 2) as year_key, count(*)::int as n from public.return_signups where status='approved' and coalesce(vol1,'') <> '' group by 1`);
      const users = await dbQuery(`select count(*)::int as n from public.return_users`);
      return ok(res, {
        ...t.rows[0],
        accounts: Number(users.rows[0] && users.rows[0].n) || 0,
        year_totals: years.rows.reduce((acc, row) => { acc[row.year_key] = Number(row.n); return acc; }, {})
      });
    } catch (e) {
      return fail(res, 500, '读取概览失败：' + e.message);
    }
  });

  router.get('/admin/export.csv', adminGuard, async (req, res) => {
    try {
      const r = await dbQuery(`
        select s.*, u.username, u.witness from public.return_signups s
        join public.return_users u on u.id = s.user_id
        order by s.year_key, s.status, s.created_at`);
      const esc = (v) => '"' + String(v == null ? '' : v).replace(/"/g, '""') + '"';
      const head = ['姓名', '毕业年份', '高校/单位', '电话', '高中学年', '报名类型', '第一志愿', '第二志愿', '第三志愿', '证明人', '服从调剂', '活动证明', '录取班级', '录取依据', '审核状态', '提交时间'];
      const statusText = { pending: '待审核', approved: '已通过', rejected: '已拒绝' };
      const lines = [head.map(esc).join(',')];
      r.rows.forEach((row) => {
        lines.push([
          row.name, row.grad_year, row.school, row.phone, row.year_key,
          row.only_visit ? '仅返校参观预约' : '参加宣讲',
          row.vol1, row.vol2, row.vol3,
          row.witness, row.adjust, row.certificate,
          row.assign_class || '', ASSIGN_SOURCE_TEXT[row.assign_source] || '',
          statusText[row.status] || row.status,
          row.created_at ? new Date(row.created_at).toLocaleString('zh-CN', { hour12: false, timeZone: 'Asia/Shanghai' }) + '（北京时间）' : ''
        ].map(esc).join(','));
      });
      const csv = '\uFEFF' + lines.join('\r\n');
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="return-2027-${Date.now()}.csv"`);
      return res.send(csv);
    } catch (e) {
      return fail(res, 500, '导出失败：' + e.message);
    }
  });

  // ======================= 志愿排序（高考平行志愿规则） =======================
  // 规则：位次按报名先后；依次检索第一→第二→第三志愿，某班未满即录取；
  // 三个志愿都满时，服从调剂者调剂到同年级仍有空额的班（剩余名额多者优先），否则未录取。
  const ASSIGN_SOURCE_TEXT = { vol1: '第一志愿', vol2: '第二志愿', vol3: '第三志愿', adjust: '服从调剂', manual: '管理员手动调剂', collect: '征集志愿', none: '未录取' };

  function classGrade(name) {
    const m = /^(高一|高二|高三)/.exec(String(name || ''));
    return m ? m[1] : '';
  }

  function allocate(signups, capacityInput) {
    const cap = Math.max(1, Math.min(200, Number(capacityInput) || CLASS_CAPACITY_DEFAULT));
    const used = {};
    CLASSES.forEach((c) => { used[c] = 0; });
    const rows = [];

    signups.forEach((s, idx) => {
      const vols = [s.vol1 || '', s.vol2 || '', s.vol3 || ''];
      // 管理员手动调剂 / 征集志愿已落库的班级：锁定展示，不参与自动检索，也不会被重算覆盖
      const locked = String(s.locked_class || '').trim();
      if (locked && used[locked] !== undefined) {
        used[locked] += 1;
        rows.push({
          order: idx + 1,
          id: Number(s.id),
          name: s.name || '',
          grad_year: s.grad_year || '',
          adjust: s.adjust || '',
          certificate: s.certificate || '',
          vol1: vols[0],
          vol2: vols[1],
          vol3: vols[2],
          assigned_class: locked,
          assign_source: s.locked_source || 'manual',
          assign_text: (ASSIGN_SOURCE_TEXT[s.locked_source || 'manual'] || '管理员手动调剂') + '（已保存）',
          locked: true
        });
        return;
      }
      let pick = '';
      let source = 'none';
      for (let i = 0; i < vols.length; i++) {
        const v = String(vols[i] || '').trim();
        if (!v) continue;
        if (used[v] === undefined) used[v] = 0;
        if (used[v] < cap) { pick = v; source = 'vol' + (i + 1); break; }
      }
      const hasVol = vols.some((v) => String(v || '').trim());
      if (!pick && hasVol && String(s.adjust || '').trim() === '是') {
        const grade = classGrade(vols.find((v) => String(v || '').trim()) || '');
        const open = CLASSES.filter((c) => used[c] < cap);
        const same = open.filter((c) => classGrade(c) === grade);
        const pool = (same.length ? same : open).sort((a, b) => (used[a] - used[b]) || (CLASSES.indexOf(a) - CLASSES.indexOf(b)));
        if (pool[0]) { pick = pool[0]; source = 'adjust'; }
      }
      if (pick) used[pick] += 1;
      rows.push({
        order: idx + 1,
        id: Number(s.id),
        name: s.name || '',
        grad_year: s.grad_year || '',
        adjust: s.adjust || '',
        certificate: s.certificate || '',
        vol1: vols[0],
        vol2: vols[1],
        vol3: vols[2],
        assigned_class: pick,
        assign_source: source,
        assign_text: ASSIGN_SOURCE_TEXT[source] || ''
      });
    });

    const classes = CLASSES.map((c) => ({
      name: c,
      grade: classGrade(c),
      used: used[c] || 0,
      capacity: cap,
      left: Math.max(0, cap - (used[c] || 0))
    }));
    const count = (src) => rows.filter((r) => r.assign_source === src).length;
    return {
      classes,
      rows,
      summary: {
        capacity: cap,
        total: rows.length,
        vol1: count('vol1'),
        vol2: count('vol2'),
        vol3: count('vol3'),
        adjust: count('adjust'),
        manual: count('manual'),
        collect: count('collect'),
        none: count('none'),
        filled: classes.filter((c) => c.used >= cap).length,
        leftover: classes.reduce((a, c) => a + c.left, 0)
      }
    };
  }

  async function loadAssignable() {
    const r = await dbQuery(`
      select s.* from public.return_signups s
      where s.status='approved' and not coalesce(s.only_visit,false)
      order by s.created_at asc, s.id asc
      limit 2000`);
    return r.rows;
  }

  // 把已落库的人工结果（手动调剂 / 征集志愿）挂到待分配行上，保证预览与保存都以人工结果为准
  async function attachLockedAssign(rows) {
    const r = await dbQuery(
      `select id, assign_class, assign_source from public.return_signups
        where status='approved' and coalesce(assign_class,'') <> ''
          and assign_source in ('manual','collect')`
    );
    const map = new Map(r.rows.map((x) => [Number(x.id), x]));
    let n = 0;
    rows.forEach((row) => {
      const m = map.get(Number(row.id));
      if (m) { row.locked_class = m.assign_class; row.locked_source = m.assign_source; n += 1; }
    });
    return n;
  }

  router.get('/admin/assign', adminGuard, async (req, res) => {
    try {
      const rows = await loadAssignable();
      const lockedCount = await attachLockedAssign(rows);
      const data = allocate(rows, req.query.capacity);
      const saved = await dbQuery(`select count(*)::int as n, max(assign_at) as at from public.return_signups where status='approved' and coalesce(assign_class,'') <> ''`);
      return ok(res, {
        ...data,
        locked: lockedCount,
        saved: { count: Number(saved.rows[0] && saved.rows[0].n) || 0, at: (saved.rows[0] && saved.rows[0].at) || null }
      });
    } catch (e) {
      return fail(res, 500, '志愿排序失败：' + e.message);
    }
  });

  router.post('/admin/assign/apply', adminGuard, async (req, res) => {
    try {
      const rows = await loadAssignable();
      await attachLockedAssign(rows);
      const data = allocate(rows, req.body && req.body.capacity);
      for (const row of data.rows) {
        await dbQuery(
          `update public.return_signups set assign_class=$1, assign_source=$2, assign_at=now() where id=$3`,
          [row.assigned_class || null, row.assign_source || 'none', row.id]
        );
      }
      // 未通过审核的记录不参与录取，清空其历史录取结果
      await dbQuery(`update public.return_signups set assign_class=null, assign_source=null, assign_at=null where status <> 'approved'`);
      try { await setSetting('capacity', String(data.summary.capacity)); } catch (e2) { /* 忽略设置写入失败 */ }
      return ok(res, {
        ...data,
        message: `已保存录取结果：共 ${data.rows.length} 人，未录取 ${data.summary.none} 人`,
        saved: { count: data.rows.filter((r) => r.assigned_class).length, at: new Date().toISOString() }
      });
    } catch (e) {
      return fail(res, 500, '保存录取结果失败：' + e.message);
    }
  });

  // ======================= 志愿清空 / 手动调剂 =======================
  router.post('/admin/signup/clear-volunteers', adminGuard, async (req, res) => {
    try {
      const id = Number(req.body && req.body.id);
      if (!id) return fail(res, 400, '缺少报名 ID');
      const r = await dbQuery(
        `update public.return_signups
           set vol1=null, vol2=null, vol3=null,
               assign_class=null, assign_source=null, assign_at=null,
               updated_at=now()
         where id=$1 returning *`,
        [id]
      );
      if (!r.rows[0]) return fail(res, 404, '报名记录不存在');
      return ok(res, { message: '已清空该校友的三个志愿，本人刷新页面后即可重新填报', signup: fullSignup(r.rows[0]) });
    } catch (e) {
      return fail(res, 500, '清空志愿失败：' + e.message);
    }
  });

  // 一键按志愿录取：管理端“报名审核”页可直接触发，补录所有已通过但未录取的报名
  router.post('/admin/assign/auto', adminGuard, async (req, res) => {
    try {
      const out = await autoAssignAndSave();
      return ok(res, { message: out.message || '已按志愿完成录取', auto: out });
    } catch (e) {
      return fail(res, 500, '自动录取失败：' + e.message);
    }
  });

  router.post('/admin/assign/manual', adminGuard, async (req, res) => {
    try {
      const body = req.body || {};
      const id = Number(body.id);
      const className = str(body.class_name || body.className, 40);
      const force = body.force === true;
      if (!id) return fail(res, 400, '缺少报名 ID');
      if (!className) return fail(res, 400, '请选择要调剂到的班级');
      if (!CLASSES.includes(className)) return fail(res, 400, '班级不存在：' + className);
      const s = await dbQuery(`select * from public.return_signups where id=$1 limit 1`, [id]);
      const row = s.rows[0];
      if (!row) return fail(res, 404, '报名记录不存在');
      if (row.status !== 'approved') return fail(res, 400, '该报名未通过审核，不能调剂');
      const cap = Math.max(1, Math.min(200, Number(body.capacity) || Number(await getSetting('capacity', CLASS_CAPACITY_DEFAULT)) || CLASS_CAPACITY_DEFAULT));
      const used = await dbQuery(
        `select count(*)::int as n from public.return_signups where status='approved' and assign_class=$1 and id<>$2`,
        [className, id]
      );
      const n = Number((used.rows[0] && used.rows[0].n) || 0);
      if (n >= cap && !force) {
        return fail(res, 409, `${className} 已满（${n}/${cap}），如仍需安排请使用强制调剂`);
      }
      const u = await dbQuery(
        `update public.return_signups set assign_class=$1, assign_source='manual', assign_at=now(), updated_at=now() where id=$2 returning *`,
        [className, id]
      );
      return ok(res, { message: `已将 ${row.name} 手动调剂到 ${className}`, signup: fullSignup(u.rows[0]) });
    } catch (e) {
      return fail(res, 500, '手动调剂失败：' + e.message);
    }
  });

  router.post('/admin/assign/unassign', adminGuard, async (req, res) => {
    try {
      const id = Number(req.body && req.body.id);
      if (!id) return fail(res, 400, '缺少报名 ID');
      const u = await dbQuery(
        `update public.return_signups set assign_class=null, assign_source=null, assign_at=null, updated_at=now() where id=$1 returning *`,
        [id]
      );
      if (!u.rows[0]) return fail(res, 404, '报名记录不存在');
      return ok(res, { message: `已取消 ${u.rows[0].name} 的录取结果`, signup: fullSignup(u.rows[0]) });
    } catch (e) {
      return fail(res, 500, '取消录取失败：' + e.message);
    }
  });

  // ======================= 征集志愿（无人班级） + 自动提档 =======================
  async function getSetting(key, def) {
    const r = await dbQuery(`select value from public.return_settings where key=$1 limit 1`, [key]);
    return (r.rows[0] && r.rows[0].value) || def;
  }

  async function setSetting(key, value) {
    await dbQuery(
      `insert into public.return_settings (key, value, updated_at) values ($1,$2,now())
       on conflict (key) do update set value=excluded.value, updated_at=now()`,
      [key, String(value)]
    );
  }

  // 当前录取占用情况（以库里已保存的 assign_class 为准）
  async function classUsage() {
    const cap = Math.max(1, Math.min(200, Number(await getSetting('capacity', CLASS_CAPACITY_DEFAULT)) || CLASS_CAPACITY_DEFAULT));
    const r = await dbQuery(
      `select assign_class as name, count(*)::int as n from public.return_signups
        where status='approved' and coalesce(assign_class,'') <> '' group by 1`
    );
    const used = {};
    r.rows.forEach((row) => { used[row.name] = Number(row.n) || 0; });
    const classes = CLASSES.map((c) => ({
      name: c, grade: classGrade(c), used: used[c] || 0, capacity: cap, left: Math.max(0, cap - (used[c] || 0))
    }));
    const assigned = classes.reduce((a, c) => a + c.used, 0);
    return { cap, classes, assigned, emptyClasses: classes.filter((c) => c.used === 0) };
  }

  // 自动提档：按填报时间先后（created_at asc）依次检索三个志愿并调剂，直接落库
  async function autoAssignAndSave() {
    // 已落库的人工/征集结果按“锁定行”参与重算：人工安排原样保留，其余按平行志愿重新提档
    const cap = Number(await getSetting('capacity', CLASS_CAPACITY_DEFAULT)) || CLASS_CAPACITY_DEFAULT;
    const rows = await loadAssignable();
    if (!rows.length) return { skipped: true, message: '暂无审核通过的报名' };
    const lockedCount = await attachLockedAssign(rows);
    const data = allocate(rows, cap);
    for (const row of data.rows) {
      if (row.locked) continue;
      await dbQuery(
        `update public.return_signups set assign_class=$1, assign_source=$2, assign_at=now() where id=$3`,
        [row.assigned_class || null, row.assign_source || 'none', row.id]
      );
    }
    const doneCount = data.rows.length - data.summary.none;
    return { skipped: false, total: data.rows.length, none: data.summary.none, locked: lockedCount, message: `已按志愿录取 ${doneCount} 人（含调剂），未录取 ${data.summary.none} 人` };
  }

  // ---------- 用户端 ----------
  router.get('/collect', requireReturnUser, async (req, res) => {
    try {
      const status = await getSetting('collect_status', 'closed');
      const usage = await classUsage();
      const mine = await dbQuery(`select * from public.return_collect where user_id=$1 order by id desc limit 1`, [req.returnUserId]);
      const list = await dbQuery(
        `select c.*, u.username from public.return_collect c join public.return_users u on u.id=c.user_id
          order by c.created_at asc limit 300`
      );
      const canFill = status === 'open';
      return ok(res, {
        status,
        open: canFill,
        classes: usage.classes.map((c) => ({ name: c.name, grade: c.grade, left: c.left, capacity: c.capacity })),
        empty_classes: usage.emptyClasses.map((c) => ({ name: c.name, grade: c.grade, left: c.left })),
        assigned: usage.assigned,
        mine: mine.rows[0] ? {
          id: Number(mine.rows[0].id),
          vol1: mine.rows[0].vol1 || '', vol2: mine.rows[0].vol2 || '', vol3: mine.rows[0].vol3 || '',
          assign_class: mine.rows[0].assign_class || '',
          created_at: mine.rows[0].created_at
        } : null,
        // 名单只在通道关闭后公布
        list: canFill ? [] : list.rows.map((r) => ({
          name: r.name || '', username: r.username || '',
          assign_class: r.assign_class || '',
          vol1: r.vol1 || '', vol2: r.vol2 || '', vol3: r.vol3 || '',
          created_at: r.created_at
        }))
      });
    } catch (e) {
      return fail(res, 500, '读取征集志愿失败：' + e.message);
    }
  });

  router.post('/collect/submit', requireReturnUser, async (req, res) => {
    try {
      const status = await getSetting('collect_status', 'closed');
      if (status !== 'open') return fail(res, 403, '征集志愿通道未开放');
      const body = req.body || {};
      const vols = [str(body.vol1, 40), str(body.vol2, 40), str(body.vol3, 40)];
      if (!vols[0]) return fail(res, 400, '请至少选择第一志愿');
      const usage = await classUsage();
      const empties = usage.emptyClasses.map((c) => c.name);
      const picked = vols.filter(Boolean);
      if (new Set(picked).size !== picked.length) return fail(res, 400, '志愿不能重复选择');
      for (const v of picked) {
        if (!CLASSES.includes(v)) return fail(res, 400, '班级不存在：' + v);
        if (!empties.includes(v)) return fail(res, 409, `${v} 已有人报名，不在征集名单内`);
      }
      const u = await dbQuery(`select * from public.return_users where id=$1 limit 1`, [req.returnUserId]);
      const user = u.rows[0];
      if (!user) return fail(res, 404, '账号不存在');
      const s = await dbQuery(
        `select * from public.return_signups where user_id=$1 and status='approved' order by id desc limit 1`, [user.id]
      );
      const signup = s.rows[0];
      const r = await dbQuery(
        `insert into public.return_collect (user_id, name, phone, grad_year, vol1, vol2, vol3)
         values ($1,$2,$3,$4,$5,$6,$7)
         on conflict (user_id) do update set vol1=excluded.vol1, vol2=excluded.vol2, vol3=excluded.vol3,
           assign_class=null, assign_source=null, assign_at=null, created_at=now()
         returning *`,
        [user.id, (signup && signup.name) || user.name || user.username, (signup && signup.phone) || user.phone || '',
         (signup && signup.grad_year) || '', vols[0], vols[1] || null, vols[2] || null]
      );
      // 仅参观预约者填报征集志愿后，视为转为参加宣讲
      if (signup && signup.only_visit) {
        await dbQuery(
          `update public.return_signups set only_visit=false, vol1=$1, vol2=$2, vol3=$3, updated_at=now() where id=$4`,
          [vols[0], vols[1] || null, vols[2] || null, signup.id]
        );
      }
      return ok(res, { message: '征集志愿已提交，等待管理员确认（通道关闭后公布结果）', collect: { id: Number(r.rows[0].id), vol1: vols[0], vol2: vols[1], vol3: vols[2] } });
    } catch (e) {
      return fail(res, 500, '提交征集志愿失败：' + e.message);
    }
  });

  // ---------- 管理端 ----------
  router.get('/admin/collect', adminGuard, async (req, res) => {
    try {
      const status = await getSetting('collect_status', 'closed');
      const usage = await classUsage();
      const r = await dbQuery(
        `select c.*, u.username from public.return_collect c join public.return_users u on u.id=c.user_id
          order by c.created_at asc limit 500`
      );
      return ok(res, {
        status,
        capacity: usage.cap,
        assigned: usage.assigned,
        classes: usage.classes,
        empty_classes: usage.emptyClasses,
        items: r.rows.map((x) => ({
          id: Number(x.id), name: x.name || '', username: x.username || '', phone: x.phone || '',
          grad_year: x.grad_year || '', vol1: x.vol1 || '', vol2: x.vol2 || '', vol3: x.vol3 || '',
          assign_class: x.assign_class || '', created_at: x.created_at
        }))
      });
    } catch (e) {
      return fail(res, 500, '读取征集志愿失败：' + e.message);
    }
  });

  router.post('/admin/collect/status', adminGuard, async (req, res) => {
    try {
      const status = str(req.body && req.body.status, 10);
      if (!['open', 'closed'].includes(status)) return fail(res, 400, '无效的通道状态');
      await setSetting('collect_status', status);
      let message = status === 'open' ? '征集志愿通道已开放，校友端即可填报' : '征集志愿通道已关闭，名单已公布';
      if (status === 'closed') {
        // 关闭时按填报时间先后自动分配征集志愿
        const usage = await classUsage();
        const left = {};
        usage.classes.forEach((c) => { left[c.name] = c.left; });
        const items = await dbQuery(`select * from public.return_collect where coalesce(assign_class,'') = '' order by created_at asc, id asc limit 500`);
        let n = 0;
        for (const it of items.rows) {
          const vols = [it.vol1, it.vol2, it.vol3].map((v) => String(v || '').trim()).filter(Boolean);
          const pick = vols.find((v) => (left[v] || 0) > 0);
          if (!pick) continue;
          left[pick] -= 1;
          await dbQuery(`update public.return_collect set assign_class=$1, assign_source='collect', assign_at=now() where id=$2`, [pick, it.id]);
          await dbQuery(
            `update public.return_signups set assign_class=$1, assign_source='collect', assign_at=now(), updated_at=now()
              where id = (select id from public.return_signups where user_id=$2 and status='approved' order by id desc limit 1)`,
            [pick, it.user_id]
          );
          n += 1;
        }
        if (n) message += `，系统已按填报时间自动分配 ${n} 人`;
      }
      return ok(res, { status, message });
    } catch (e) {
      return fail(res, 500, '切换征集通道失败：' + e.message);
    }
  });

  router.post('/admin/collect/assign', adminGuard, async (req, res) => {
    try {
      const id = Number(req.body && req.body.id);
      const className = str(req.body && req.body.class_name, 40);
      if (!id) return fail(res, 400, '缺少征集记录 ID');
      if (!className) return fail(res, 400, '请选择班级');
      if (!CLASSES.includes(className)) return fail(res, 400, '班级不存在：' + className);
      const r = await dbQuery(
        `update public.return_collect set assign_class=$1, assign_source='manual', assign_at=now() where id=$2 returning *`,
        [className, id]
      );
      if (!r.rows[0]) return fail(res, 404, '征集记录不存在');
      await dbQuery(
        `update public.return_signups set assign_class=$1, assign_source='collect', assign_at=now(), updated_at=now()
          where id = (select id from public.return_signups where user_id=$2 and status='approved' order by id desc limit 1)`,
        [className, r.rows[0].user_id]
      );
      return ok(res, { message: `已将 ${r.rows[0].name} 安排到 ${className}` });
    } catch (e) {
      return fail(res, 500, '征集志愿分配失败：' + e.message);
    }
  });

  // 删除征集志愿记录（清理无效/重复填报）
  router.post('/admin/collect/remove', adminGuard, async (req, res) => {
    try {
      const id = Number(req.body && req.body.id);
      if (!id) return fail(res, 400, '缺少征集记录 ID');
      const r = await dbQuery(`delete from public.return_collect where id=$1 returning name`, [id]);
      if (!r.rows[0]) return fail(res, 404, '征集记录不存在');
      return ok(res, { message: `已删除 ${r.rows[0].name || ''} 的征集志愿记录` });
    } catch (e) {
      return fail(res, 500, '删除征集记录失败：' + e.message);
    }
  });

  // ======================= 忘记密码（姓名比对 + 管理员批准后自动重置） =======================
  function makeTempPassword() {
    const chars = 'abcdefghjkmnpqrstuvwxyz23456789';
    let out = '';
    for (let i = 0; i < 8; i++) out += chars[Math.floor(Math.random() * chars.length)];
    return out;
  }

  async function findUsersByName(name, phone) {
    const params = [name];
    let sql = `select * from public.return_users where lower(name)=lower($1)`;
    if (phone) { params.push(phone); sql += ` and phone=$2`; }
    const r = await dbQuery(sql + ' order by id asc limit 6', params);
    return r.rows;
  }

  router.post('/forgot', async (req, res) => {
    try {
      const body = req.body || {};
      const name = str(body.name, 40);
      const phone = str(body.phone, 11);
      if (!name) return fail(res, 400, '请填写注册时使用的真实姓名');
      const rows = await findUsersByName(name, phone);
      if (!rows.length) {
        return fail(res, 404, phone ? '没有找到姓名和手机号都匹配的账号，请核对后重试' : '系统中没有找到该姓名的账号，请补充注册手机号后重试');
      }
      if (rows.length > 1) {
        return fail(res, 409, '检测到多个同名账号，请补充注册手机号后再试');
      }
      const user = rows[0];
      const existed = await dbQuery(
        `select * from public.return_pwd_resets where user_id=$1 and status in ('pending','approved') order by id desc limit 1`,
        [user.id]
      );
      let row = existed.rows[0];
      if (!row) {
        const ins = await dbQuery(
          `insert into public.return_pwd_resets (user_id, name, username, phone, status) values ($1,$2,$3,$4,'pending') returning *`,
          [user.id, user.name, user.username, user.phone]
        );
        row = ins.rows[0];
      }
      const approved = row.status === 'approved';
      return ok(res, {
        message: approved
          ? '管理员已批准你的重置申请，请使用新密码登录'
          : '重置申请已提交，管理员批准后系统会自动重置密码',
        request: {
          id: Number(row.id),
          status: row.status,
          username: (user.phone || user.username),
          login_phone: (user.phone || user.username),
          temp_password: approved ? (row.temp_password || '') : '',
          created_at: row.created_at
        }
      });
    } catch (e) {
      return fail(res, 500, '提交申请失败：' + e.message);
    }
  });

  router.post('/forgot/query', async (req, res) => {
    try {
      const body = req.body || {};
      const name = str(body.name, 40);
      const phone = str(body.phone, 11);
      if (!name) return fail(res, 400, '请填写真实姓名');
      const rows = await findUsersByName(name, phone);
      if (!rows.length) return fail(res, 404, '没有找到匹配的账号，请核对姓名');
      if (rows.length > 1) return fail(res, 409, '检测到多个同名账号，请补充注册手机号');
      const user = rows[0];
      const q = await dbQuery(
        `select * from public.return_pwd_resets where user_id=$1 order by id desc limit 1`,
        [user.id]
      );
      const row = q.rows[0];
      if (!row) return ok(res, { request: null, message: '还没有提交过重置申请' });
      return ok(res, {
        message: row.status === 'approved' ? '管理员已批准，请用新密码登录' :
          row.status === 'rejected' ? '申请未通过，请联系管理员' :
            row.status === 'used' ? '临时密码已使用过，如仍无法登录请重新提交申请' : '申请正在等待管理员批准',
        request: {
          id: Number(row.id),
          status: row.status,
          username: (user.phone || user.username),
          login_phone: (user.phone || user.username),
          temp_password: row.status === 'approved' ? (row.temp_password || '') : '',
          created_at: row.created_at,
          handled_at: row.handled_at
        }
      });
    } catch (e) {
      return fail(res, 500, '查询失败：' + e.message);
    }
  });

  router.get('/admin/reset-requests', adminGuard, async (req, res) => {
    try {
      const r = await dbQuery(`
        select r.*, u.approval_status, u.last_login_at
        from public.return_pwd_resets r
        join public.return_users u on u.id = r.user_id
        order by case r.status when 'pending' then 0 else 1 end, r.created_at desc
        limit 300`);
      return ok(res, {
        items: r.rows.map((row) => ({
          id: Number(row.id),
          user_id: Number(row.user_id),
          name: row.name || '',
          username: row.username || '',
          phone: row.phone || '',
          status: row.status,
          temp_password: row.temp_password || '',
          approval_status: row.approval_status || 'approved',
          last_login_at: row.last_login_at,
          created_at: row.created_at,
          handled_at: row.handled_at
        })),
        pending: r.rows.filter((row) => row.status === 'pending').length
      });
    } catch (e) {
      return fail(res, 500, '读取重置申请失败：' + e.message);
    }
  });

  router.post('/admin/reset-requests/decide', adminGuard, async (req, res) => {
    try {
      const id = Number(req.body && req.body.id);
      const status = str(req.body && req.body.status, 20);
      const operator = str((req.user && (req.user.username || req.user.account || req.user.name || req.user.email)) || '', 40) || 'admin';
      if (!id) return fail(res, 400, '缺少申请 ID');
      if (!['approved', 'rejected'].includes(status)) return fail(res, 400, '无效的处理状态');
      const q = await dbQuery(`select * from public.return_pwd_resets where id=$1 limit 1`, [id]);
      const reqRow = q.rows[0];
      if (!reqRow) return fail(res, 404, '申请不存在');
      if (status === 'rejected') {
        const u = await dbQuery(
          `update public.return_pwd_resets set status='rejected', handled_at=now(), handled_by=$1 where id=$2 returning *`,
          [operator, id]
        );
        return ok(res, { message: '已拒绝该重置申请', request: { id: Number(u.rows[0].id), status: 'rejected' } });
      }
      const temp = makeTempPassword();
      const hash = await bcrypt.hash(temp, 10);
      await dbQuery(`update public.return_users set password_hash=$1, updated_at=now() where id=$2`, [hash, reqRow.user_id]);
      const u = await dbQuery(
        `update public.return_pwd_resets set status='approved', temp_password=$1, handled_at=now(), handled_by=$2 where id=$3 returning *`,
        [temp, operator, id]
      );
      return ok(res, {
        message: `已批准，${reqRow.name} 的密码已重置为临时密码，请告知本人登录后立即修改`,
        request: { id: Number(u.rows[0].id), status: 'approved', temp_password: temp }
      });
    } catch (e) {
      return fail(res, 500, '处理重置申请失败：' + e.message);
    }
  });

  // ======================= 现场签到 =======================
  const CHECKIN_MODES = ['geo', 'qr', 'code'];
  const CHECKIN_MODE_TEXT = { geo: '地点定位签到', qr: '扫码签到', code: '签到码签到' };

  function haversine(lat1, lng1, lat2, lng2) {
    const R = 6371000;
    const rad = d => (d * Math.PI) / 180;
    const dLat = rad(lat2 - lat1);
    const dLng = rad(lng2 - lng1);
    const a = Math.sin(dLat / 2) ** 2 + Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(dLng / 2) ** 2;
    return Math.round(2 * R * Math.asin(Math.min(1, Math.sqrt(a))));
  }
  function newCode() { return String(Math.floor(100000 + Math.random() * 900000)); }
  function checkinPublic(row) {
    if (!row) return null;
    return {
      id: Number(row.id),
      mode: row.mode,
      mode_text: CHECKIN_MODE_TEXT[row.mode] || row.mode,
      title: row.title,
      code: row.code,
      lat: row.lat == null ? null : Number(row.lat),
      lng: row.lng == null ? null : Number(row.lng),
      radius: Number(row.radius) || 500,
      status: row.status,
      created_at: row.created_at,
      closed_at: row.closed_at
    };
  }
  async function activeCheckin() {
    const r = await dbQuery(`select * from public.return_checkins where status='open' order by id desc limit 1`);
    return r.rows[0] || null;
  }
  async function checkinRecords(id) {
    const r = await dbQuery(
      `select r.*, u.username from public.return_checkin_records r
         left join public.return_users u on u.id = r.user_id
        where r.checkin_id=$1 order by r.created_at asc`,
      [id]
    );
    return r.rows.map(x => ({
      id: Number(x.id),
      user_id: Number(x.user_id),
      username: x.username || '',
      name: x.name || '',
      phone: x.phone || '',
      school: x.school || '',
      mode: x.mode || '',
      mode_text: CHECKIN_MODE_TEXT[x.mode] || x.mode || '',
      distance: x.distance == null ? null : Number(x.distance),
      created_at: x.created_at
    }));
  }

  // 开启签到（管理员发起，同一时间只保留一个进行中的签到）
  router.post('/admin/checkin/open', adminGuard, async (req, res) => {
    const mode = String(req.body.mode || 'code');
    if (!CHECKIN_MODES.includes(mode)) return fail(res, 400, '签到方式无效，只能是 geo / qr / code');
    const title = str(req.body.title, 60) || '2027 年校友返校现场签到';
    let lat = null, lng = null, radius = 500;
    if (mode === 'geo') {
      lat = Number(req.body.lat);
      lng = Number(req.body.lng);
      if (!Number.isFinite(lat) || !Number.isFinite(lng)) return fail(res, 400, '地点定位签到需要先获取或填写签到地点坐标');
      radius = Math.min(5000, Math.max(50, Number(req.body.radius) || 500));
    }
    await dbQuery(`update public.return_checkins set status='closed', closed_at=now() where status='open'`);
    const r = await dbQuery(
      `insert into public.return_checkins (mode, title, code, lat, lng, radius, status, created_by)
       values ($1,$2,$3,$4,$5,$6,'open',$7) returning *`,
      [mode, title, newCode(), lat, lng, radius, str(req.body.by, 60) || 'admin']
    );
    return ok(res, { message: '签到已开启，' + (CHECKIN_MODE_TEXT[mode] || mode), session: checkinPublic(r.rows[0]) });
  });

  // 当前签到状态 + 实时签到名单
  router.get('/admin/checkin/active', adminGuard, async (req, res) => {
    const s = await activeCheckin();
    if (!s) return ok(res, { session: null, records: [], count: 0 });
    const rows = await checkinRecords(s.id);
    return ok(res, { session: checkinPublic(s), records: rows, count: rows.length });
  });

  // 结束签到
  router.post('/admin/checkin/close', adminGuard, async (req, res) => {
    const id = Number(req.body.id) || 0;
    const r = id
      ? await dbQuery(`update public.return_checkins set status='closed', closed_at=now() where id=$1 and status='open' returning *`, [id])
      : await dbQuery(`update public.return_checkins set status='closed', closed_at=now() where status='open' returning *`);
    if (!r.rows[0]) return fail(res, 404, '没有进行中的签到');
    const rows = await checkinRecords(r.rows[0].id);
    return ok(res, { message: `签到已结束，共 ${rows.length} 人签到`, session: checkinPublic(r.rows[0]), count: rows.length, records: rows });
  });

  // 历史签到场次
  router.get('/admin/checkin/history', adminGuard, async (req, res) => {
    const r = await dbQuery(
      `select c.*, (select count(*)::int from public.return_checkin_records x where x.checkin_id=c.id) as n
         from public.return_checkins c order by c.id desc limit 20`
    );
    return ok(res, {
      sessions: r.rows.map(x => ({ ...checkinPublic(x), count: Number(x.n) || 0 }))
    });
  });

  // 历史场次明细
  router.get('/admin/checkin/records', adminGuard, async (req, res) => {
    const id = Number(req.query.id) || 0;
    if (!id) return fail(res, 400, '缺少场次 id');
    const s = await dbQuery(`select * from public.return_checkins where id=$1 limit 1`, [id]);
    if (!s.rows[0]) return fail(res, 404, '场次不存在');
    const rows = await checkinRecords(id);
    return ok(res, { session: checkinPublic(s.rows[0]), records: rows, count: rows.length });
  });

  // 二维码图片（扫码签到用；前端 <img> 无法带 token，因此公开，但必须匹配进行中的签到码）
  router.get('/checkin/qr', async (req, res) => {
    const code = str(req.query.code, 12);
    if (!code) return res.status(400).send('缺少 code');
    if (!QRCode) return res.status(503).send('二维码服务未安装');
    const r = await dbQuery(`select * from public.return_checkins where code=$1 order by id desc limit 1`, [code]);
    if (!r.rows[0]) return res.status(404).send('签到码不存在');
    try {
      const buf = await QRCode.toBuffer(code, { type: 'png', width: 900, margin: 3, errorCorrectionLevel: 'M' });
      res.setHeader('Content-Type', 'image/png');
      res.setHeader('Cache-Control', 'no-store');
      return res.end(buf);
    } catch (e) {
      return res.status(500).send('二维码生成失败');
    }
  });

  // 校友端：查看当前签到
  router.get('/checkin/active', requireReturnUser, async (req, res) => {
    const s = await activeCheckin();
    if (!s) return ok(res, { session: null, mine: null, count: 0 });
    const me = await dbQuery(
      `select * from public.return_checkin_records where checkin_id=$1 and user_id=$2 limit 1`,
      [s.id, req.returnUserId]
    );
    const c = await dbQuery(`select count(*)::int as n from public.return_checkin_records where checkin_id=$1`, [s.id]);
    const mine = me.rows[0]
      ? {
        at: me.rows[0].created_at,
        distance: me.rows[0].distance == null ? null : Number(me.rows[0].distance),
        mode_text: CHECKIN_MODE_TEXT[me.rows[0].mode] || me.rows[0].mode || ''
      }
      : null;
    return ok(res, {
      session: {
        id: Number(s.id), mode: s.mode, mode_text: CHECKIN_MODE_TEXT[s.mode] || s.mode,
        title: s.title, radius: Number(s.radius) || 500,
        created_at: s.created_at
      },
      mine,
      count: Number(c.rows[0].n) || 0
    });
  });

  // 校友端：签到
  router.post('/checkin/submit', requireReturnUser, async (req, res) => {
    const s = await activeCheckin();
    if (!s) return fail(res, 404, '当前没有进行中的签到');
    const dup = await dbQuery(
      `select created_at from public.return_checkin_records where checkin_id=$1 and user_id=$2 limit 1`,
      [s.id, req.returnUserId]
    );
    if (dup.rows[0]) {
      return ok(res, { message: '你已完成签到，无需重复签到', already: true, at: dup.rows[0].created_at });
    }
    let lat = null, lng = null, distance = null;
    if (s.mode === 'geo') {
      lat = Number(req.body.lat);
      lng = Number(req.body.lng);
      if (!Number.isFinite(lat) || !Number.isFinite(lng)) return fail(res, 400, '未能获取你的位置，请允许定位后重试');
      distance = haversine(Number(s.lat), Number(s.lng), lat, lng);
      if (distance > (Number(s.radius) || 500)) {
        return fail(res, 400, `你距签到地点约 ${distance} 米，超出 ${s.radius} 米范围，签到失败`);
      }
    } else {
      const code = str(req.body.code, 12);
      if (!code) return fail(res, 400, s.mode === 'qr' ? '请扫码后签到' : '请输入签到码');
      if (code !== s.code) return fail(res, 400, '签到码不正确');
    }
    const u = await loadUser(req.returnUserId);
    const sg = await dbQuery(
      `select school from public.return_signups where user_id=$1 and status='approved' order by id desc limit 1`,
      [req.returnUserId]
    );
    const school = (sg.rows[0] && sg.rows[0].school) || '';
    await dbQuery(
      `insert into public.return_checkin_records (checkin_id, user_id, name, phone, school, mode, lat, lng, distance)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9)
       on conflict (checkin_id, user_id) do nothing`,
      [s.id, req.returnUserId, u ? u.name : '', u ? u.phone : '', school, s.mode, lat, lng, distance]
    );
    const c = await dbQuery(`select count(*)::int as n from public.return_checkin_records where checkin_id=$1`, [s.id]);
    return ok(res, {
      message: distance == null ? '签到成功' : `签到成功，距签到地点约 ${distance} 米`,
      count: Number(c.rows[0].n) || 0,
      at: new Date().toISOString()
    });
  });

  return router;
};