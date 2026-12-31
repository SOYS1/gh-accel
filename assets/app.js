'use strict';

/* 镜像列表：第一个是本项目自带的代理（_worker.js），其余是公共镜像。
 * noScheme: true 表示该节点要求目标 URL 不带 https:// 前缀。
 * clone: false 表示该节点偏文件下载加速，不推荐用于 git clone。
 */
const MIRRORS = [
  { name: '我的节点',      prefix: location.origin + '/p/',         own: true,  noScheme: false, clone: true },
  { name: 'gh-proxy.org',  prefix: 'https://gh-proxy.org/',         own: false, noScheme: false, clone: true },
  { name: 'gh-proxy.com',  prefix: 'https://gh-proxy.com/',         own: false, noScheme: false, clone: true },
  { name: 'gitproxy.dev',  prefix: 'https://api.gitproxy.dev/',     own: false, noScheme: true,  clone: true },
  { name: 'everyhub',      prefix: 'https://git.everyhub.top/',     own: false, noScheme: false, clone: false },
  { name: 'axisnow',       prefix: 'https://axisnow.gh-proxy.org/', own: false, noScheme: false, clone: true },
  { name: 'ghproxy.net',   prefix: 'https://ghproxy.net/',          own: false, noScheme: false, clone: true },
  { name: 'akams.cn',      prefix: 'https://github.akams.cn/',      own: false, noScheme: false, clone: true },
  { name: 'homeboyc.cn',   prefix: 'https://ghproxy.homeboyc.cn/',  own: false, noScheme: false, clone: false },
];

/* 允许加速的 GitHub 域名 */
const GH_HOSTS = new Set([
  'github.com',
  'raw.githubusercontent.com',
  'gist.github.com',
  'gist.githubusercontent.com',
  'codeload.github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
  'media.githubusercontent.com',
]);

const STORE_KEY = 'gh-accel:mirror';
const QUOTA_TOKEN_KEY = 'gh-accel:quota-token';
const $ = (id) => document.getElementById(id);
const el = {
  url: $('url'),
  paste: $('pasteBtn'),
  clear: $('clearBtn'),
  typeBadge: $('typeBadge'),
  hint: $('hint'),
  mirrors: $('mirrors'),
  test: $('testBtn'),
  shallowWrap: $('shallowWrap'),
  shallow: $('shallow'),
  result: $('result'),
  open: $('openBtn'),
  copy: $('copyBtn'),
  toast: $('toast'),
  quotaScope: $('quotaScope'),
  quotaReset: $('quotaReset'),
  quotaRefresh: $('quotaRefresh'),
  quotaBarWrap: $('quotaBarWrap'),
  quotaProgress: $('quotaProgress'),
  quotaFill: $('quotaFill'),
  quotaUsed: $('quotaUsed'),
  quotaRemaining: $('quotaRemaining'),
  quotaNote: $('quotaNote'),
};

function readStore(key) {
  try { return localStorage.getItem(key); } catch { return null; }
}

function writeStore(key, value) {
  try { localStorage.setItem(key, value); } catch { /* 隐私模式忽略 */ }
}

function getMirror(prefix) {
  return MIRRORS.find((m) => m.prefix === prefix) || MIRRORS[0];
}

const savedMirror = readStore(STORE_KEY);
const state = {
  mirror: MIRRORS.some((m) => m.prefix === savedMirror) ? savedMirror : MIRRORS[0].prefix,
  mode: 'url',
  shallow: false,
  autoSwitchedForRepo: false,
};

/* ---------- 链接解析与类型识别 ---------- */

// 去掉已有的镜像前缀，避免二次拼接
function stripMirror(raw) {
  for (const m of MIRRORS) {
    if (raw.startsWith(m.prefix)) return raw.slice(m.prefix.length);
  }
  return raw;
}

// 依据节点规则拼接加速 URL
function buildAccel(mirrorObj, targetUrl) {
  const normalized = mirrorObj.noScheme ? targetUrl.replace(/^https?:\/\//i, '') : targetUrl;
  return mirrorObj.prefix + normalized;
}

// 返回 { ok, url, host, path, error }
function parseGitHubUrl(input) {
  let raw = stripMirror(input.trim());
  if (!raw) return { ok: false };
  raw = raw.replace(/^git@github\.com:/i, 'https://github.com/');
  if (!/^https?:\/\//i.test(raw)) raw = 'https://' + raw;

  let u;
  try { u = new URL(raw); } catch { return { ok: false, error: '链接格式不对' }; }

  const host = u.hostname.toLowerCase().replace(/^www\./, '');
  if (!GH_HOSTS.has(host)) return { ok: false, error: '只支持 GitHub 相关域名' };

  u.protocol = 'https:';
  u.port = '';
  u.username = '';
  u.password = '';
  u.hostname = host;
  return { ok: true, url: u.toString(), host, path: u.pathname };
}

function isRepoRoot(parsed) {
  return parsed.host === 'github.com' && /^\/[^/]+\/[^/]+\/?$/.test(parsed.path.replace(/\.git$/, ''));
}

function detectType(parsed) {
  const { host, path } = parsed;
  if (host === 'raw.githubusercontent.com' || /^\/[^/]+\/[^/]+\/(blob|raw)\//.test(path)) return 'Raw 文件';
  if (host === 'gist.github.com' || host === 'gist.githubusercontent.com') return 'Gist';
  if (host === 'media.githubusercontent.com') return 'Git LFS';
  if (host === 'release-assets.githubusercontent.com' || host === 'objects.githubusercontent.com' || /^\/[^/]+\/[^/]+\/releases\/download\//.test(path)) return 'Release';
  if (host === 'codeload.github.com' || /^\/[^/]+\/[^/]+\/archive\//.test(path)) return '源码包';
  if (isRepoRoot(parsed)) return '仓库主页';
  return '下载链接';
}

function fileName(parsed) {
  const last = parsed.path.split('/').filter(Boolean).pop() || 'download';
  try { return decodeURIComponent(last); } catch { return last; }
}

/* ---------- 输出构建 ---------- */

function build() {
  const mirrorObj = getMirror(state.mirror);

  // git config 全局加速命令不依赖输入框
  if (state.mode === 'gitconfig') {
    const targetPrefix = mirrorObj.noScheme ? 'github.com/' : 'https://github.com/';
    const warn = mirrorObj.clone ? '' : '提示：当前节点偏文件下载加速，git clone 建议改选我的节点或 gh-proxy.org。';
    return {
      parsed: { ok: false },
      text: `git config --global url."${mirrorObj.prefix}${targetPrefix}".insteadOf "https://github.com/"`,
      note: warn || '取消全局配置：git config --global --unset url.' + mirrorObj.prefix + targetPrefix + '.insteadOf',
      accel: '',
    };
  }

  const parsed = parseGitHubUrl(el.url.value);
  if (!parsed.ok) return { parsed, text: '' };

  const repoRoot = isRepoRoot(parsed);
  const accel = buildAccel(mirrorObj, parsed.url);

  switch (state.mode) {
    case 'clone': {
      if (!repoRoot) {
        return { parsed, text: '', note: 'git clone 需要仓库主页链接，例如 github.com/用户/仓库', accel: '' };
      }
      const repo = parsed.url.replace(/\/$/, '').replace(/(\.git)?$/, '.git');
      const cloneUrl = buildAccel(mirrorObj, repo);
      const depthFlag = state.shallow ? '--depth=1 ' : '';
      const cloneWarn = mirrorObj.clone ? '' : '当前节点偏下载加速，若 clone 失败请切换我的节点或 gh-proxy.org。';
      return { parsed, text: `git clone ${depthFlag}${cloneUrl}`, note: cloneWarn, accel: '' };
    }
    case 'curl': {
      if (repoRoot) return { parsed, text: '', note: '仓库主页请改用 git clone 或源码包下载链接', accel: '' };
      return { parsed, text: `curl -fSL -o "${fileName(parsed)}" "${accel}"`, accel };
    }
    case 'wget': {
      if (repoRoot) return { parsed, text: '', note: '仓库主页请改用 git clone 或源码包下载链接', accel: '' };
      return { parsed, text: `wget -O "${fileName(parsed)}" "${accel}"`, accel };
    }
    default: {
      if (repoRoot) {
        return {
          parsed,
          text: '',
          note: '仓库主页不支持直链代理（会返回 403），请改用 git clone 或粘贴具体 Release / 源码包链接',
          accel: '',
        };
      }
      return { parsed, text: accel, accel };
    }
  }
}

function setMode(mode) {
  state.mode = mode;
  document.querySelectorAll('.tab').forEach((t) => {
    const active = t.dataset.mode === mode;
    t.classList.toggle('active', active);
    t.setAttribute('aria-selected', String(active));
  });
  el.shallowWrap.hidden = mode !== 'clone';
}

function render() {
  const value = el.url.value.trim();
  const parsed = parseGitHubUrl(value);

  // 输入仓库主页且仍在默认 url 模式时，自动切换到 git clone 方便用户
  if (parsed.ok && isRepoRoot(parsed) && state.mode === 'url' && !state.autoSwitchedForRepo) {
    state.autoSwitchedForRepo = true;
    setMode('clone');
    toast('已识别为仓库主页，切换到 git clone');
  } else if (!value) {
    state.autoSwitchedForRepo = false;
  }

  const { text, note, accel } = build();

  el.clear.hidden = !value;
  el.shallowWrap.hidden = state.mode !== 'clone';

  const bad = state.mode !== 'gitconfig' && value && !parsed.ok;
  el.url.classList.toggle('bad', !!bad);
  el.hint.classList.toggle('bad', !!bad);
  el.hint.textContent = bad ? parsed.error : (note || '');

  if (parsed.ok) {
    el.typeBadge.hidden = false;
    el.typeBadge.textContent = detectType(parsed);
  } else {
    el.typeBadge.hidden = true;
    el.typeBadge.textContent = '';
  }

  el.result.textContent = text || (value ? '—' : '等待输入 GitHub 链接…');
  el.result.classList.toggle('empty', !text);
  el.copy.disabled = !text;
  el.open.disabled = !accel || state.mode === 'clone' || state.mode === 'gitconfig';
}

/* ---------- 镜像选择与测速 ---------- */

function renderMirrors() {
  el.mirrors.innerHTML = '';
  for (const m of MIRRORS) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'mirror';
    b.setAttribute('role', 'radio');
    b.setAttribute('aria-checked', String(m.prefix === state.mirror));
    b.title = m.prefix + (m.clone ? '' : '（偏文件下载）');
    b.dataset.prefix = m.prefix;
    b.innerHTML = `<span class="name"></span><span class="ms"></span>`;
    b.querySelector('.name').textContent = m.name;
    b.addEventListener('click', () => selectMirror(m.prefix));
    el.mirrors.appendChild(b);
  }
}

function selectMirror(prefix) {
  state.mirror = prefix;
  writeStore(STORE_KEY, prefix);
  el.mirrors.querySelectorAll('.mirror').forEach((b) =>
    b.setAttribute('aria-checked', String(b.dataset.prefix === prefix)));
  render();
}

// 自建节点走 /p/health 校验 res.ok；外部公共节点仅测连接耗时作参考
async function ping(mirrorObj, timeout = 5000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeout);
  const t0 = performance.now();
  try {
    if (mirrorObj.own) {
      const res = await fetch(location.origin + '/p/health?_=' + Date.now(), {
        cache: 'no-store',
        signal: ctrl.signal,
      });
      if (!res.ok) return -1;
      return Math.round(performance.now() - t0);
    }
    await fetch(mirrorObj.prefix + '?_=' + Date.now(), {
      mode: 'no-cors',
      cache: 'no-store',
      signal: ctrl.signal,
    });
    return Math.round(performance.now() - t0);
  } catch {
    return -1;
  } finally {
    clearTimeout(timer);
  }
}

async function testAll() {
  el.test.disabled = true;
  el.test.textContent = '测速中…';
  const buttons = [...el.mirrors.querySelectorAll('.mirror')];
  buttons.forEach((b) => {
    b.classList.remove('recommended');
    const s = b.querySelector('.ms');
    s.className = 'ms';
    s.textContent = '…';
  });

  const results = await Promise.all(buttons.map(async (b) => {
    const mirrorObj = getMirror(b.dataset.prefix);
    const ms = await ping(mirrorObj);
    const s = b.querySelector('.ms');
    if (ms < 0) {
      s.textContent = '超时';
      s.classList.add('dead');
    } else {
      s.textContent = ms + 'ms';
      s.classList.add(ms < 600 ? 'fast' : 'slow');
    }
    return { button: b, mirrorObj, ms };
  }));

  const best = results.filter((r) => r.ms >= 0).sort((a, b) => a.ms - b.ms)[0];
  if (best) {
    best.button.classList.add('recommended');
    toast(`延迟参考最快：${best.mirrorObj.name}（${best.ms}ms）`);
  } else {
    toast('全部超时，检查一下网络');
  }

  el.test.disabled = false;
  el.test.textContent = '重新测速';
}

/* ---------- 今日请求额度监控（/p/quota） ---------- */

function formatNumber(n) {
  return Number(n || 0).toLocaleString('zh-CN');
}

function formatResetCountdown(iso) {
  if (!iso) return '北京时间 08:00 重置';
  const diffMs = new Date(iso).getTime() - Date.now();
  if (!Number.isFinite(diffMs) || diffMs <= 0) return '即将重置（08:00）';
  const totalMin = Math.ceil(diffMs / 60000);
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  return h > 0 ? `${h}小时${m}分后重置` : `${m}分钟后重置`;
}

function formatTimeShort(iso) {
  try {
    const d = new Date(iso);
    return d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
  } catch {
    return '';
  }
}

function renderQuotaNote(text, clickable = false) {
  el.quotaNote.textContent = text;
  el.quotaNote.hidden = !text;
  el.quotaNote.classList.toggle('actionable', clickable);
}

async function fetchQuota() {
  if (!el.quotaRefresh) return;
  el.quotaRefresh.disabled = true;
  el.quotaRefresh.textContent = '查询中…';

  const headers = { Accept: 'application/json' };
  const token = readStore(QUOTA_TOKEN_KEY);
  if (token) headers['X-Quota-Token'] = token;

  try {
    const res = await fetch('/p/quota', { headers });
    const data = await res.json().catch(() => null);

    if (res.status === 401 || (data && data.unauthorized)) {
      el.quotaBarWrap.hidden = true;
      el.quotaScope.hidden = true;
      el.quotaReset.textContent = formatResetCountdown(data && data.resetAt);
      renderQuotaNote('额度监控已启用访问令牌保护，点击此处输入令牌', true);
      return;
    }

    if (!data || data.configured === false) {
      el.quotaBarWrap.hidden = true;
      el.quotaScope.hidden = true;
      el.quotaReset.textContent = formatResetCountdown(data && data.resetAt);
      renderQuotaNote('未配置额度监控，查看 README 填入 CF_API_TOKEN 即可启用');
      return;
    }

    if (!res.ok || data.error) {
      el.quotaBarWrap.hidden = true;
      el.quotaScope.hidden = true;
      el.quotaReset.textContent = formatResetCountdown(data && data.resetAt);
      renderQuotaNote(data.error || '暂时无法获取用量，请稍后重试');
      return;
    }

    const percent = Math.max(0, Math.min(100, Number(data.percent) || 0));
    const level = percent >= 90 ? 'danger' : percent >= 70 ? 'warn' : 'ok';

    el.quotaBarWrap.hidden = false;
    el.quotaScope.hidden = false;
    el.quotaScope.textContent = data.scope === 'project' ? '当前项目' : '全账号共享';
    el.quotaReset.textContent = formatResetCountdown(data.resetAt);

    el.quotaProgress.setAttribute('aria-valuenow', String(percent));
    el.quotaFill.style.width = `${percent}%`;
    el.quotaFill.className = `quota-fill ${level}`;
    el.quotaUsed.textContent = `已用 ${formatNumber(data.used)} / ${formatNumber(data.limit)}（${percent}%）`;
    el.quotaRemaining.textContent = `剩余 ${formatNumber(data.remaining)}`;
    el.quotaRemaining.className = `quota-rem ${level}`;

    const updated = formatTimeShort(data.cachedAt);
    renderQuotaNote(updated ? `统计延迟约数分钟 · 更新于 ${updated}（缓存 60s）` : '统计延迟约数分钟（缓存 60s）');
  } catch {
    el.quotaBarWrap.hidden = true;
    el.quotaScope.hidden = true;
    renderQuotaNote('本地预览或网络异常，部署到 Cloudflare Pages 后自动可用');
  } finally {
    el.quotaRefresh.disabled = false;
    el.quotaRefresh.textContent = '刷新';
  }
}

/* ---------- 交互 ---------- */

let toastTimer;
function toast(msg) {
  el.toast.textContent = msg;
  el.toast.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.toast.classList.remove('show'), 2200);
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const ta = Object.assign(document.createElement('textarea'), { value: text });
    ta.style.cssText = 'position:fixed;opacity:0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    if (!ok) throw new Error('copy failed');
  }
}

el.url.addEventListener('input', render);
el.url.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !el.copy.disabled) el.copy.click();
});

el.paste.addEventListener('click', async () => {
  try {
    const txt = await navigator.clipboard.readText();
    if (!txt) { toast('剪贴板为空'); return; }
    el.url.value = txt.trim();
    state.autoSwitchedForRepo = false;
    render();
    toast('已粘贴');
  } catch {
    el.url.focus();
    toast('无法读取剪贴板，请手动粘贴');
  }
});

el.clear.addEventListener('click', () => {
  el.url.value = '';
  state.autoSwitchedForRepo = false;
  el.url.focus();
  render();
});

el.shallow.addEventListener('change', () => {
  state.shallow = el.shallow.checked;
  render();
});

el.test.addEventListener('click', testAll);
el.quotaRefresh.addEventListener('click', fetchQuota);
el.quotaNote.addEventListener('click', () => {
  if (!el.quotaNote.classList.contains('actionable')) return;
  const input = window.prompt('请输入 QUOTA_TOKEN（仅保存在当前浏览器本地）');
  if (input !== null) {
    writeStore(QUOTA_TOKEN_KEY, input.trim());
    fetchQuota();
  }
});

document.querySelectorAll('.tab').forEach((t) => t.addEventListener('click', () => {
  setMode(t.dataset.mode);
  render();
}));

el.copy.addEventListener('click', async () => {
  const { text } = build();
  if (!text) return;
  try { await copyText(text); toast('已复制'); }
  catch { toast('复制失败，请手动选中复制'); }
});

el.open.addEventListener('click', () => {
  const { accel } = build();
  if (accel) window.open(accel, '_blank', 'noopener,noreferrer');
});

// 支持 ?url= 参数直接带入链接
const preset = new URLSearchParams(location.search).get('url');
if (preset) el.url.value = preset;

renderMirrors();
render();
fetchQuota();
