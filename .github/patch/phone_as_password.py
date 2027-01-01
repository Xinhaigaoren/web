#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""登录账号与密码统一为本人手机号：注册不再单独设密码（密码即手机号），登录时密码也接受手机号。"""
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
if 'password === p' in r and '手机号码（登录账号＋密码）' in lg:
    print('[SKIP] 手机号即密码补丁已应用')
    raise SystemExit(0)

# ---------- 后端 ----------
# 1) 注册：未单独提供密码时，密码默认取手机号
r = sub(
    r,
    "      const password = String(body.password || '');",
    "      // 账号与密码统一为本人手机号：未填密码时直接以手机号作为初始密码\n      const password = String(body.password || body.phone || '');",
    'P1 注册密码默认手机号',
)

# 2) 登录：密码允许直接填本人手机号
r = sub(
    r,
    """      let row = null;
      for (const cand of r.rows) {
        if (await bcrypt.compare(password, cand.password_hash)) { row = cand; break; }
      }""",
    """      let row = null;
      for (const cand of r.rows) {
        if (await bcrypt.compare(password, cand.password_hash)) { row = cand; break; }
        // 账号与密码统一为本人手机号：密码可直接填注册手机号
        const p = String(cand.phone || '');
        if (p && password === p) { row = cand; break; }
      }""",
    'P2 密码可为手机号',
)

write(ROUTER, r)

# ---------- 前端：注册表单只留手机号 ----------
lg = sub(
    lg,
    """                <div class="form-row">
                    <div class="form-group">
                        <label for="reg-phone">手机号码（登录用户名）<span class="required">*</span></label>
                        <input type="tel" id="reg-phone" placeholder="请输入 11 位手机号" maxlength="11" inputmode="numeric" autocomplete="tel" oninput="this.value=this.value.replace(/\\D/g,'').slice(0,11)">
                        <p class="form-hint" style="margin:0.35rem 0 0;color:#64748b;font-size:0.78rem;line-height:1.55">注册账号即本手机号，仅支持 11 位手机号；登录时使用「手机号 + 密码」。</p>
                    </div>
                    <div class="form-group">
                        <label for="reg-password">密码<span class="required">*</span></label>
                        <input type="password" id="reg-password" placeholder="至少6位" autocomplete="new-password">
                    </div>
                </div>
                <div class="form-row">
                    <div class="form-group">
                        <label for="reg-confirm">确认密码<span class="required">*</span></label>
                        <input type="password" id="reg-confirm" placeholder="请再次输入密码" autocomplete="new-password">
                    </div>
                </div>""",
    """                <div class="form-row">
                    <div class="form-group">
                        <label for="reg-phone">手机号码（登录账号＋密码）<span class="required">*</span></label>
                        <input type="tel" id="reg-phone" placeholder="请输入 11 位手机号" maxlength="11" inputmode="numeric" autocomplete="tel" oninput="this.value=this.value.replace(/\\D/g,'').slice(0,11)">
                        <p class="form-hint" style="margin:0.35rem 0 0;color:#64748b;font-size:0.78rem;line-height:1.55">仅支持 11 位手机号；登录时账号与密码都填这个手机号，无需另设密码。</p>
                    </div>
                </div>""",
    'F1 注册表单只留手机号',
)

lg = sub(
    lg,
    """    const password = $('reg-password').value;
    const confirm = $('reg-confirm').value;""",
    "    const password = phone;   // 登录密码即手机号",
    'F2 注册密码取手机号',
)

lg = sub(
    lg,
    """    if (password.length < 6) return setStatus(status, '密码长度不能少于 6 位');
    if (password !== confirm) return setStatus(status, '两次输入的密码不一致');
""",
    '',
    'F3 去掉密码校验',
)

# 登录框：密码栏提示与标签
lg = sub(
    lg,
    '<label id="login-pwd-label" for="login-password">密码<span class="required">*</span></label>',
    '<label id="login-pwd-label" for="login-password">密码（默认为手机号）<span class="required">*</span></label>',
    'F4 密码标签',
)
lg = sub(
    lg,
    """    $('login-pwd-label').innerHTML = '密码<span class="required">*</span>';""",
    """    $('login-pwd-label').innerHTML = next === 'admin' ? '密码<span class="required">*</span>' : '密码（默认为手机号）<span class="required">*</span>';""",
    'F5 密码标签（切换角色）',
)
lg = sub(
    lg,
    '<input type="password" id="login-password" placeholder="请输入登录密码" autocomplete="current-password">',
    '<input type="password" id="login-password" placeholder="默认为本人手机号" autocomplete="current-password">',
    'F6 密码占位',
)

# 老账号提示文案同步为新口径
lg = sub(
    lg,
    '早期用用户名注册的账号，可继续用「原用户名 + 密码」登录；系统升级完成后，用注册手机号也能直接登录。',
    '登录账号与密码均填写本人注册手机号；早期注册的账号也可用「原用户名 + 原密码」登录。',
    'F7 登录提示文案',
)

write(LOGIN, lg)
print('[OK] 手机号即密码补丁已应用')
