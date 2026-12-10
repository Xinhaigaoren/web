import sys

p = 'index.html'
s = open(p, encoding='utf-8').read()
MARK = '<!-- 2027 返校报名入口 -->'
if MARK in s:
    print('homepage already patched')
    sys.exit(0)

anchor = '<a href="news.html">新海高人新闻网</a>'
assert s.count(anchor) == 1, 'nav anchor'
s = s.replace(anchor, MARK + '\n                    <a href="return/login.html" style="color:#ffe9a8;">2027返校报名</a>\n                    ' + anchor, 1)

hero = '    <!-- 右下角 6 个圆点（对应 6 张图） -->'
assert s.count(hero) == 1, 'hero anchor'
cta = '''    <!-- 2027 返校报名入口 -->
    <div class="hero-return-entry">
      <a href="return/login.html">2027年情系海高校友返校报名系统 · 立即填报</a>
    </div>

'''
s = s.replace(hero, cta + hero, 1)

css_anchor = '</style>'
assert s.count(css_anchor) == 1, 'style anchor'
css = '''
/* ===== 2027 返校报名入口按钮 ===== */
.hero-return-entry { position: absolute; left: 5rem; bottom: 8.5rem; z-index: 6; }
.hero-return-entry a {
    display: inline-block; background: #94070A; color: #fff; text-decoration: none;
    padding: 1.1rem 2.2rem; border-radius: 0.5rem; font-size: 1.05rem; font-weight: bold;
    letter-spacing: 0.05rem; box-shadow: 0 0.4rem 1.2rem rgba(0,0,0,0.35);
    transition: transform 0.25s, background 0.25s;
    font-family: "Microsoft YaHei", "微软雅黑", sans-serif;
}
.hero-return-entry a:hover { background: #b30d11; transform: translateY(-0.15rem); }
@media (max-width: 768px) {
    .hero-return-entry { left: 2rem; bottom: 9.5rem; }
    .hero-return-entry a { padding: 0.8rem 1.2rem; font-size: 0.9rem; }
}
'''
s = s.replace(css_anchor, css + css_anchor, 1)
open(p, 'w', encoding='utf-8').write(s)
print('homepage patched ok')
