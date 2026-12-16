// 前端接口配置
// 1. 本地测试后端： http://localhost:3000
// 2. 后端上线后：把下面改成你的后端服务地址，例如 https://api.example.com
window.HAILIN_CONFIG = {
  API_BASE_URL: "https://hailin-alumni-api.onrender.com"
};

/* ===== 2027 年校友返校报名系统 · 首页入口（仅首页注入，其他页面不受影响） ===== */
(function () {
  function inject() {
    var path = location.pathname.replace(/\/index\.html$/, '/');
    if (!/^\/(web\/)?$/.test(path)) return;
    var stale = document.querySelector('.hero-return-entry');
    if (stale && stale.parentNode) stale.parentNode.removeChild(stale);
    if (document.getElementById('return-entry-link')) return;

    var menu = document.querySelector('.main-menu');
    if (menu) {
      var a = document.createElement('a');
      a.id = 'return-entry-link';
      a.href = 'return/login.html';
      a.textContent = '2027返校报名';
      a.style.color = '#ffe9a8';
      menu.insertBefore(a, menu.querySelector('a'));
    }
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', inject);
  else inject();
})();

/* 新闻网 / 新闻详情页渲染修正（封面直显、保持设计稿骨架、正文不重复放封面） */
(function () {
  var p = location.pathname;
  if (!/news(-detail)?\.html$/.test(p)) return;
  var s = document.createElement('script');
  s.src = 'assets/news-fix.js?v=20261216b';
  document.head.appendChild(s);
})();
