/* 新闻网前台渲染修正
   1) 封面图直接显示，不做虚化/压暗
   2) 版面严格保持设计稿骨架：右侧 5 条、专题 4 卡、栏目/看板占位都保留，不因数据少而收起
   3) 新闻详情页正文不再重复放封面图
   —— 该脚本只在 news.html / news-detail.html 生效，由 config.js 按需加载 */
(function () {
  var p = location.pathname;
  var isNews = /news\.html$/.test(p);
  var isDetail = /news-detail\.html$/.test(p);
  if (!isNews && !isDetail) return;

  var style = document.createElement('style');
  style.textContent = [
    '.hero-pic{filter:none!important;transform:none!important;}',
    '.hero-grid.single{grid-template-columns:2.15fr 1fr!important;}',
    '.hero-grid.single .hero-right{display:flex!important;}',
    '.topics-grid{grid-template-columns:repeat(4,1fr)!important;}',
    '.topics-section.section-hidden{display:block!important;}',
    '.section-arrows{display:flex!important;}',
    '.article-cover{display:none!important;}'
  ].join('');
  (document.head || document.documentElement).appendChild(style);

  function keep() {
    document.querySelectorAll('.hero-side-item').forEach(function (el) { el.style.display = ''; });
    var hg = document.querySelector('.hero-grid');
    if (hg) hg.classList.remove('single');
    var g = document.querySelector('.topics-grid');
    if (g) g.className = 'topics-grid';
    var ts = document.querySelector('.topics-section');
    if (ts) ts.classList.remove('section-hidden');
    document.querySelectorAll('.topic-card').forEach(function (c) { c.style.display = ''; });
    var arrows = document.querySelector('.section-arrows');
    if (arrows && !arrows.style.display) arrows.style.display = '';
  }

  function run() {
    if (!isNews) return;
    keep();
    setTimeout(keep, 400);
    setTimeout(keep, 1200);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', run);
  else run();
  window.addEventListener('load', run);
})();
