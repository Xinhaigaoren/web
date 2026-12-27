#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""调剂修复补丁 3：审核通过后立即按志愿落库（不依赖后端新接口）。"""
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
if "if (status === 'approved') await runAutoAssign" in a:
    print('[SKIP] 补丁 3 已应用')
    raise SystemExit(0)

# 单条通过后立即按志愿落库
a = sub(
    a,
    """        await loadAll(true);
        if (status === 'rejected' && d && d.message) alert(d.message);""",
    """        if (status === 'approved') await runAutoAssign().catch(() => { });
        await loadAll(true);
        if (status === 'rejected' && d && d.message) alert(d.message);""",
    'P3a 单条通过后落库',
)

# 批量通过后立即按志愿落库
a = sub(
    a,
    """        alert(d.message + '（' + d.updated + ' 条）');
        await loadAll(true);""",
    """        alert(d.message + '（' + d.updated + ' 条）');
        await runAutoAssign().catch(() => { });
        await loadAll(true);""",
    'P3b 批量通过后落库',
)

write(ADMIN, a)
print('[OK] 补丁 3 已应用')
