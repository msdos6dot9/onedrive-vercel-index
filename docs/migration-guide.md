# OneDrive 迁移至 Backblaze B2 操作文档

本文档记录将 BMS 分发站点（当前约 `1600+` 个文件，预期 `6000` 个，单文件 `512 KB - 512 MB`）从已到期的 Microsoft 365 OneDrive 迁移到 **Backblaze B2 私有桶 + Cloudflare CDN + Vercel** 的完整步骤。

---

## 1. 紧急抢救 OneDrive 数据（订阅到期前）

Microsoft 365 订阅到期后账号通常依次进入 `Active → Expired → Disabled → Deleted` 状态，可导出窗口期有限。**请第一时间确认 OneDrive 仍可读取并立即备份/同步。**

推荐使用 [`rclone`](https://rclone.org/) 执行迁移（支持断点续传、并发控制、保留原始修改时间、SHA1 校验及自动分片）。

---

## 2. 准备工作

1. 按 [b2-cloudflare-cdn.md](./b2-cloudflare-cdn.md) 完成：
   - 创建私有 B2 桶，记录 `Bucket Name`、`Bucket ID`、`Endpoint`。
   - 设置 **Lifecycle Rules** 为 `Keep only the last version of the file`。
   - 设置 **Caps & Alerts** 预算上限与告警。
   - 创建 3 个最小权限 Key：
     - `mirror-vercel-ro`（`listFiles`, `readFiles`）
     - `mirror-cf-worker-ro`（仅 `readFiles`）
     - `mirror-rclone-rw`（`listFiles`, `readFiles`, `writeFiles`, `deleteFiles`，供迁移使用）
2. 部署 Cloudflare Worker 并绑定自定义域名（如 `https://cdn.example.com`）。
3. 本地安装 `rclone`（建议最新版）及可选的 `b2` CLI（仅用于核查或大文件特殊操作）。

---

## 3. 使用 `rclone` 迁移数据

### 3.1 配置 `rclone` Remote

```bash
rclone config
```
创建两个 remote：
- `od`: 类型 `onedrive`（若订阅即将失效，确保在失效前完成 OAuth 授权）
- `b2`: 类型 `b2`，填入 `mirror-rclone-rw` 的 `account`（Key ID）与 `key`（Application Key）

> 若仅需单向抢救到本地硬盘再上传 B2，可先执行 `rclone copy od:BMS_SERVER ./BMS_SERVER_BACKUP` 落盘，再传至 B2，降低微软账号中途锁死风险。

### 3.2 执行同步命令

```bash
# Dry-run first to inspect planned transfers
rclone copy od:BMS_SERVER b2:<bucket-name>/BMS_SERVER --dry-run

# Actual transfer (preserves src_last_modified_millis and uses 100 MB chunks for large files)
rclone copy od:BMS_SERVER b2:<bucket-name>/BMS_SERVER \
  --transfers 8 \
  --checkers 16 \
  --b2-chunk-size 100M \
  --b2-upload-cutoff 200M \
  --b2-hard-delete \
  --fast-list \
  --progress \
  --log-file=rclone-migration.log \
  --log-level=INFO
```

关键参数说明：
- **`--b2-chunk-size 100M`**：Backblaze 官方推荐的大文件分片大小（`5 MB - 5 GB` 之间）。
- **`--b2-upload-cutoff 200M`**：低于 `200 MB` 的文件走单次上传，**服务端自动计算并保存完整 `contentSha1`**；高于该阈值才走分段上传（`large file`）。
  - *提示*：B2 对分段上传的大文件默认**不自动计算**全量 `contentSha1`（API 会返回 `"none"` 或 `"unverified:<sha1>"`）。由于你目前最大文件为 `512 MB`，若希望**所有 `<= 512 MB` 文件都自带已校验的 SHA1**，可调高 `--b2-upload-cutoff 600M`（前提是网络稳定且内存充足，因单次上传上限为 `5 GB`）。
- **原始修改时间保留**：`rclone` 上传 B2 时会默认在 `fileInfo` 写入 `src_last_modified_millis`；本站代码已优先读取该字段，可还原 OneDrive 原始修改时间。
- **`--b2-hard-delete`**：仅在配合 `sync` 删旧文件时避免产生隐藏历史版本；使用 `copy` 时可省略。
- **`--fast-list`**：减少列表请求数并提升数千文件规模下的比对速度。

### 3.3 校验迁移完整性

```bash
# Compare file count, total size, and hashes where available
rclone check od:BMS_SERVER b2:<bucket-name>/BMS_SERVER --one-way --size-only
rclone size b2:<bucket-name>/BMS_SERVER
```

如果源文件保留在本地且需要严格 SHA1 核对：
```bash
rclone check ./BMS_SERVER_BACKUP b2:<bucket-name>/BMS_SERVER --one-way
```

> **注意大小写差异**：OneDrive 路径不区分大小写，而 **Backblaze B2 严格区分大小写**。确认目标前缀精确为 `BMS_SERVER/`（与 `config/site.config.js` 中 `baseDirectory: '/BMS_SERVER/'` 完全一致）。

---

## 4. Vercel 配置与部署

### 4.1 配置环境变量
在 Vercel Dashboard → Project → **Settings** → **Environment Variables** 添加（详见 `.env.example`）：

| 变量名 | 必填 | 示例 / 说明 |
| --- | --- | --- |
| `B2_APPLICATION_KEY_ID` | 是 | `mirror-vercel-ro` 的 Key ID |
| `B2_APPLICATION_KEY` | 是 | `mirror-vercel-ro` 的 Application Key |
| `B2_BUCKET_ID` | 是 | 目标私有桶 ID |
| `B2_BUCKET_NAME` | 是 | 目标私有桶名 |
| `B2_CDN_BASE_URL` | 是 | `https://cdn.example.com`（无尾部斜杠） |
| `B2_CDN_INCLUDE_BUCKET_NAME` | 否 | 默认 `false`（Worker 已绑定 `BUCKET_NAME`） |
| `B2_CDN_SIGNING_SECRET` | 视情况 | 与 Worker 相同；启用 `protectedRoutes` 或 `B2_SIGN_PUBLIC_PATHS=true` 时必填 |
| `B2_SIGN_PUBLIC_PATHS` | 否 | 默认 `false`（公开路径保持固定 CDN URL） |
| `B2_SIGNED_URL_TTL_SECONDS` | 否 | 默认 `3600` |
| `SEARCH_INDEX_TTL_SECONDS` | 否 | 默认 `300`（搜索索引缓存秒数） |
| `SEARCH_INDEX_MAX_ITEMS` | 否 | 默认 `25000`（覆盖当前 1600+ 及预期 6000 文件） |
| `REDIS_URL` | 否 | **可选**。不配置时自动回退内存缓存；配置 Upstash Redis 可跨实例共享 token 与搜索索引 |
| `KV_PREFIX` | 否 | Redis Key 前缀 |

### 4.2 清理旧变量与检查 Node.js / pnpm 版本
- 可移除旧部署遗留的 `NEXT_PUBLIC_USER_PRINCIPLE_NAME`；若不需要跨实例缓存，也可以移除 `REDIS_URL`。
- 本项目使用 `next: ^13.1.6` 与较旧版本的 `pnpm-lock.yaml`；部署时请在 Vercel Project Settings → **General** → **Node.js Version** 确认构建兼容（推荐优先使用 `18.x` 或实测通过的 `20.x`）。若 Vercel 或本地使用新版 `pnpm` 报 `ERR_PNPM_LOCKFILE_BREAKING_CHANGE`，请锁定匹配的 pnpm 版本或手动重新生成 `pnpm-lock.yaml`。

### 4.3 推送代码并部署
建议先推送到一个测试分支触发 **Vercel Preview Deployment**，验证通过后再合并到生产分支（`main`）。

---

## 5. 切换上线后验收清单

1. **目录与分页**：打开首页 `/` 与包含大量文件（>200 条）的子目录，确认翻页（`Load more`）正常；测试含中文/日文/空格/`#`/`+`/`%` 的 BMS 谱包路径。
2. **隐藏文件检查**：确认 `.bzEmpty` 与 `.password` 不出现在文件列表中，且直接访问 `/api/raw/?path=/.password` 返回 `403`。
3. **SHA1 与修改时间**：打开一个常规压缩包及一个 `> 100 MB` 大文件详情页，确认：
   - `SHA1` 正常展示（若分段上传未计算全量 hash，会显示 `Unavailable` 或 `(unverified)`）。
   - `Last modified` 保留了 OneDrive 原始时间。
4. **搜索功能**：使用 `Ctrl+K` / `⌘+K` 搜索文件名与目录名，确认首次构建索引与二次缓存响应正常（预期 6000 文件只需 ~6 次 B2 API 分页请求）。
5. **下载与缓存**：点击下载确认 `302` 跳转到 `cdn.example.com`，按 `b2-cloudflare-cdn.md` 第 5 节命令验证 `Cache-Control`、`206 Partial Content` 和 CORS 头。
6. **预览与打包**：测试 `README.md`（含相对图片路径）、文本、图片、音频、视频、PDF/EPUB；多选小文件下载 ZIP 无 CORS 报错。
   - *已知限制*：浏览端 `JSZip` 多文件/文件夹打包会将所有文件拉入内存，超过 `200 MB` 时页面会给出警告，大包建议逐个点击直链下载。
   - *缩略图*：B2 不生成服务端缩略图，网格视图与音视频预览仅展示图标/占位符。
7. **后续启用密码保护目录时**：
   1. 在对应 B2 目录上传 `.password` 文件（注意目录名严格区分大小写）。
   2. 在 `config/site.config.js` 的 `protectedRoutes` 添加路径。
   3. 在 Cloudflare Worker 的 `PROTECTED_PREFIXES` 同步添加相同路径并部署。
   4. 确保 Vercel `B2_CDN_SIGNING_SECRET` 与 Worker `CDN_SIGNING_SECRET` 已配置且一致。

---

## 6. 日常维护与回滚

- **日常新增文件**：继续使用 `rclone copy`（或 `b2` CLI）上传到 `b2:<bucket-name>/BMS_SERVER/`；如需立即在搜索结果中看到新文件，等待 `SEARCH_INDEX_TTL_SECONDS`（默认 5 分钟）过期即可（若配置了 Redis 可手动删除对应 key）。
- **清理临时迁移 Key**：迁移完成后如不再频繁同步，可在 Backblaze 控制台吊销 `mirror-rclone-rw`。
- **回滚预案**：若新版本 Preview 部署出现异常，保留原生产分支部署即可在 Vercel **Deployments** 面板一键 Promote/Rollback；但注意 OneDrive 到期后数据源本身无法长期作为回退存储，请务必保留本地备份直至 B2 站点稳定运行。
