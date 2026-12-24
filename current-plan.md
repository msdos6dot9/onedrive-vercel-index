# 文件夹修改时间与大小显示方案（Backblaze B2）

## 原因与 B2 API 核实

截图中的所有目录均显示 `-`，原因如下：

1. **Backblaze B2 是扁平对象存储，没有真实“文件夹”**：`b2_list_file_names`（以及 S3 兼容接口 `ListObjectsV2`）通过 `delimiter: "/"` 虚拟聚合出的目录条目，固定只返回：
   ```json
   {
     "fileId": null,
     "fileName": "BMS_SERVER/201402/",
     "action": "folder",
     "contentLength": 0,
     "uploadTimestamp": 0
   }
   ```
2. **B2 没有服务端聚合目录大小/修改时间的 API**：无论是 Native API 还是 S3 API，都无法直接向服务端查询某个前缀的总大小、最新修改时间或子项数量；若要展示这些数据，必须由服务端列举该前缀下的对象自行计算。
3. **本项目的有利条件**：当前桶内仅 `1600+` 个文件（预期 `6000` 个），而 [b2Client.ts](file:///h:/Developer开发/B%20-%20githubProjects/onedrive-vercel-index/src/utils/b2Client.ts) 已经实现了带 TTL 缓存（内存 / 可选 Redis，默认 5 分钟）的全量扫描函数 `fetchAndCacheSearchIndex()`。`b2_list_file_names` 每页返回 `1000` 条，`1600+` 文件仅需 **2 次** API 请求（`6000` 文件仅需 **6 次**，且当前 Pay-As-You-Go 账户 Class C 事务免费）。

---

## 方案对比与待确认问题

> [!IMPORTANT]
> 请选择你希望采用的方案（推荐 **方案 A**）：我选择方案 A。

- **方案 A（推荐）：复用全量索引缓存聚合目录统计**
  - 在构建搜索索引的同时，一次性聚合所有虚拟目录的：
    - `size`：递归子文件 `contentLength` 总和
    - `lastModifiedDateTime`：递归子文件最新修改时间（优先 `fileInfo.src_last_modified_millis`，其次 `uploadTimestamp`）
    - `childCount`：直接子项数量（直接子文件 + 直接子文件夹，用于 Grid 视图角标，与 OneDrive 语义一致）
  - 通过环境变量 `B2_ENABLE_FOLDER_STATS` 控制（默认开启 `true`；设为 `false` 可随时退回当前零额外开销模式）。
  - **代价/权衡**：每个 Vercel 实例（未配 Redis 时）在缓存过期后的**首次**目录请求会多一次全量扫描（`1600+` 文件通常约 `0.3–1s`，`6000` 文件约 `1–3s`），之后在 TTL（默认 5 分钟）内及 Vercel Edge `s-maxage=60` 内均为零额外扫描。
- **方案 B：保持现状不聚合（显示 `-`）**
  - 优点：目录接口严格只发 1 次单层列表请求，无冷启动扫描延迟。
- **方案 C：外部预生成 `folder-stats.json` 清单**
  - 由上传脚本 / GitHub Actions 定期生成并上传至 B2，站点按需读取（最省运行时开销，但需要额外维护生成链路，不推荐当前规模使用）。

---

## 拟定变更（仅当批准方案 A 时执行）

### 组件 1：配置与环境变量

#### [MODIFY] `config/api.config.js`
新增开关（默认开启）：
```js
// Aggregate virtual folder size, latest modified time, and direct childCount
// by reusing the cached bucket index (recommended for <= 20,000 files).
enableFolderStats: process.env.B2_ENABLE_FOLDER_STATS !== 'false',
```

#### [MODIFY] `.env.example`
补充 `B2_ENABLE_FOLDER_STATS=true` 说明。

---

### 组件 2：索引缓存与目录聚合

#### [MODIFY] `src/utils/b2Client.ts`
1. **升级缓存结构与 Key 版本**：
   - 将缓存 Key 从 `b2_search_index:` 改为 `b2_bucket_index_v2:`（避免若已配置 Redis 时读到旧数组结构导致崩溃）。
   - 缓存结构改为：
     ```ts
     interface FolderStat {
       size: number
       lastModifiedMillis: number
       childCount: number
     }

     interface CachedBucketIndex {
       entries: CachedSearchEntry[]
       folderStats: Record<string, FolderStat>
       truncated: boolean
     }
     ```
2. **一次性遍历聚合**：
   - 遍历 `page.files` 中的每个可见文件（排除 `.password`、`.bzEmpty`）时：
     - 沿其所有祖先目录路径累加 `size`，用 `Math.max` 更新 `lastModifiedMillis`；
     - 仅在直接父目录（及首次发现的新虚拟子目录的父目录）累加 `childCount`；
     - 记录 `truncated = Boolean(page.nextFileName)`（若超过 `searchIndexMaxItems` 上限导致结果不完整，列表接口回退显示 `-`，绝不展示残缺的误导数据）。
3. **合并到 `listFolderPage()`**：
   - 当 `apiConfig.enableFolderStats` 为 `true` 时，并行调用单层 `b2ListFileNames({ prefix, delimiter: '/' })` 与 `getBucketIndex()`（命中缓存时几乎瞬间返回）。
   - 为每个 `action === 'folder'` 条目回填：
     - `size`: `stat.size`
     - `lastModifiedDateTime`: `stat.lastModifiedMillis > 0 ? new Date(stat.lastModifiedMillis).toISOString() : undefined`
     - `folder`: `{ childCount: stat.childCount }`
   - 只有 `.bzEmpty` 的空目录在 `folderStats` 中无记录，回退显示 `-`（不报错）。
   - **安全保护**：若将来启用了 `protectedRoutes`，且当前请求路径无权访问某个受保护子目录，则不对该受保护子目录回填内部聚合统计（可作为可选防护一并加入）。
   - `getBucketIndex()` 内部复用 `inFlightBucketIndex` Promise 去重，防止并发冷启动重复扫桶；若索引构建意外失败，捕获并降级为不回填统计（不拖垮目录浏览主流程！）。
4. **搜索接口复用**：`searchB2Items()` 直接读取 `index.entries`，逻辑不变。

> [!TIP]
> 无需修改任何前端组件！`FolderListLayout.tsx`、`FolderGridLayout.tsx` 和 `fileDetails.ts` 已经完整支持渲染 `lastModifiedDateTime`、`size` 和 `folder.childCount`。

---

## 验证计划

### 离线逻辑测试
在 `scratch` 编写 Node 校验脚本，模拟含多级嵌套目录、空目录（`.bzEmpty`）、`.password`、`src_last_modified_millis`、`uploadTimestamp`、`truncated=true` 的 B2 文件清单，断言：
- 各级目录递归 `size` 求和精确无误；
- `lastModifiedDateTime` 取所有子文件（含深层）的最新值，且优先使用 `src_last_modified_millis`；
- `childCount` 仅统计直接子项（直接文件 + 直接子文件夹），不重复计数、不计入 `.bzEmpty`/`.password`；
- `truncated=true` 时不回填残缺统计；
- 索引抛错时目录浏览仍可正常返回 `-` 而不 500。

### 预览部署验收
1. 推送并触发 Vercel Preview 部署。
2. 刷新截图中的根目录，确认 `121212`、`201402`…`201501` 显示对应的「最后修改时间」和「文件大小」（切换到 Grid 视图可看到子项数量角标）。
3. 进入任意目录再次返回根目录，确认缓存生效无明显等待。
