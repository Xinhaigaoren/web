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
    if (document.getElementById('return-entry-link')) return;

    var st = document.createElement('style');
    st.textContent = [
      '.hero-return-entry{position:absolute;left:5rem;bottom:8.5rem;z-index:6}',
      '.hero-return-entry a{display:inline-block;background:#94070A;color:#fff;text-decoration:none;padding:1.1rem 2.2rem;border-radius:.5rem;font-size:1.05rem;font-weight:bold;letter-spacing:.05rem;box-shadow:0 .4rem 1.2rem rgba(0,0,0,.35);transition:transform .25s,background .25s;font-family:"Microsoft YaHei","微软雅黑",sans-serif}',
      '.hero-return-entry a:hover{background:#b30d11;transform:translateY(-.15rem)}',
      '@media(max-width:768px){.hero-return-entry{left:2rem;bottom:9.5rem}.hero-return-entry a{padding:.8rem 1.2rem;font-size:.9rem}}'
    ].join('');
    document.head.appendChild(st);

    var menu = document.querySelector('.main-menu');
    if (menu) {
      var a = document.createElement('a');
      a.id = 'return-entry-link';
      a.href = 'return/login.html';
      a.textContent = '2027返校报名';
      a.style.color = '#ffe9a8';
      menu.insertBefore(a, menu.querySelector('a'));
    }

    var hero = document.querySelector('.hero-slider');
    if (hero) {
      var box = document.createElement('div');
      box.className = 'hero-return-entry';
      box.innerHTML = '<a href="return/login.html">2027年情系海高校友返校报名系统 · 立即填报</a>';
      var dots = hero.querySelector('.slider-indicators');
      hero.insertBefore(box, dots);
    }
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', inject);
  else inject();
})();
