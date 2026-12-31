/**
 * Cloudflare Pages 高级模式入口（_worker.js）
 * - /p/health        → 健康检查，返回 204（供前端测速）
 * - /p/quota         → 今日请求额度查询（Cloudflare GraphQL Analytics API + 60s 边缘缓存）
 * - /p/<GitHub 链接> → 由你自己的账号代理到 GitHub
 * - 其他路径         → 返回静态页面（index.html、assets/）
 *
 * 只代理下载类请求：Release、源码包、raw/blob 文件、Gist、Git LFS、git clone。
 * 不代理 GitHub 网页本身，避免被当成通用代理滥用。
 */

const PREFIX = '/p/';
const HEALTH_PATH = '/p/health';
const QUOTA_PATH = '/p/quota';
const QUOTA_CACHE_SECONDS = 60;
const CF_GRAPHQL_ENDPOINT = 'https://api.cloudflare.com/client/v4/graphql';

// 允许访问的 GitHub 域名（精确匹配）
const ALLOWED_HOSTS = new Set([
  'github.com',
  'raw.githubusercontent.com',
  'gist.github.com',
  'gist.githubusercontent.com',
  'codeload.github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
  'media.githubusercontent.com',
]);

// github.com 下允许的路径
const GITHUB_PATHS = [
  /^\/[^/]+\/[^/]+\/releases\/download\//,       // Release 附件
  /^\/[^/]+\/[^/]+\/archive\//,                  // 源码包
  /^\/[^/]+\/[^/]+\/(blob|raw)\//,               // 单个文件
  /^\/[^/]+\/[^/]+(\.git)?\/info\/refs$/,        // git clone 第一步
  /^\/[^/]+\/[^/]+(\.git)?\/git-upload-pack$/,   // git clone 拉取数据
  /^\/[^/]+\/[^/]+\/releases\/(latest|expanded_assets\/)/,
];

// 仅允许 POST 的 git 智能协议路径
const GIT_UPLOAD_PACK_RE = /^\/[^/]+\/[^/]+(\.git)?\/git-upload-pack$/;
const GIT_INFO_REFS_RE = /^\/[^/]+\/[^/]+(\.git)?\/info\/refs$/;

// 不往上游转发的请求头
const DROP_HEADERS = [
  'host',
  'cookie',
  'origin',
  'referer',
  'cf-connecting-ip',
  'cf-ipcountry',
  'cf-ray',
  'cf-visitor',
  'x-forwarded-for',
  'x-real-ip',
];

// 可能在浏览器内触发脚本执行/钓鱼的 MIME 与扩展名
const DANGEROUS_MIME_RE = /^(text\/html|application\/xhtml\+xml|image\/svg\+xml|text\/xml|application\/xml)\b/i;
const DANGEROUS_EXT_RE = /\.(html?|svg|xhtml|xml)$/i;

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    // 轻量健康检查（避免被 parseTarget 当成非法链接返回 400）
    if (url.pathname === HEALTH_PATH || url.pathname === HEALTH_PATH + '/') {
      if (request.method === 'OPTIONS') {
        return new Response(null, { status: 204, headers: { ...corsHeaders(), ...securityHeaders() } });
      }
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        return text(405, 'Method Not Allowed', { Allow: 'GET, HEAD, OPTIONS' });
      }
      return new Response(null, {
        status: 204,
        headers: {
          ...corsHeaders(),
          ...securityHeaders(),
          'cache-control': 'no-store',
        },
      });
    }

    // 今日请求额度查询（不消耗 KV 写入额度，走 GraphQL Analytics API + 边缘缓存）
    if (url.pathname === QUOTA_PATH || url.pathname === QUOTA_PATH + '/') {
      if (request.method === 'OPTIONS') {
        return new Response(null, {
          status: 204,
          headers: {
            'access-control-allow-origin': '*',
            'access-control-allow-methods': 'GET, HEAD, OPTIONS',
            'access-control-allow-headers': 'Content-Type, Accept, Authorization, X-Quota-Token',
            ...securityHeaders(),
          },
        });
      }
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        return json(405, { configured: false, error: 'Method Not Allowed' }, { Allow: 'GET, HEAD, OPTIONS' });
      }
      return handleQuota(request, url, env, ctx);
    }

    if (url.pathname.startsWith(PREFIX)) {
      if (request.method === 'OPTIONS') {
        return new Response(null, { status: 204, headers: { ...corsHeaders(), ...securityHeaders() } });
      }
      try {
        return await proxy(request, url);
      } catch (err) {
        return text(502, '上游请求失败：' + (err && err.message ? err.message : err));
      }
    }

    // 静态资源回退（Cloudflare Pages Advanced Mode）
    const res = await env.ASSETS.fetch(request);
    const out = new Response(res.body, res);
    out.headers.set('X-Content-Type-Options', 'nosniff');
    out.headers.set('Referrer-Policy', 'strict-origin-when-cross-origin');

    if (res.ok) {
      if (/^\/assets\/bg\./i.test(url.pathname)) {
        out.headers.set('Cache-Control', 'public, max-age=2592000, immutable');
      } else if (/^\/assets\/(app\.js|style\.css)$/i.test(url.pathname)) {
        out.headers.set('Cache-Control', 'public, max-age=3600');
      } else if (url.pathname === '/mirrors.json') {
        out.headers.set('Cache-Control', 'public, max-age=300');
      }
    }
    return out;
  },
};

/* ---------- 今日请求额度查询（/p/quota） ---------- */

async function handleQuota(request, url, env, ctx) {
  const now = new Date();
  const startUtc = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 0, 0, 0));
  const resetUtc = new Date(startUtc.getTime() + 86400 * 1000);
  const resetAt = resetUtc.toISOString();

  const limitRaw = parseInt((env && env.CF_DAILY_LIMIT) || '100000', 10);
  const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? limitRaw : 100000;

  const accountId = env && env.CF_ACCOUNT_ID ? String(env.CF_ACCOUNT_ID).trim() : '';
  const apiToken = env && env.CF_API_TOKEN ? String(env.CF_API_TOKEN).trim() : '';
  const projectName = env && env.CF_PROJECT_NAME ? String(env.CF_PROJECT_NAME).trim() : '';
  const quotaToken = env && env.QUOTA_TOKEN ? String(env.QUOTA_TOKEN).trim() : '';

  const cacheDirective = quotaToken
    ? `private, max-age=${QUOTA_CACHE_SECONDS}`
    : `public, max-age=${QUOTA_CACHE_SECONDS}`;

  // 可选访问保护：仅在设置了 QUOTA_TOKEN 时校验
  if (quotaToken) {
    const authHeader = request.headers.get('authorization') || '';
    const bearer = authHeader.toLowerCase().startsWith('bearer ') ? authHeader.slice(7).trim() : '';
    const provided = (
      request.headers.get('x-quota-token') ||
      bearer ||
      url.searchParams.get('token') ||
      ''
    ).trim();
    if (!provided || !safeEqual(provided, quotaToken)) {
      return json(
        401,
        {
          configured: Boolean(accountId && apiToken),
          unauthorized: true,
          limit,
          resetAt,
          error: '需要有效的访问令牌（QUOTA_TOKEN）',
        },
        { 'cache-control': 'no-store' }
      );
    }
  }

  // 未配置环境变量时优雅降级，不返回 500
  if (!accountId || !apiToken) {
    return json(
      200,
      {
        configured: false,
        limit,
        resetAt,
        cachedAt: now.toISOString(),
        message: '未配置额度监控（请在 Pages 环境变量中添加 CF_ACCOUNT_ID 与 CF_API_TOKEN）',
      },
      { 'cache-control': 'no-store' }
    );
  }

  // 使用 Cloudflare Edge Cache 缓存 60 秒，避免频繁刷新反而消耗 GraphQL/Worker 额度
  const cache = typeof caches !== 'undefined' && caches.default ? caches.default : null;
  const cacheKeyUrl = new URL(url.origin + QUOTA_PATH);
  if (projectName) cacheKeyUrl.searchParams.set('p', projectName);
  cacheKeyUrl.searchParams.set('l', String(limit));
  cacheKeyUrl.searchParams.set('d', startUtc.toISOString().slice(0, 10));
  const cacheKey = new Request(cacheKeyUrl.toString(), { method: 'GET' });

  if (cache) {
    const hit = await cache.match(cacheKey);
    if (hit) {
      const hitRes = new Response(hit.body, hit);
      hitRes.headers.set('cache-control', cacheDirective);
      hitRes.headers.set('x-quota-cache', 'HIT');
      return hitRes;
    }
  }

  const startIso = startUtc.toISOString();
  const endIso = now.toISOString();

  // 免费版 100,000/天是 Workers 与 Pages Functions 共享的全账号额度
  const query = projectName
    ? `query($accountTag: String!, $scriptName: String!, $start: Time!, $end: Time!) {
        viewer {
          accounts(filter: { accountTag: $accountTag }) {
            pagesFunctionsInvocationsAdaptiveGroups(
              limit: 100
              filter: { scriptName: $scriptName, datetime_geq: $start, datetime_leq: $end }
            ) {
              sum { requests }
            }
          }
        }
      }`
    : `query($accountTag: String!, $start: Time!, $end: Time!) {
        viewer {
          accounts(filter: { accountTag: $accountTag }) {
            pagesFunctionsInvocationsAdaptiveGroups(
              limit: 100
              filter: { datetime_geq: $start, datetime_leq: $end }
            ) {
              sum { requests }
            }
            workersInvocationsAdaptive(
              limit: 100
              filter: { datetime_geq: $start, datetime_leq: $end }
            ) {
              sum { requests }
            }
          }
        }
      }`;

  const variables = projectName
    ? { accountTag: accountId, scriptName: projectName, start: startIso, end: endIso }
    : { accountTag: accountId, start: startIso, end: endIso };

  let gqlRes;
  try {
    gqlRes = await fetch(CF_GRAPHQL_ENDPOINT, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${apiToken}`,
      },
      body: JSON.stringify({ query, variables }),
    });
  } catch {
    return json(
      502,
      {
        configured: true,
        limit,
        resetAt,
        cachedAt: now.toISOString(),
        error: '无法连接 Cloudflare GraphQL Analytics API',
      },
      { 'cache-control': 'no-store' }
    );
  }

  let data;
  try {
    data = await gqlRes.json();
  } catch {
    data = null;
  }

  if (!gqlRes.ok || !data || (Array.isArray(data.errors) && data.errors.length > 0)) {
    const firstMsg = data && Array.isArray(data.errors) && data.errors[0] && data.errors[0].message
      ? String(data.errors[0].message)
      : `GraphQL API 返回 HTTP ${gqlRes.status}`;
    return json(
      502,
      {
        configured: true,
        limit,
        resetAt,
        cachedAt: now.toISOString(),
        error: `用量查询失败：${firstMsg}`,
      },
      { 'cache-control': 'no-store' }
    );
  }

  const accounts = data.data && data.data.viewer && data.data.viewer.accounts;
  const account = Array.isArray(accounts) && accounts[0] ? accounts[0] : {};
  const pagesUsed = sumRequests(account.pagesFunctionsInvocationsAdaptiveGroups);
  const workersUsed = projectName ? 0 : sumRequests(account.workersInvocationsAdaptive);
  const used = pagesUsed + workersUsed;
  const remaining = Math.max(0, limit - used);
  const percent = Math.min(100, Math.round((used / limit) * 1000) / 10);

  const payload = {
    configured: true,
    scope: projectName ? 'project' : 'account',
    used,
    pagesUsed,
    workersUsed,
    limit,
    remaining,
    percent,
    resetAt,
    cachedAt: now.toISOString(),
  };

  const res = json(200, payload, {
    'cache-control': cacheDirective,
    'x-quota-cache': 'MISS',
  });

  if (cache && request.method === 'GET') {
    const toCache = new Response(JSON.stringify(payload), {
      status: 200,
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': `public, max-age=${QUOTA_CACHE_SECONDS}`,
        'access-control-allow-origin': '*',
        ...securityHeaders(),
      },
    });
    if (ctx && typeof ctx.waitUntil === 'function') {
      ctx.waitUntil(cache.put(cacheKey, toCache));
    } else {
      await cache.put(cacheKey, toCache);
    }
  }

  return res;
}

function sumRequests(groups) {
  if (!Array.isArray(groups)) return 0;
  let total = 0;
  for (const row of groups) {
    const n = row && row.sum && Number(row.sum.requests);
    if (Number.isFinite(n) && n > 0) total += n;
  }
  return Math.round(total);
}

function safeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

/* ---------- GitHub 代理逻辑 ---------- */

async function proxy(request, url) {
  const target = parseTarget(url);
  if (!target) return text(400, '用法：/p/https://github.com/用户/仓库/...');

  const host = target.hostname;
  if (!ALLOWED_HOSTS.has(host)) return text(403, '只支持 GitHub 相关域名');

  const isGitUploadPack = host === 'github.com' && GIT_UPLOAD_PACK_RE.test(target.pathname);
  const isGitInfoRefs = host === 'github.com' && GIT_INFO_REFS_RE.test(target.pathname);
  const isGitRequest = isGitUploadPack || isGitInfoRefs;

  // 严格限制请求方法：POST 仅放行 git-upload-pack
  const method = request.method.toUpperCase();
  if (method === 'POST') {
    if (!isGitUploadPack) {
      return text(405, '仅 git-upload-pack 允许 POST 请求', { Allow: 'GET, HEAD, OPTIONS' });
    }
  } else if (method !== 'GET' && method !== 'HEAD') {
    return text(405, '不支持的请求方法', { Allow: 'GET, HEAD, POST, OPTIONS' });
  }

  if (host === 'github.com') {
    // blob 链接改成 raw，直接拿文件内容
    const blob = target.pathname.match(/^\/([^/]+)\/([^/]+)\/blob\/(.+)$/);
    if (blob) {
      target.hostname = 'raw.githubusercontent.com';
      target.pathname = `/${blob[1]}/${blob[2]}/${blob[3]}`;
    } else if (!GITHUB_PATHS.some((re) => re.test(target.pathname))) {
      return text(403, '只代理下载类链接（Release、源码包、文件、git clone），不代理网页');
    }
  }

  const headers = new Headers(request.headers);
  for (const h of DROP_HEADERS) headers.delete(h);

  const upstream = await fetch(target.toString(), {
    method,
    headers,
    body: method === 'GET' || method === 'HEAD' ? undefined : request.body,
    redirect: 'manual',
  });

  // 上游常见错误可读提示（不影响 git 智能协议）
  if (!isGitRequest) {
    if (upstream.status === 429) {
      return text(429, 'GitHub 上游触发限流（429），请稍后重试或切换其他节点。');
    }
    if ((upstream.status === 403 || upstream.status === 404) && !upstream.headers.get('content-length')) {
      const ct = upstream.headers.get('content-type') || '';
      if (!ct || ct.startsWith('text/plain')) {
        const msg = upstream.status === 404
          ? '上游返回 404：未找到该文件或仓库（请确认链接是否正确且为公开仓库）。'
          : '上游返回 403：访问被拒绝（可能是私有仓库或上游限流）。';
        return text(upstream.status, msg);
      }
    }
  }

  const out = new Response(upstream.body, upstream);
  for (const [k, v] of Object.entries(corsHeaders())) out.headers.set(k, v);
  for (const [k, v] of Object.entries(securityHeaders())) out.headers.set(k, v);
  out.headers.delete('set-cookie');

  // 对可能触发同源 XSS / 钓鱼的文件类型强制附件下载
  if (!isGitRequest && method !== 'HEAD') {
    const ct = out.headers.get('content-type') || '';
    const isDangerous = DANGEROUS_MIME_RE.test(ct) || DANGEROUS_EXT_RE.test(target.pathname);
    if (isDangerous) {
      const disp = out.headers.get('content-disposition') || '';
      if (!/^attachment\b/i.test(disp)) {
        const name = safeFileName(target.pathname);
        out.headers.set('content-disposition', `attachment; filename="${name}"`);
      }
      if (DANGEROUS_MIME_RE.test(ct)) {
        out.headers.set('content-type', 'application/octet-stream');
      }
    }
  }

  // 上游跳转到 GitHub 其他域名时（例如 Release 跳到 release-assets），继续走本代理
  const loc = upstream.headers.get('location');
  if (loc) {
    try {
      const next = new URL(loc, target);
      if (ALLOWED_HOSTS.has(next.hostname)) {
        out.headers.set('location', url.origin + PREFIX + next.toString());
      }
    } catch {
      out.headers.delete('location');
    }
  }

  return out;
}

// 从 /p/https://github.com/... 取出目标地址；仅解码编码协议头，避免破坏查询参数与片段
function parseTarget(url) {
  let raw = url.pathname.slice(PREFIX.length) + url.search;
  if (!raw) return null;

  // 仅在开头匹配编码协议头时解码
  raw = raw.replace(/^(https?)%3A%2F%2F/i, '$1://');
  raw = raw.replace(/^git@github\.com:/i, 'https://github.com/');
  raw = raw.replace(/^(https?):\/+/i, 'https://');
  if (!/^https:\/\//i.test(raw)) raw = 'https://' + raw;

  try {
    const t = new URL(raw);
    t.protocol = 'https:';
    t.port = '';
    t.username = '';
    t.password = '';
    t.hostname = t.hostname.toLowerCase().replace(/^www\./, '');
    if (!t.hostname) return null;
    return t;
  } catch {
    return null;
  }
}

function safeFileName(pathname) {
  const raw = pathname.split('/').filter(Boolean).pop() || 'download';
  const cleaned = raw.replace(/[^a-zA-Z0-9._-]/g, '_');
  return cleaned || 'download';
}

function corsHeaders() {
  return {
    'access-control-allow-origin': '*',
    'access-control-allow-methods': 'GET, HEAD, POST, OPTIONS',
    'access-control-allow-headers': 'Range, Content-Type, Accept, Cache-Control',
    'access-control-expose-headers': 'Content-Range, Content-Length, Content-Type, Accept-Ranges, Content-Disposition',
  };
}

function securityHeaders() {
  return {
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    'content-security-policy': "sandbox; default-src 'none'",
  };
}

function json(status, body, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'access-control-allow-origin': '*',
      'access-control-expose-headers': 'X-Quota-Cache',
      ...securityHeaders(),
      ...extraHeaders,
    },
  });
}

function text(status, msg, extraHeaders = {}) {
  return new Response(msg + '\n', {
    status,
    headers: {
      'content-type': 'text/plain; charset=utf-8',
      ...corsHeaders(),
      ...securityHeaders(),
      ...extraHeaders,
    },
  });
}
