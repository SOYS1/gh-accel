# GitHub 加速（Cloudflare Pages）

## 部署
1. Cloudflare 控制台 → **Workers & Pages** → **Create application** → **Pages** → **Upload assets**，直接上传本 ZIP 包（确保根目录直接包含 `index.html` 与 `_worker.js`）。
2. 部署完成后，在项目的 **Custom domains** 里绑定你自己的域名（`*.pages.dev` 在国内经常连不上）。
3. **防刷限流建议**：在域名对应的 **Security → WAF → Rate limiting rules** 中为路径前缀 `/p/` 添加基础限流规则（例如单 IP 每 10 秒超过 30 次则拦截/质询），避免免费额度被脚本或爬虫耗尽。

## 结构
- `index.html` / `assets/`：前端页面与静态资源（JS/CSS 已带版本号 `?v=1.2.0`）
- `_worker.js`：Pages Advanced Mode 自带代理，路径 `/p/<GitHub 链接>`，健康检查 `/p/health`，额度查询 `/p/quota`
- `_headers`：静态资源缓存策略（背景图 30 天强缓存，JS/CSS 1 小时短缓存）

## 配置「今日请求额度」监控（可选）
页面底部自带「今日额度」进度条，实时展示已用请求数与剩余额度。**不配置时不会报错，也不影响正常加速使用。**

### 1. 创建只读 `CF_API_TOKEN`
1. 登录 Cloudflare 控制台 → 右上角头像 → **My Profile** → **API Tokens** → **Create Token**。
2. 选择 **Create Custom Token**。
3. 在 **Permissions** 中添加最小只读权限：`Account` → `Account Analytics` → `Read`。
4. **Account Resources** 选择你的账号（Include → 你的账号），然后点击 **Continue to summary → Create Token**。
5. 复制生成的 Token（只显示一次）。

### 2. 获取 `CF_ACCOUNT_ID`
- 在 Cloudflare 控制台任一域名首页右侧栏的 **API** 区域，或在浏览器地址栏进入账号首页时即可看到 **Account ID**（32 位十六进制字符串）。

### 3. 在 Pages 项目中添加环境变量
进入 **Workers & Pages → 你的 Pages 项目 → Settings → Environment variables**，在 **Production**（需要时也加到 Preview）中添加：

| 变量名 | 必填 | 说明 |
|---|---|---|
| `CF_ACCOUNT_ID` | 是 | 你的 Cloudflare Account ID |
| `CF_API_TOKEN` | 是 | 具备 `Account Analytics -> Read` 权限的只读 Token |
| `CF_PROJECT_NAME` | 否 | **建议留空**。免费版每天 100,000 次是**全账号下 Workers + Pages Functions 共享**，留空统计最准确 |
| `CF_DAILY_LIMIT` | 否 | 每日上限，默认 `100000` |
| `QUOTA_TOKEN` | 否 | 可选访问令牌；设置后查询 `/p/quota` 需验证令牌，避免用量公开 |

添加后保存，并在 **Deployments** 中重新部署（或再次上传 ZIP）使其生效。

### 统计说明（重要）
- **重置时间**：Cloudflare 免费额度按 **UTC 00:00（北京时间 08:00）** 重置。
- **统计延迟**：GraphQL Analytics API 通常有 **数分钟延迟**，属于官方统计特性。
- **防耗额缓存**：`/p/quota` 结果使用 Cloudflare Edge Cache（`caches.default`）缓存 **60 秒**，前端仅在打开页面时拉取一次或手动点击「刷新」，不会高频轮询。
- **为什么不用 KV 逐请求计数**：Cloudflare 免费版 KV 每天只有 **1,000 次写入额度**，若每次代理请求写一次 KV，不到 1,000 次就会爆额，因此本项目采用官方只读 GraphQL Analytics API 方案。

## 用法
- 网页里选「我的节点」即走你自己的代理
- 直接拼接：`https://你的域名/p/https://github.com/用户/仓库/releases/download/...`
- 浅克隆：`git clone --depth=1 https://你的域名/p/https://github.com/用户/仓库.git`
- 健康检查：`https://你的域名/p/health`（返回 `204 No Content`）
- 额度查询：`https://你的域名/p/quota`（返回 JSON）

## 安全与限制
- 只代理下载类请求（Release、源码包、raw/blob 文件、Gist、Git LFS、git clone），不代理 GitHub 网页。
- 代理响应强制附带 `X-Content-Type-Options: nosniff`、`Referrer-Policy: no-referrer` 与 `Content-Security-Policy: sandbox; default-src 'none'`；HTML/SVG/XML 等高风险类型强制附件下载。
- `POST` 仅放行 `git-upload-pack`。
- **请勿通过公共第三方代理节点拉取私有仓库或携带个人 GitHub Token**；下载可执行文件建议核对官方 SHA256。
