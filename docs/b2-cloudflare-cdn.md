# Backblaze B2 私有桶接入 Cloudflare CDN 配置文档

本文档说明如何将 **私有 Backblaze B2 存储桶** 通过 **Cloudflare Workers + S3 SigV4（无状态签名）** 安全地经由 Cloudflare CDN 分发，配合 Vercel 部署的前端站点使用。

参考文档：[Deliver Private Backblaze B2 Content Through Cloudflare CDN](https://www.backblaze.com/docs/cloud-storage-deliver-private-backblaze-b2-content-through-cloudflare-cdn)

---

## 1. 架构说明

```text
Browser
  ├─ 浏览/搜索/元数据 ─▶ Vercel (Next.js API) ─▶ B2 Native API (listFiles + readFiles, 返回 SHA1)
  └─ 文件下载/预览/Range ─▶ 302 ─▶ Cloudflare Worker (CDN 域名)
                                       ├─ 校验路径/隐藏文件/HMAC 签名(受保护路径)
                                       ├─ 剥离 exp/sig 作为规范化 Cache Key (caches.default)
                                       └─ 未命中时用 aws4fetch SigV4 签名回源 ─▶ B2 私有桶 (S3 Endpoint)
```

为什么同时使用两种 B2 接口？
- **Vercel 侧用 B2 Native API**：`b2_list_file_names` 直接返回 `contentSha1` 与 `fileInfo.src_last_modified_millis`（可保留原始 SHA1 和修改时间），无需引入庞大的 AWS SDK。
- **Cloudflare Worker 侧用 S3 兼容 API（`aws4fetch` SigV4）**：完全无状态，无需绑定 Cloudflare KV 缓存 24h 的 Native token。

---

## 2. Backblaze B2 控制台配置

### 2.1 创建私有桶
1. 登录 Backblaze 控制台 → **Buckets** → **Create a Bucket**。
2. **Files in Bucket are**：选择 **`Private`**。
3. 记录以下信息：
   - **Bucket Name**（例如 `my-bms-mirror`）
   - **Bucket ID**（供 Vercel 环境变量 `B2_BUCKET_ID` 使用）
   - **Endpoint**（例如 `s3.us-west-004.backblazeb2.com`，注意区域创建后不可更改）

### 2.2 配置生命周期规则（防止隐性计费）
Backblaze B2 默认保留历史版本（`Keep all versions`），覆盖上传或删除文件后会持续计费。
1. 在目标桶设置 → **Lifecycle Settings**。
2. 选择 **`Keep only the last version of the file`**（或按需设为保留 7~30 天以便误删恢复）。

### 2.3 配置费用上限（Caps & Alerts）
1. 进入 **Caps & Alerts**。
2. 根据预算设置 Daily Storage、Daily Download Bandwidth、Daily Class B / Class C 上限，并开启 75% / 100% 邮件告警。
   - **Bandwidth Alliance**：经由 Cloudflare CDN 回源下载的 B2 出站流量为 **$0**（不消耗直连 3x 月均存储的免费额度）。
   - 当前 Pay-As-You-Go 账户 Class A/B/C 事务免费；前 `10 GB` 存储免费，超出按 `$6.95/TB/月`（`$0.00695/GB/月`）计费。

### 2.4 创建最小权限 Application Keys（建议拆分两个）

进入 **App Keys** → **Add a New Application Key**，均将 **Allow access to Bucket(s)** 限定到你的私有桶：

| Key 用途 | 建议名称 | 权限（Capabilities） | 部署位置 |
| --- | --- | --- | --- |
| Vercel 服务端 | `mirror-vercel-ro` | `listFiles`, `readFiles` | Vercel Env (`B2_APPLICATION_KEY_ID` / `B2_APPLICATION_KEY`) |
| Cloudflare Worker | `mirror-cf-worker-ro` | 仅 `readFiles` | Worker `wrangler.toml` / Secret |
| 数据迁移上传（临时） | `mirror-rclone-rw` | `listFiles`, `readFiles`, `writeFiles`, `deleteFiles` | 本地 `rclone`（迁移完成后可删除或留作维护） |

> 创建后请立即保存 `applicationKey`，页面关闭后无法再次查看。

---

## 3. 部署 Cloudflare Worker

项目已内置参考实现：
- [worker.js](../cloudflare-worker/worker.js)
- [wrangler.toml.example](../cloudflare-worker/wrangler.toml.example)
- [package.json](../cloudflare-worker/package.json)

### 3.1 安全特性（相对官方模板的加固）
1. **禁止列举桶**：强制拒绝所有 S3 查询参数（`list-type`, `prefix`, `delimiter`, `versions`, `uploads` 等）与根路径访问。
2. **绑定单一桶与前缀**：`BUCKET_NAME` 写死，`ALLOWED_PREFIX` 限定为 `BMS_SERVER/`（与 `site.config.js` 的 `baseDirectory` 对应）。
3. **拦截系统文件与路径穿越**：屏蔽 `..`、`.`、`\`、`\0`、`.password`（大小写不敏感）和 `.bzEmpty`。
4. **受保护路径 HMAC-SHA256 验签**：匹配 `PROTECTED_PREFIXES`（或 `SIGN_ALL_PATHS="true"`）时强制校验 `?exp=<unix>&sig=<base64url>`，并使用常量时间比较防时序攻击。
5. **剥离签名参数的 Cache Key**：验签通过后用规范化路径（不含 `exp`/`sig`）读写 `caches.default`，避免不同签名导致缓存碎片化。
6. **CORS 与响应头清理**：支持 `OPTIONS` 预检并暴露 `Content-Length`, `Content-Range`, `Accept-Ranges`, `ETag`, `Last-Modified`, `X-Bz-Content-Sha1`；移除响应中的 `Authorization`、`Set-Cookie` 与 `x-amz-*` 头；绝不缓存 4xx/5xx 错误响应。

### 3.2 安装与部署命令

```bash
cd cloudflare-worker
npm install
cp wrangler.toml.example wrangler.toml
```

编辑 `wrangler.toml` 中的 `[vars]`：
- `B2_S3_ENDPOINT`: 桶的 S3 Endpoint（不含 `https://`）
- `BUCKET_NAME`: 私有桶名
- `ALLOWED_PREFIX`: `BMS_SERVER/`
- `B2_APPLICATION_KEY_ID`: 只读 Worker Key ID
- `PROTECTED_PREFIXES`: 若后续启用了 `site.config.js` 中的 `protectedRoutes`，必须同步填写相同前缀（例如 `["/Private"]`），否则可绕过 Vercel 直接猜路径访问。当前未启用保持 `"[]"`。
- `SIGN_ALL_PATHS`: `"false"`（公开路径使用固定 CDN URL；若未来想全局防盗链可改为 `"true"`）
- `ALLOWED_ORIGINS`: `"*"`（生产环境也可收敛到你的 Vercel 域名，如 `"https://drive.example.com"`；注意 `pdf.js` 外部预览器需要允许来源或保留 `"*"`）

写入 Secret（**切勿写入 `wrangler.toml`**）：

```bash
npx wrangler secret put B2_APPLICATION_KEY
# Generate a random secret and configure the exact same value in Vercel as B2_CDN_SIGNING_SECRET
npx wrangler secret put CDN_SIGNING_SECRET
```

本地调试与发布：

```bash
npx wrangler dev
npx wrangler deploy
```

### 3.3 绑定自定义域名
在 Cloudflare Dashboard → **Workers & Pages** → 选择 `b2-private-cdn` → **Settings** → **Domains & Routes** → **Add Custom Domain**，绑定如 `cdn.example.com`（该域名需托管在同一 Cloudflare Zone 下，且 DNS 自动处于代理状态橙云）。

然后回到 Vercel 环境变量设置：
```text
B2_CDN_BASE_URL=https://cdn.example.com
B2_CDN_INCLUDE_BUCKET_NAME=false
```

---

## 4. 关键限制、缓存与合规提醒

| 项目 | 限制 / 行为 | 对本项目的影响与建议 |
| --- | --- | --- |
| **CF 单文件缓存上限** | Free/Pro/Business 最大 **512 MB** | 站点文件范围 `512 KB - 512 MB` 基本都在缓存上限内；**恰好超过 512 MB** 的文件会被 Worker 流式透传（不报错，但每次回源消耗请求） |
| **Worker 免费配额** | **100,000 请求/天**，**10 ms CPU/次** | Worker 默认运行在 Edge Cache 之前，每次下载都会计入 1 次 Worker 请求；网络等待不计入 CPU。流量大时关注 Workers 面板 |
| **Range / 206 缓存** | Cloudflare 默认不缓存 `206` 响应 | 已有完整 `200` 缓存时，`caches.default.match()` 可自动切片返回 `206`；首次未命中缓存且带 `Range` 时会透传 B2 返回流式 `206`（避免阻塞与内存压力）。因此热门大文件建议首次完整 GET 预热缓存 |
| **B2 速率限制** | 默认约 **500 RPS**（S3 返回 `503 SlowDown`，Native 返回 `429`） | 正常个人分发站极难触发，但启用边缘缓存可进一步降低回源压力 |
| **B2 Web GUI 下载限制** | Web GUI 打包文件夹最多 5 个文件且 `< 100 MB` | **仅限网页后台**，不影响 API、Worker 与 CDN 单文件下载 |
| **Cloudflare 服务条款** | 标准 CDN（非 R2 / Stream）对长期高占比纯大文件/视频分发存在 Service-Specific Terms 限制 | 虽然 B2 → CF 属于 Bandwidth Alliance 免出站费，仍需避免将 CF CDN 用于超高流量刷下载/视频站点；如未来流量暴增可评估迁移至 **Cloudflare R2** 或 **Bunny.net** |
| **S3 头差异** | S3 `GetObject` 响应不保证携带 `X-Bz-Content-Sha1` | 站点详情页的 SHA1 展示来自 Vercel 侧 B2 Native API（`b2_list_file_names`），不受 S3 代理影响 |

---

## 5. 验证与故障排查

### 5.1 关键验证命令

```bash
# 1. Verify first request misses cache and returns Cache-Control + CORS without Authorization
curl -I "https://cdn.example.com/BMS_SERVER/path/to/test.zip"

# 2. Verify second request hits edge cache (cf-cache-status: HIT or cached headers)
curl -I "https://cdn.example.com/BMS_SERVER/path/to/test.zip"

# 3. Verify Range request returns 206 Partial Content
curl -I -H "Range: bytes=0-1023" "https://cdn.example.com/BMS_SERVER/path/to/test.zip"

# 4. Verify CORS preflight
curl -i -X OPTIONS -H "Origin: https://your-site.vercel.app" -H "Access-Control-Request-Method: GET" \
  "https://cdn.example.com/BMS_SERVER/path/to/test.zip"

# 5. Verify security blocks (all should return 403)
curl -I "https://cdn.example.com/?list-type=2"
curl -I "https://cdn.example.com/BMS_SERVER/.password"
curl -I "https://cdn.example.com/BMS_SERVER/../secret.txt"
```

### 5.2 常见问题
- **返回 `403` `Path outside allowed prefix`**：检查 `ALLOWED_PREFIX` 是否与 `site.config.js` 的 `baseDirectory`（含大小写）一致。
- **返回 `403` `Invalid or expired signature`**：确认 Vercel `B2_CDN_SIGNING_SECRET` 与 Worker `CDN_SIGNING_SECRET` 完全一致，且服务器时间正常；检查路径中特殊字符（如 `#`、`+`、`%`、`!`、`'`、`(`、`)`、`*`）未被反向代理提前二次解码。
- **返回 `500` `Worker B2 configuration is incomplete`**：检查 `B2_APPLICATION_KEY` Secret 是否已执行 `wrangler secret put`。
- **S3 `SignatureDoesNotMatch`**：检查 `B2_S3_ENDPOINT` 是否匹配桶所在区域，以及 `B2_APPLICATION_KEY_ID` 与 `B2_APPLICATION_KEY` 是否配对且未过期。
- **前端多文件 ZIP 下载 / 文本预览报 CORS 错误**：检查 `ALLOWED_ORIGINS` 是否覆盖了你的 Vercel 域名（含 `https://` 且无尾部斜杠）。
- **需要刷新已缓存文件**：覆盖同名文件后，在 Cloudflare Dashboard → **Caching** → **Configuration** → **Purge Cache** 按 URL 清理；或给文件使用带版本号的新文件名。
