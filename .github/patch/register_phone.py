#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""注册账号改为手机号：仅支持 11 位手机号；已注册账号的用户名与资料保持不变。"""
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


# ============================ router.js ============================
r = read(ROUTER)
lg = read(LOGIN)
if '注册账号仅支持 11 位手机号' in r and '手机号码（登录用户名）' in lg:
    print('[SKIP] 注册改手机号补丁已应用')
    raise SystemExit(0)

# B1 注册账号即手机号
r = sub(
    r,
    "      const username = str(body.username, 20).toLowerCase();",
    "      // 注册账号即手机号：仅支持 11 位手机号（已注册账号的用户名与资料保持不变，照常登录）\n"
    "      const username = str(body.phone || body.username, 11).toLowerCase();",
    'B1 用户名取手机号',
)

# B2 仅接受手机号
r = sub(
    r,
    "      if (!USERNAME_RE.test(username)) return fail(res, 400, '用户名需为 3-20 位字母、数字或下划线');",
    r"      if (!/^1[3-9]\d{9}$/.test(username)) return fail(res, 400, '注册账号仅支持 11 位手机号');",
    'B2 仅手机号校验',
)

# B3 手机号查重（账号名或联系方式任一命中都算已注册）
r = sub(
    r,
    """      const exists = await dbQuery(`select 1 from public.return_users where username=$1 limit 1`, [username]);
      if (exists.rows[0]) return fail(res, 409, '该用户名已被注册，请换一个');""",
    """      const exists = await dbQuery(`select username from public.return_users where username=$1 or phone=$1 limit 1`, [username]);
      if (exists.rows[0]) {
        const same = String(exists.rows[0].username || '').toLowerCase() === username;
        return fail(res, 409, same
          ? '该手机号已注册，请直接登录；忘记密码可用“忘记密码”申请重置'
          : '该手机号已绑定其他账号，请联系管理员处理');
      }""",
    'B3 手机号查重',
)

# B4 唯一索引冲突提示
r = sub(
    r,
    "      if (e && e.code === '23505') return fail(res, 409, '该用户名已被注册，请换一个');",
    "      if (e && e.code === '23505') return fail(res, 409, '该手机号已注册，请直接登录；忘记密码可用“忘记密码”申请重置');",
    'B4 唯一冲突提示',
)

write(ROUTER, r)

# ============================ login.html ============================
# L1-L4 登录框文案：手机号或原用户名
lg = sub(
    lg,
    '<label id="login-user-label" for="login-username">用户名<span class="required">*</span></label>',
    '<label id="login-user-label" for="login-username">手机号 / 用户名<span class="required">*</span></label>',
    'L1 登录标签',
)
lg = sub(
    lg,
    '<input type="text" id="login-username" placeholder="请输入用户名" autocomplete="username" spellcheck="false">',
    '<input type="text" id="login-username" placeholder="手机号（新账号）或原用户名" autocomplete="username" spellcheck="false">',
    'L2 登录输入提示',
)
lg = sub(
    lg,
    """    $('login-user-label').innerHTML = next === 'admin' ? '管理员账号<span class="required">*</span>' : '用户名<span class="required">*</span>';""",
    """    $('login-user-label').innerHTML = next === 'admin' ? '管理员账号<span class="required">*</span>' : '手机号 / 用户名<span class="required">*</span>';""",
    'L3 角色切换标签',
)
lg = sub(
    lg,
    """    $('login-username').placeholder = next === 'admin' ? '请输入管理员账号' : '请输入用户名';""",
    """    $('login-username').placeholder = next === 'admin' ? '请输入管理员账号' : '手机号（新账号）或原用户名';""",
    'L4 角色切换提示',
)

# F1 注册表单：去掉“用户名”，手机号即账号
lg = sub(
    lg,
    """                <div class="form-row">
                    <div class="form-group">
                        <label for="reg-school">所在院校 / 单位<span class="required">*</span></label>
                        <input type="text" id="reg-school" placeholder="如：哈尔滨工业大学 / 中国一重集团" maxlength="80" autocomplete="organization">
                    </div>
                    <div class="form-group">
                        <label for="reg-phone">手机号码<span class="required">*</span></label>
                        <input type="tel" id="reg-phone" placeholder="11位手机号" maxlength="11" autocomplete="tel">
                    </div>
                </div>
                <div class="form-row">
                    <div class="form-group">
                        <label for="reg-witness">证明人<span class="required">*</span></label>
                        <input type="text" id="reg-witness" placeholder="原班主任或任课教师姓名">
                    </div>
                    <div class="form-group">
                        <label for="reg-username">用户名<span class="required">*</span></label>
                        <input type="text" id="reg-username" placeholder="3-20位字母、数字或下划线" autocomplete="username" spellcheck="false">
                    </div>
                </div>
                <div class="form-row">
                    <div class="form-group">
                        <label for="reg-password">密码<span class="required">*</span></label>
                        <input type="password" id="reg-password" placeholder="至少6位" autocomplete="new-password">
                    </div>
                    <div class="form-group">
                        <label for="reg-confirm">确认密码<span class="required">*</span></label>
                        <input type="password" id="reg-confirm" placeholder="请再次输入密码" autocomplete="new-password">
                    </div>
                </div>""",
    """                <div class="form-row">
                    <div class="form-group">
                        <label for="reg-school">所在院校 / 单位<span class="required">*</span></label>
                        <input type="text" id="reg-school" placeholder="如：哈尔滨工业大学 / 中国一重集团" maxlength="80" autocomplete="organization">
                    </div>
                    <div class="form-group">
                        <label for="reg-witness">证明人<span class="required">*</span></label>
                        <input type="text" id="reg-witness" placeholder="原班主任或任课教师姓名">
                    </div>
                </div>
                <div class="form-row">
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
    'F1 注册表单改造',
)

# J1-J3 提交流程改取手机号
lg = sub(
    lg,
    "    const username = $('reg-username').value.trim();",
    "    const username = phone;   // 注册账号即手机号（已注册账号不受影响）",
    'J1 用户名取手机号',
)
lg = sub(
    lg,
    "    if (!/^1\\d{10}$/.test(phone)) return setStatus(status, '请填写正确的 11 位手机号');",
    "    if (!/^1[3-9]\\d{9}$/.test(phone)) return setStatus(status, '请填写正确的 11 位手机号（注册账号即手机号）');",
    'J2 手机号校验',
)
lg = sub(
    lg,
    "    if (!/^[a-zA-Z0-9_]{3,20}$/.test(username)) return setStatus(status, '用户名须为 3-20 位字母、数字或下划线');",
    "    if (!/^1[3-9]\\d{9}$/.test(username)) return setStatus(status, '注册账号仅支持 11 位手机号');",
    'J3 去掉短用户名校验',
)

write(LOGIN, lg)
print('[OK] 注册改手机号补丁已应用')
