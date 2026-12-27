#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""修复「调剂」：后端自动提档不再因已有人工结果整批跳过；管理端报名审核表内直接调剂（弹层选班）。"""
import io
import os

BASE = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
ROUTER = os.path.join(BASE, 'server', 'return-api', 'router.js')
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


# ============================ router.js ============================
r = read(ROUTER)
a0 = read(ADMIN)
if '/admin/assign/auto' in r and 'assignCell(it)' in a0 and 'ops-mobile' in a0:
    print('[SKIP] 补丁已应用，无需重复执行')
    raise SystemExit(0)

# R1 自动提档：不再因已存在人工/征集结果而整批跳过，改为「锁定人工行 + 其余重新提档」
r = sub(
    r,
    """    // 已有管理员手动调剂 / 征集志愿结果时不再自动覆盖，避免冲掉人工安排
    const manual = await dbQuery(
      `select count(*)::int as n from public.return_signups where status='approved' and assign_source in ('manual','collect')`
    );
    if (Number((manual.rows[0] && manual.rows[0].n) || 0) > 0) {
      return { skipped: true, message: '已存在手动调剂/征集志愿结果，本次未自动提档' };
    }
""",
    """    // 已落库的人工/征集结果按“锁定行”参与重算：人工安排原样保留，其余按平行志愿重新提档
""",
    'R1a 去掉整批跳过',
)

r = sub(
    r,
    """    const rows = await loadAssignable();
    if (!rows.length) return { skipped: true, message: '暂无审核通过的报名' };
    const data = allocate(rows, cap);
    for (const row of data.rows) {
      await dbQuery(
        `update public.return_signups set assign_class=$1, assign_source=$2, assign_at=now() where id=$3`,
        [row.assigned_class || null, row.assign_source || 'none', row.id]
      );
    }
    return { skipped: false, total: data.rows.length, none: data.summary.none, message: `已自动提档录取 ${data.rows.length} 人，未录取 ${data.summary.none} 人` };""",
    """    const rows = await loadAssignable();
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
    return { skipped: false, total: data.rows.length, none: data.summary.none, locked: lockedCount, message: `已按志愿录取 ${doneCount} 人（含调剂），未录取 ${data.summary.none} 人` };""",
    'R1b 自动提档保留人工结果并补录其余',
)

# R2 新增「一键按志愿录取」接口，供报名审核页直接调用
r = sub(
    r,
    """  router.post('/admin/assign/manual', adminGuard, async (req, res) => {""",
    """  // 一键按志愿录取：管理端“报名审核”页可直接触发，补录所有已通过但未录取的报名
  router.post('/admin/assign/auto', adminGuard, async (req, res) => {
    try {
      const out = await autoAssignAndSave();
      return ok(res, { message: out.message || '已按志愿完成录取', auto: out });
    } catch (e) {
      return fail(res, 500, '自动录取失败：' + e.message);
    }
  });

  router.post('/admin/assign/manual', adminGuard, async (req, res) => {""",
    'R2 新增 /admin/assign/auto',
)

# R3 手动调剂的班额未显式传入时，回落到系统设置里的每班名额
r = sub(
    r,
    """      const cap = Math.max(1, Math.min(200, Number(body.capacity) || CLASS_CAPACITY_DEFAULT));
      const used = await dbQuery(""",
    """      const cap = Math.max(1, Math.min(200, Number(body.capacity) || Number(await getSetting('capacity', CLASS_CAPACITY_DEFAULT)) || CLASS_CAPACITY_DEFAULT));
      const used = await dbQuery(""",
    'R3 调剂班额回落到系统设置',
)

write(ROUTER, r)

# ============================ admin.html ============================
a = read(ADMIN)

# A1 录取班级单元格改为统一渲染函数（含就地调剂入口）
a = sub(
    a,
    """            <td>${it.status === 'rejected' ? '<span class="cell-mute">已作废</span>' : (it.only_visit ? '<span class="cell-mute">不参加宣讲</span>' : (it.assign_class ? `<b class="assign-class">${esc(it.assign_class)}</b>` : '<span class="cell-mute">未录取</span>'))}</td>""",
    """            <td class="assign-cell">${assignCell(it)}</td>""",
    'A1 录取班级单元格',
)

# A2 注入渲染 / 弹层调剂 / 一键录取 辅助函数
helpers = r"""const ASSIGN_SRC_TEXT = { vol1: '第一志愿', vol2: '第二志愿', vol3: '第三志愿', adjust: '服从调剂', manual: '管理员手动调剂', collect: '征集志愿', none: '未录取' };

function classNamesForPick() {
    if (Array.isArray(window.__classNames) && window.__classNames.length) return window.__classNames;
    const out = [];
    for (let i = 1; i <= 20; i++) out.push('高一' + i + '班');
    for (let i = 1; i <= 20; i++) out.push('高二' + i + '班');
    for (let i = 1; i <= 17; i++) out.push('高三' + i + '班');
    window.__classNames = out;
    return out;
}

function capNowAssign() {
    const el = $('assign-capacity');
    const v = el ? Number(el.value) : 0;
    if (v > 0) return v;
    if (assignData && assignData.summary && assignData.summary.capacity) return Number(assignData.summary.capacity) || 5;
    return 5;
}

/* “录取班级”列：显示真实录取结果 + 就地调剂按钮（未通过审核的人不出现调剂入口） */
function assignCell(it) {
    if (it.status === 'rejected') return '<span class="cell-mute">已作废</span>';
    if (it.only_visit) return '<span class="cell-mute">不参加宣讲</span>';
    const head = it.assign_class
        ? '<b class="assign-class">' + esc(it.assign_class) + '</b>'
        : (it.status === 'pending' ? '<span class="cell-mute">待审核</span>' : '<span class="cell-mute">未录取</span>');
    const src = (it.assign_class && it.assign_source && ASSIGN_SRC_TEXT[it.assign_source])
        ? '<span class="assign-hint">' + ASSIGN_SRC_TEXT[it.assign_source] + '</span>' : '';
    if (it.status !== 'approved') return head + src;
    const opener = '<button class="btn-action btn-approve assign-open" data-id="' + it.id
        + '" data-name="' + esc(it.name) + '" data-cls="' + esc(it.assign_class || '')
        + '" onclick="openAssignPicker(this)">' + (it.assign_class ? '改班级' : '调剂') + '</button>';
    const cancel = it.assign_class ? '<button class="btn-action btn-reject" onclick="unassign(' + it.id + ',this)">取消</button>' : '';
    return head + src + '<div class="assign-quick">' + opener + cancel + '</div>';
}

/* 调剂弹层：选班级后走同一套手动调剂接口（班满会二次确认强制调剂） */
function openAssignPicker(btn) {
    const id = btn.getAttribute('data-id');
    const name = btn.getAttribute('data-name') || '';
    const cur = btn.getAttribute('data-cls') || '';
    const box = $('assign-modal');
    const sel = $('assign-modal-select');
    if (!box || !sel) return;
    sel.innerHTML = '<option value="">选择班级</option>' + classNamesForPick().map(c =>
        '<option value="' + esc(c) + '"' + (c === cur ? ' selected' : '') + '>' + esc(c) + '</option>').join('');
    $('assign-modal-title').textContent = cur ? '调整录取班级' : '调剂录取班级';
    $('assign-modal-sub').textContent = (name ? name + ' · ' : '') + (cur ? '当前：' + cur : '当前未录取');
    $('assign-modal-ok').setAttribute('onclick', "manualAssign(" + id + ", this, document.getElementById('assign-modal-select')).then(hideAssignPicker)");
    box.hidden = false;
}

function hideAssignPicker() {
    const box = $('assign-modal');
    if (box) box.hidden = true;
}

/* 自愈：整批人都没有录取结果（例如旧版后端整批跳过提档）时，进页面自动补一次录取 */
let autoHealed = false;
function maybeAutoAssign(list) {
    if (autoHealed) return;
    const approved = (list || []).filter(i => i.status === 'approved' && !i.only_visit);
    if (!approved.length) return;
    if (approved.some(i => i.assign_class)) return;
    autoHealed = true;
    api('/api/return/admin/assign/auto', { method: 'POST', body: '{}' })
        .then(() => { loadAll(true); loadAssign().catch(() => { }); })
        .catch(() => { });
}

/* 一键按志愿录取：补录所有已通过但还没录取的报名，人工调剂结果保留 */
async function autoAssignAll(btn) {
    const old = btn ? btn.textContent : '';
    if (btn) { btn.disabled = true; btn.textContent = '正在录取...'; }
    try {
        const d = await api('/api/return/admin/assign/auto', { method: 'POST', body: '{}' });
        await loadAll(true);
        await loadAssign().catch(() => { });
        alert(d.message || '已按志愿完成录取');
    } catch (e) {
        alert(e.message);
    } finally {
        if (btn) { btn.disabled = false; btn.textContent = old; }
    }
}

"""
a = sub(a, """function renderTable() {""", helpers + """function renderTable() {""", 'A2 注入辅助函数')

# A3 容量取值统一走 capNowAssign()
old_cap = "Number($('assign-capacity').value) || 5"
cnt = a.count(old_cap)
if cnt != 5:
    raise SystemExit('[FAIL] A3  capacity 表达式命中 %d 次（期望 5）' % cnt)
a = a.replace(old_cap, 'capNowAssign()')

# A4 manualAssign 支持指定下拉框前缀，调剂弹层可直接复用
a = sub(a, """async function manualAssign(id, btn) {""", """async function manualAssign(id, btn, selPrefix) {""", 'A4a manualAssign 签名')
a = sub(a, """    const sel = $('pick-' + id);""", """    const sel = (selPrefix && selPrefix.nodeType === 1) ? selPrefix : $(String(selPrefix || 'pick') + '-' + id);""", 'A4b manualAssign 下拉框')

# A9 操作列再加一个手机端可见的调剂入口（首列吸附会遮住录取班级列）
a = sub(
    a,
    """                    <button class="btn-action ops-full" onclick="clearVolunteers(${it.id},this)">清空志愿</button>""",
    """                    ${it.status === 'approved' && !it.only_visit ? `<button class="btn-action ops-full ops-mobile" data-id="${it.id}" data-name="${esc(it.name)}" data-cls="${esc(it.assign_class || '')}" onclick="openAssignPicker(this)">${it.assign_class ? '调整班级' : '调剂班级'}</button>` : ''}
                    <button class="btn-action ops-full" onclick="clearVolunteers(${it.id},this)">清空志愿</button>""",
    'A9 手机端调剂入口',
)

# A10 进入页面时自愈：整批都无录取结果就自动补录一次
a = sub(
    a,
    """    renderStats();
    renderTable();""",
    """    renderStats();
    maybeAutoAssign(items);
    renderTable();""",
    'A10 自动补录入口',
)

# A5 工具栏新增「一键按志愿录取」
a = sub(
    a,
    """                    <button type="button" class="btn-batch" id="btn-batch">批量通过当前待审核</button>""",
    """                    <button type="button" class="btn-batch" id="btn-batch">批量通过当前待审核</button>
                    <button type="button" class="btn-batch" id="btn-auto-assign" onclick="autoAssignAll(this)">一键按志愿录取</button>""",
    'A5 工具栏按钮',
)

# A6 列宽：给「录取班级」留出调剂控件的位置
a = sub(
    a,
    """                        <col style="width:15%"><col style="width:16%"><col style="width:10%"><col style="width:4.5%">
                        <col style="width:12%"><col style="width:6%"><col style="width:6%"><col style="width:8.5%">
                        <col style="width:8%"><col style="width:14%">""",
    """                        <col style="width:14%"><col style="width:12%"><col style="width:9%"><col style="width:4.5%">
                        <col style="width:11%"><col style="width:5.5%"><col style="width:5.5%"><col style="width:14%">
                        <col style="width:7.5%"><col style="width:17%">""",
    'A6 列宽',
)

# A7 样式：单元格与弹层
a = sub(
    a,
    """    .mini-select { max-width: 7.2rem; padding: 0.3rem 0.4rem; font-size: 0.8rem; border: 1px solid #cbd5e1; border-radius: 0.35rem; background: #fff; color: #334155; }""",
    """    .mini-select { max-width: 7.2rem; padding: 0.3rem 0.4rem; font-size: 0.8rem; border: 1px solid #cbd5e1; border-radius: 0.35rem; background: #fff; color: #334155; }
    .assign-cell { min-width: 6.6rem; }
    .assign-quick { display: flex; flex-wrap: wrap; gap: 0.24rem; align-items: center; margin-top: 0.34rem; }
    .assign-quick .btn-action { padding: 0.26rem 0.52rem; font-size: 0.76rem; }
    .assign-hint { display: block; margin-top: 0.18rem; font-size: 0.72rem; color: #94a3b8; }
    .assign-modal { position: fixed; inset: 0; z-index: 900; background: rgba(15,23,42,0.45); display: flex; align-items: center; justify-content: center; padding: 1rem; }
    .assign-modal[hidden] { display: none; }
    .assign-dialog { width: 100%; max-width: 22rem; background: #fff; border-radius: 0.8rem; border-top: 4px solid #94070A; box-shadow: 0 18px 42px rgba(15,23,42,0.28); padding: 1.1rem 1rem 1rem; }
    .assign-dialog h3 { margin: 0 0 0.3rem; font-size: 1.02rem; color: #1e293b; }
    .assign-modal-sub { margin: 0 0 0.8rem; font-size: 0.8rem; color: #64748b; }
    .assign-dialog select { width: 100%; max-width: none; padding: 0.55rem 0.6rem; font-size: 0.92rem; border: 1px solid #cbd5e1; border-radius: 0.45rem; background: #fff; color: #1e293b; }
    .assign-modal-ops { display: flex; gap: 0.5rem; margin-top: 0.9rem; }
    .assign-modal-ops .btn-action { flex: 1; text-align: center; padding: 0.5rem 0; font-size: 0.86rem; }
    /* 手机端：录取班级列会被首列吸附遮挡，调剂入口改放到右侧“操作”列，保证一眼可见可点 */
    .signup-table .ops .ops-mobile { display: none; }
    @media (max-width: 640px) {
        .signup-table .ops { grid-template-columns: 1fr; }
        .signup-table .ops .ops-mobile { display: block; grid-column: 1 / -1; }
        .assign-quick { margin-top: 0.26rem; }
        .assign-cell { min-width: 0; }
    }""",
    'A7 样式',
)

# A8 弹层 DOM
a = sub(
    a,
    """</body>""",
    """<div class="assign-modal" id="assign-modal" hidden>
    <div class="assign-dialog">
        <h3 id="assign-modal-title">调剂录取班级</h3>
        <p class="assign-modal-sub" id="assign-modal-sub"></p>
        <select id="assign-modal-select"></select>
        <div class="assign-modal-ops">
            <button type="button" class="btn-action" onclick="hideAssignPicker()">取消</button>
            <button type="button" class="btn-action btn-approve" id="assign-modal-ok">确定调剂</button>
        </div>
    </div>
</div>
</body>""",
    'A8 弹层 DOM',
)

write(ADMIN, a)
print('[OK] 补丁已应用')
