#!/usr/bin/env python3
"""统一前端页面里的咨询联络电话：18545372006 -> 18445317008。

只改前端展示页面（return/login.html、return/user.html），
后端 server/server.js 中的历史管理员/校友账号数据保持原样，不做替换。
"""
import pathlib

OLD = "18545372006"
NEW = "18445317008"
TARGETS = ["return/login.html", "return/user.html"]

root = pathlib.Path(__file__).resolve().parents[2]
changed = []
for rel in TARGETS:
    p = root / rel
    text = p.read_text(encoding="utf-8")
    if OLD in text:
        p.write_text(text.replace(OLD, NEW), encoding="utf-8")
        changed.append(rel)

print("contact phone updated:", changed)
