// ============ 官网共享脚本（内容系统与校友中心） ============
(function () {
  const API_BASE_URL = (window.HAILIN_CONFIG && window.HAILIN_CONFIG.API_BASE_URL) || 'http://localhost:3000';
  const tokenKey = 'xh_alumni_token';
  const userKey = 'xh_alumni_user';
  // 微信等内置浏览器可能禁用 localStorage，这里做内存兜底，避免登录流程中断
  let memoryStore = {};
  function safeStorageGet(key) { try { return localStorage.getItem(key); } catch (_) { return memoryStore[key] === undefined ? null : memoryStore[key]; } }
  function safeStorageSet(key, value) { try { localStorage.setItem(key, value); } catch (_) { memoryStore[key] = value; } }
  function safeStorageRemove(key) { try { localStorage.removeItem(key); } catch (_) { delete memoryStore[key]; } }

  const store = {
    getToken: () => safeStorageGet(tokenKey) || '',
    setToken: (token) => safeStorageSet(tokenKey, token),
    clearAuth: () => { safeStorageRemove(tokenKey); safeStorageRemove(userKey); },
    getUser: () => { try { return JSON.parse(safeStorageGet(userKey) || '{}'); } catch { return {}; } },
    setUser: (user) => safeStorageSet(userKey, JSON.stringify(user || {}))
  };

  async function api(path, options = {}) {
    const headers = Object.assign({ 'Content-Type': 'application/json' }, options.headers || {});
    const token = store.getToken();
    if (token) headers.Authorization = `Bearer ${token}`;
    const isRead = !options.method || options.method === 'GET';
    const maxTries = options.retries || (isRead ? 3 : 1);
    let lastErr = null;
    for (let attempt = 0; attempt < maxTries; attempt++) {
      try {
        let response;
        const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
        const timer = controller ? setTimeout(() => controller.abort(), 25000) : null;
        try {
          response = await fetch(`${API_BASE_URL}${path}`, Object.assign({}, options, { headers }, controller ? { signal: controller.signal } : {}));
        } finally {
          if (timer) clearTimeout(timer);
        }
        const data = await response.json().catch(() => ({}));
        if (!response.ok || data.ok === false) {
          const err = new Error(data.message || '请求失败，请稍后重试');
          err.status = response.status;
          throw err;
        }
        return data;
      } catch (e) {
        lastErr = e;
        if (attempt < maxTries - 1) await new Promise((r) => setTimeout(r, 1200));
      }
    }
    if (lastErr && lastErr.name === 'AbortError') {
      throw new Error('请求超时：网络较慢或服务暂不可用，请稍后重试');
    }
    throw lastErr || new Error('网络异常：服务可能正在启动，请稍后刷新重试');
  }

  function assetUrl(path) {
    if (!path) return '';
    return /^https?:/i.test(path) ? path : `${API_BASE_URL}${path}`;
  }

  // 把管理员在富文本里填写的相对图片/链接地址（如 /api/uploads/xxx）转换为完整地址
  function absolutizeHtml(html) {
    return String(html || '').replace(/(\bsrc|\bposter|\bhref)=(["'])(\/[^"']*)\2/g, (match, attr, quote, url) => `${attr}=${quote}${assetUrl(url)}${quote}`);
  }

  function formatDate(value, withTime = false) {
    if (!value) return '';
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return String(value);
    const pad = (n) => String(n).padStart(2, '0');
    const base = `${date.getFullYear()}.${pad(date.getMonth() + 1)}.${pad(date.getDate())}`;
    return withTime ? `${base} ${pad(date.getHours())}:${pad(date.getMinutes())}` : base;
  }

  function escapeHtml(value = '') {
    return String(value ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function toast(message, type = 'success') {
    let el = document.querySelector('.toast');
    if (!el) {
      el = document.createElement('div');
      el.className = 'toast';
      document.body.appendChild(el);
    }
    el.textContent = message;
    el.className = `toast show ${type}`;
    clearTimeout(el._timer);
    el._timer = setTimeout(() => el.classList.remove('show'), 3400);
  }

  // 移动端导航
  const toggle = document.querySelector('.menu-toggle');
  const nav = document.querySelector('#primary-nav');
  if (toggle && nav) {
    toggle.addEventListener('click', () => {
      const open = nav.classList.toggle('is-open');
      toggle.setAttribute('aria-expanded', String(open));
    });
    nav.addEventListener('click', (event) => {
      if (event.target.matches('a')) {
        nav.classList.remove('is-open');
        toggle.setAttribute('aria-expanded', 'false');
      }
    });
  }

  // 毛玻璃导航：滚动后加深背景（清华式）
  const siteHeader = document.querySelector('.site-header');
  if (siteHeader) {
    const onScroll = () => siteHeader.classList.toggle('is-scrolled', window.scrollY > 40);
    onScroll();
    window.addEventListener('scroll', onScroll, { passive: true });
  }

  // 滚动进入视口淡入动画（15px 上移 / 400ms；清华式克制动效）
  const revealObserver = 'IntersectionObserver' in window
    ? new IntersectionObserver((entries) => {
        entries.forEach((entry) => {
          if (entry.isIntersecting) {
            entry.target.classList.add('in-view');
            revealObserver.unobserve(entry.target);
          }
        });
      }, { threshold: 0.12 })
    : null;
  document.querySelectorAll('.reveal').forEach((el) => {
    if (revealObserver) revealObserver.observe(el);
    else el.classList.add('in-view');
  });

  // 顶栏快捷链接：公网只展示公开入口，内网展示登录状态与校友中心入口
  const IS_INTERNAL = /\/internal\//.test(location.pathname);
  function renderAccountLink() {
    const holder = document.querySelector('[data-account]');
    if (!holder) return;
    if (!IS_INTERNAL) {
      holder.innerHTML = '<a href="news.html">新闻中心</a><a href="events.html">活动报名</a><a href="companies.html">校友企业</a><a href="contact.html">联系我们</a>';
      return;
    }
    const user = store.getUser();
    if (user && user.name) {
      holder.innerHTML = `<span class="account-name">${escapeHtml(user.name)}</span><a href="account.html">个人中心</a><a href="#" data-logout>退出</a>`;
      const logout = holder.querySelector('[data-logout]');
      if (logout) logout.addEventListener('click', (event) => {
        event.preventDefault();
        store.clearAuth();
        location.reload();
      });
    } else {
      holder.innerHTML = '<a href="account.html">校友登录/注册</a><a href="../directory.html">校友名录</a><a href="admin/">管理员入口</a>';
    }
  }
  renderAccountLink();

  // content system: admin edits show up on the public site after refresh
  function detectSiteSlug() {
    const name = (location.pathname.split('/').pop() || 'index.html').toLowerCase();
    const map = {
      '': 'home', 'index.html': 'home',
      'about.html': 'about', 'news.html': 'news', 'news-detail.html': 'news-detail',
      'events.html': 'events', 'event-detail.html': 'events',
      'directory.html': 'directory', 'account.html': 'account',
      'forum.html': 'forum', 'post-detail.html': 'forum',
      'jobs.html': 'jobs', 'job-detail.html': 'jobs',
      'companies.html': 'companies', 'company-detail.html': 'companies',
      'map.html': 'map', 'messages.html': 'messages', 'contact.html': 'contact',
      'checkin.html': 'checkin'
    };
    return map[name] || null;
  }

  async function loadSiteContent() {
    const slug = detectSiteSlug();
    if (!slug) return;
    try {
      const data = await api(`/api/site/${slug}`);
      const page = data.page || {};
      // 页面标题/描述以站方定稿为准；后端历史数据里的旧称不再覆盖标签名
      const FIXED_META = {
        news: { title: '新海高人新闻网', description: '海林市高级中学校友（新海高人）新闻网，发布校友会新闻、返校活动与母校资讯。' }
      };
      const fixed = FIXED_META[slug] || null;
      const pageTitle = fixed ? fixed.title : page.title;
      const pageDesc = fixed ? fixed.description : page.description;
      if (pageTitle) document.title = pageTitle;
      if (pageDesc) {
        const meta = document.querySelector('meta[name="description"]');
        if (meta) meta.setAttribute('content', pageDesc);
      }
      (data.sections || []).forEach((section) => {
        let content = section.content;
        if (typeof content === 'string') {
          try { content = JSON.parse(content); } catch (_) { /* keep raw */ }
        }
        const nodes = document.querySelectorAll(`[data-section="${section.section_key}"]`);
        nodes.forEach((node) => {
          if (content && typeof content === 'object') {
            if (node.dataset.field) {
              const value = content[node.dataset.field];
              if (value !== undefined && value !== null && value !== '') node.innerHTML = String(value);
            } else if (typeof content.html === 'string') {
              if (content.html) node.innerHTML = absolutizeHtml(content.html);
            } else {
              Object.keys(content).forEach((key) => {
                const child = node.querySelector(`[data-field="${key}"]`);
                const value = content[key];
                if (child && value !== undefined && value !== null && value !== '') child.innerHTML = String(value);
              });
            }
          } else if (typeof content === 'string' && content) {
            node.innerHTML = absolutizeHtml(content);
          }
        });
      });
      const heroSec = (data.sections || []).find((s) => s.section_key === 'home_hero');
      if (heroSec) {
        let hc = heroSec.content;
        if (typeof hc === 'string') { try { hc = JSON.parse(hc); } catch (_) { hc = {}; } }
        // 管理员上传了横幅图就直接整幅显示，不再叠加默认背景或渐变遮罩
        if (hc && hc.image) {
          const media = document.getElementById('heroMedia');
          if (media) media.style.backgroundImage = `url('${assetUrl(hc.image)}')`;
        }
      }
    } catch (error) {
      // keep static content if the API is unavailable
      console.warn('[site] content load skipped:', error.message);
    }
  }
  loadSiteContent();

  // 网站页脚：品牌名/邮箱/地址以页面静态 HTML 为权威（站方定稿设计，见底部页脚-优化版）
  // 后端 footer_info 不再覆盖页脚文本，避免刷新后出现与定稿不一致的旧/新内容漂移；
  // 如需恢复后台可编辑页脚，取消下方 set() 调用即可。
  async function loadFooter() {
    try {
      const data = await api('/api/site/sections?page=footer');
      const sec = (data.sections || []).find((s) => s.section_key === 'footer_info');
      if (!sec) return;
      let c = sec.content;
      if (typeof c === 'string') { try { c = JSON.parse(c); } catch (_) { c = {}; } }
      if (!c || typeof c !== 'object') return;
      const footer = document.querySelector('footer.site-footer');
      if (!footer) return;
      const set = (sel, val) => {
        if (val === undefined || val === null || val === '') return;
        const el = footer.querySelector(sel);
        if (el) el.innerHTML = String(val);
      };
      // 静态 HTML 为权威内容：以下三个字段保持页面定稿，不被后端覆盖
      // set('.footer-logo-text .zh', c.name);
      // set('.contact-row:first-child .contact-item:first-child a.value', c.email);
      // set('.contact-row:nth-of-type(2) .contact-item .value', c.address);
    } catch (error) { /* 保留静态页脚 */ }
  }
  loadFooter();

  // 访问人数：后端实时统计（会话去重计一次；定时刷新保持数字实时）
  async function refreshSitePv() {
    const el = document.getElementById('site-pv-count');
    if (!el) return;
    try {
      let counted = false;
      try { counted = sessionStorage.getItem('xh_site_visited') === '1'; } catch (_) { counted = false; }
      let pv = null;
      if (!counted) {
        const r = await api('/api/stats/visit', { method: 'POST' });
        if (r && typeof r.pv === 'number') pv = r.pv;
        try { sessionStorage.setItem('xh_site_visited', '1'); } catch (_) {}
      }
      if (pv === null) {
        const g = await api('/api/stats/pv');
        if (g && typeof g.pv === 'number') pv = g.pv;
      }
      if (pv !== null) el.textContent = Number(pv).toLocaleString('zh-CN');
    } catch (error) {
      if (el.textContent === '加载中...') el.textContent = '—';
      console.warn('[site] pv refresh skipped:', error.message);
    }
  }
  refreshSitePv();

  // 首页动态内容：新闻与活动从接口加载，点击可进入详情页
  // 仅在首页执行，其他页面不再无谓请求
  async function loadHomeDynamic() {
    const onHome = (location.pathname === '/' || /(^|\/)index\.html$/.test(location.pathname));
    if (!onHome) return;
    try {
      const newsData = await api('/api/news?page=1&pageSize=3');
      const newsItems = newsData.items || [];
      if (newsItems.length) {
        const list = document.getElementById('homeNewsList');
        if (list) {
          list.innerHTML = newsItems.map((item) =>
            `<a href="news-detail.html?slug=${encodeURIComponent(item.slug)}"><time>${formatDate(item.published_at)}</time><span>${escapeHtml(item.title)}</span></a>`
          ).join('');
        }
        const feature = document.getElementById('homeNewsFeature');
        if (feature) {
          const first = newsItems[0];
          const cover = first.cover_url ? ` style="background-image:linear-gradient(135deg, rgba(166,27,41,.12), rgba(196,30,58,.12)), url('${assetUrl(first.cover_url)}')"` : '';
          feature.innerHTML = `<div class="feature-img"${cover}></div><div class="feature-body"><time>${formatDate(first.published_at)}</time><h3><a href="news-detail.html?slug=${encodeURIComponent(first.slug)}">${escapeHtml(first.title)}</a></h3><p>${escapeHtml(first.summary || '')}</p></div>`;
        }
      }
    } catch (error) { /* 接口不可用时保留静态内容 */ }

    try {
      const eventsData = await api('/api/events?page=1&pageSize=4');
      const eventItems = eventsData.items || [];
      const box = document.getElementById('homeEvents');
      if (box && eventItems.length) {
        const tags = ['宣讲', '读书', '展览', '体育', '联谊', '公益'];
        box.innerHTML = eventItems.map((item, i) => {
          const d = new Date(item.start_time);
          const month = String(d.getMonth() + 1).padStart(2, '0');
          const day = String(d.getDate()).padStart(2, '0');
          const tag = tags[i % tags.length];
          const cover = item.cover_url
            ? `linear-gradient(135deg, rgba(166,27,41,.3), rgba(196,30,58,.18)), url('${assetUrl(item.cover_url)}')`
            : `linear-gradient(135deg, rgba(166,27,41,.82), rgba(196,30,58,.5)), radial-gradient(circle at ${28 + (i % 3) * 26}% ${38 + (i % 2) * 30}%, rgba(201,169,97,.32), transparent 42%)`;
          return `<a class="campus-card" href="event-detail.html?id=${encodeURIComponent(item.id)}"><div class="campus-cover" style="background:${cover};background-size:cover;background-position:center;"><span class="campus-tag">${tag}</span></div><div class="campus-body"><h3>${escapeHtml(item.title)}</h3><p>${escapeHtml(item.summary || '')}</p><div class="campus-meta"><span>${month}月${day}日</span><span class="campus-link">报名 →</span></div></div></a>`;
        }).join('');
      }
    } catch (error) { /* 接口不可用时保留静态内容 */ }
  }
  loadHomeDynamic();

  // 实时同步：后台修改内容后，前台页面自动定时刷新；切回标签页时立即刷新
  // 1) 间隔从 60s 放宽到 120s，减少后台轮询流量
  // 2) 静态页（about/contact/map/checkin 等）不再参与全量刷新
  const dynamicPages = new Set(['home', 'news', 'events', 'forum', 'jobs', 'companies', 'news-detail', 'event-detail', 'post-detail', 'job-detail', 'company-detail']);
  async function syncLive() {
    if (document.visibilityState === 'hidden') return;
    const slug = detectSiteSlug();
    const onlyFooter = !dynamicPages.has(slug);
    const tasks = [loadSiteContent(), loadFooter(), refreshSitePv()];
    if (!onlyFooter) tasks.push(loadHomeDynamic());
    await Promise.allSettled(tasks);
    document.dispatchEvent(new CustomEvent('xh:live-refresh'));
  }
  window.setInterval(() => { syncLive().catch(() => {}); }, 120000);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') syncLive().catch(() => {});
  });

  // 返回顶部：统一平滑滚动到页面顶部，保证所有页面可用
  document.querySelectorAll('a[href="#top"]').forEach((link) => {
    link.addEventListener('click', (event) => {
      event.preventDefault();
      window.scrollTo({ top: 0, behavior: 'smooth' });
      if (window.history && history.replaceState) history.replaceState(null, '', location.pathname + location.search);
    });
  });

  // 校友联络下拉面板：点击展开/收起，点击外部关闭，四标签切换内容
  const alumniBtn = document.getElementById('alumniContactBtn');
  const alumniPanel = document.getElementById('alumniPanel');
  if (alumniBtn && alumniPanel) {
    let isPanelOpen = false;
    const tabs = Array.prototype.slice.call(document.querySelectorAll('.tab-btn'));
    const panes = Array.prototype.slice.call(document.querySelectorAll('.tab-pane'));
    tabs.forEach((tab) => {
      tab.addEventListener('click', () => {
        tabs.forEach((t) => t.classList.remove('active'));
        tab.classList.add('active');
        panes.forEach((p) => p.classList.remove('active'));
        const target = document.getElementById(tab.getAttribute('data-target'));
        if (target) target.classList.add('active');
      });
    });
    alumniBtn.addEventListener('click', (e) => {
      e.preventDefault();
      isPanelOpen = !isPanelOpen;
      if (isPanelOpen) alumniPanel.classList.add('active');
      else alumniPanel.classList.remove('active');
    });
    document.addEventListener('click', (e) => {
      if (!alumniPanel.contains(e.target) && !alumniBtn.contains(e.target)) {
        alumniPanel.classList.remove('active');
        isPanelOpen = false;
      }
    });
  }

  window.XH = { API_BASE_URL, api, assetUrl, formatDate, escapeHtml, toast, store };
})();
