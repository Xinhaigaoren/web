#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""登录统一为电话号码：老账号（短用户名）用注册手机号即可登录，短用户名继续可用；登录框文案改为“电话号码登录”。"""
import io
import os

BASE = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
ROUTER = os.path.join(BASE, 'server', 'return-api', 'router.js')
LOGIN = os.path.join(BASE, 'return', 'login.html')


def read(p):
    with io.open(p, encoding='utf-8') as f:
        return f.read()


def write(p, s):
    with io.open(p, 'w', encoding='utf-8', newline='') as f:
        f.write(s)


def sub(text, old, new, label, count=1):
    n = text.count(old)
    if n != count:
        raise SystemExit('[FAIL] %s 命中 %d 次（期望 %d）' % (label, n, count))
    return text.replace(old, new, count)


r = read(ROUTER)
lg = read(LOGIN)
if 'where username=$1 or phone=$1 order by (username=$1) desc' in r and '电话号码登录' in lg:
    print('[SKIP] 电话号码登录补丁已应用')
    raise SystemExit(0)

# ---------- 后端：/login 支持账号名或手机号 ----------
r = sub(
    r,
    """      const username = str(req.body && req.body.username, 20).toLowerCase();
      const password = String((req.body && req.body.password) || '');
      if (!username || !password) return fail(res, 400, '请输入用户名和密码');""",
    """      // 登录账号统一为注册手机号；历史上用短用户名注册的账号，用其注册手机号同样可登录
      const username = str(req.body && (req.body.username || req.body.phone || req.body.account), 20).toLowerCase();
      const password = String((req.body && req.body.password) || '');
      if (!username || !password) return fail(res, 400, '请输入电话号码和密码');""",
    'L1 登录入参',
)

r = sub(
    r,
    """      const r = await dbQuery(`select * from public.return_users where username=$1 limit 1`, [username]);
      const row = r.rows[0];
      if (!row) { noteFail(key); return fail(res, 401, '用户名或密码错误'); }
      const okPwd = await bcrypt.compare(password, row.password_hash);
      if (!okPwd) { noteFail(key); return fail(res, 401, '用户名或密码错误'); }""",
    """      const r = await dbQuery(
        `select * from public.return_users where username=$1 or phone=$1 order by (username=$1) desc, id asc`,
        [username]
      );
      let row = null;
      for (const cand of r.rows) {
        if (await bcrypt.compare(password, cand.password_hash)) { row = cand; break; }
      }
      if (!row) { noteFail(key); return fail(res, 401, '电话号码或密码错误'); }""",
    'L2 手机号登录查库',
)

# 忘记密码结果里给出可登录的电话号码
r = sub(
    r,
    "          username: user.username,",
    "          username: (user.phone || user.username),\n          login_phone: (user.phone || user.username),",
    'L3 忘记密码返回登录电话',
    count=2,
)

# 版本号递增：便于用 /api/return/health 判断后端是否已部署到新版
r = sub(
    r,
    "const API_VERSION = '2027.6.12';",
    "const API_VERSION = '2027.6.13';",
    'L4 版本号',
)

write(ROUTER, r)

# ---------- 前端：登录框只写“电话号码登录” ----------
lg = sub(
    lg,
    '<label id="login-user-label" for="login-username">手机号 / 用户名<span class="required">*</span></label>',
    '<label id="login-user-label" for="login-username">电话号码登录<span class="required">*</span></label>',
    'F0 登录标签静态文案',
)
lg = sub(
    lg,
    '<input type="text" id="login-username" placeholder="手机号（新账号）或原用户名" autocomplete="username" spellcheck="false">',
    '<input type="text" id="login-username" placeholder="请输入注册时填写的电话号码" autocomplete="username" spellcheck="false">',
    'F1 登录框提示',
)
lg = sub(
    lg,
    """    $('login-user-label').innerHTML = next === 'admin' ? '管理员账号<span class="required">*</span>' : '手机号 / 用户名<span class="required">*</span>';""",
    """    $('login-user-label').innerHTML = next === 'admin' ? '管理员账号<span class="required">*</span>' : '电话号码登录<span class="required">*</span>';""",
    'F2 登录标签',
)
lg = sub(
    lg,
    """    $('login-username').placeholder = next === 'admin' ? '请输入管理员账号' : '手机号（新账号）或原用户名';""",
    """    $('login-username').placeholder = next === 'admin' ? '请输入管理员账号' : '请输入注册时填写的电话号码';""",
    'F3 登录占位',
)
lg = sub(
    lg,
    '<label class="remember"><input type="checkbox" id="remember-me"> 记住用户名</label>',
    '<label class="remember"><input type="checkbox" id="remember-me"> 记住电话号码</label>',
    'F4 记住账号文案',
)
lg = sub(
    lg,
    "    if (!username || !password) return setStatus(status, '请填写账号和密码');",
    "    if (!username || !password) return setStatus(status, '请填写电话号码和密码');",
    'F5 登录空值提示',
)
lg = sub(
    lg,
    "你的用户名：<b>${r.username || ''}</b>",
    "你的登录电话：<b>${r.login_phone || r.username || ''}</b>",
    'F6 忘记密码结果',
)
lg = sub(
    lg,
    "用户名：<b>${r.username || ''}</b>",
    "登录电话：<b>${r.login_phone || r.username || ''}</b>",
    'F7 忘记密码待批文案',
)

write(LOGIN, lg)
print('[OK] 电话号码登录补丁已应用')
