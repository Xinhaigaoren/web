#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""调剂修复补丁 2：一键录取兼容旧版后端（无 /admin/assign/auto 时回落到 /admin/assign/apply）。"""
import io
import os

BASE = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
ADMIN = os.path.join(BASE, 'return', 'admin.html')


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


a = read(ADMIN)
if 'function runAutoAssign' in a:
    print('[SKIP] 补丁 2 已应用')
    raise SystemExit(0)

# 统一入口：优先新接口，旧版后端回落到“保存录取结果”
a = sub(
    a,
    """/* 一键按志愿录取：补录所有已通过但还没录取的报名，人工调剂结果保留 */""",
    """/* 统一入口：优先用后端一键录取接口；后端仍是旧版（没有该接口）时回落到“保存录取结果”接口 */
async function runAutoAssign() {
    try {
        const d = await api('/api/return/admin/assign/auto', { method: 'POST', body: '{}' });
        return (d && d.message) || '已按志愿完成录取';
    } catch (e) {
        if (!/接口不存在|HTTP 404/.test(String(e && e.message))) throw e;
        const d2 = await api('/api/return/admin/assign/apply', {
            method: 'POST',
            body: JSON.stringify({ capacity: capNowAssign() })
        });
        return (d2 && d2.message) || '已按志愿完成录取';
    }
}

/* 一键按志愿录取：补录所有已通过但还没录取的报名，人工调剂结果保留 */""",
    'P2a 统一入口函数',
)

# 自愈逻辑改走统一入口
a = sub(
    a,
    """    api('/api/return/admin/assign/auto', { method: 'POST', body: '{}' })
        .then(() => { loadAll(true); loadAssign().catch(() => { }); })
        .catch(() => { });""",
    """    runAutoAssign()
        .then(() => { loadAll(true); loadAssign().catch(() => { }); })
        .catch(() => { });""",
    'P2b 自愈走统一入口',
)

# 按钮逻辑改走统一入口
a = sub(
    a,
    """        const d = await api('/api/return/admin/assign/auto', { method: 'POST', body: '{}' });
        await loadAll(true);
        await loadAssign().catch(() => { });
        alert(d.message || '已按志愿完成录取');""",
    """        const msg = await runAutoAssign();
        await loadAll(true);
        await loadAssign().catch(() => { });
        alert(msg);""",
    'P2c 按钮走统一入口',
)

write(ADMIN, a)
print('[OK] 补丁 2 已应用')
