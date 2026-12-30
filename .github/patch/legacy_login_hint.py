#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""后端尚未升级到「手机号登录」版本时，在登录框下方给出老账号可用原用户名登录的提示；后端升级后提示自动消失。"""
import io
import os

BASE = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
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


lg = read(LOGIN)
if 'legacy-login-hint' in lg:
    print('[SKIP] 老账号提示补丁已应用')
    raise SystemExit(0)

# 1) 登录按钮下方插入隐藏提示
lg = sub(
    lg,
    '                <p class="form-status" id="login-status" role="status"></p>',
    '                <p class="form-status" id="login-status" role="status"></p>\n'
    '                <p class="form-hint" id="legacy-login-hint" style="display:none;margin:0.1rem 0 0;color:#8a5a00;font-size:0.78rem;line-height:1.6">'
    '早期用用户名注册的账号，可继续用「原用户名 + 密码」登录；系统升级完成后，用注册手机号也能直接登录。</p>',
    'H1 提示元素',
)

# 2) 按后端版本决定是否展示
lg = sub(
    lg,
    """    setRole('user');

    // 已登录提示""",
    """    setRole('user');

    // 后端版本兜底：尚未部署“手机号登录”版本时，提示老账号仍可用原用户名登录
    (async function checkBackendVersion() {
        try {
            const h = await api('/api/return/health');
            const hint = $('legacy-login-hint');
            if (hint && h && h.version && h.version !== '2027.6.13') hint.style.display = '';
        } catch (e) { }
    })();

    // 已登录提示""",
    'H2 版本判断',
)

write(LOGIN, lg)
print('[OK] 老账号提示补丁已应用')
