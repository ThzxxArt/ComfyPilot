# ComfyPilot 0.2.7 迭代方案 —「0.50 对齐 · 数据边界收口」

> 基线：`0.2.6`（tag `v0.2.6` / commit `56cd59f`）。数据格式保持 `schemaVersion: 2`，不需要迁移。
>
> **定位：** 0.2.6 把注意力加速做成可管理功能；0.2.7 让 ComfyPilot 跟上 ComfyUI 0.50 / ComfyUI-Manager 4.7，并把全仓审计发现的更新、环境、备份、压缩包、下载与路径边界收口。
>
> **方法：** 按目录分批用 `read` 工具以 ≤250 行分块通读全部源码、测试、脚本与文档，逐文件核对 `wc -l` 到 EOF；再对照 2026-12-27 的上游事实与审计结果，按“会损坏数据 / 可被恶意输入利用 / 直接导致用户操作失败”的顺序定 WP。

---

## 1. 读取范围与上游事实

### 1.1 仓库基线（0.2.6）

- `src/`：209 文件 / 76,158 行（`src/main` 33,713、`src/shared` 5,905、`src/renderer` ~30,000 及 preload/ipc 等）。
- `tests/`：213 文件 / 66,515 行；0.2.6 基线为 204 文件 / 2,525 用例全绿。
- 文档/脚本：README、CHANGELOG、SECURITY、docs 7 篇、12 个 scripts、CI/Release/builder/configs 全量通读。
- 0.2.6 覆盖率：Statements 91.14% / Branches 85.12% / Functions 88.00% / Lines 92.48%；185 文件 ratchet 通过。
- 测试通读按 9 组（每组 7.3k–7.4k 行）完整读取，报告保存在 `/tmp/opencode/read-*.md`。

### 1.2 上游事实（2026-12-27 核对）

- **ComfyUI v0.50.0**（2026-12-23）：0.46→0.50 新增 `--max-concurrent-workflows`（0.48）、`--fast diffusion_graphs`、`--cache-ram` 双阈值语义、`comfy_kitchen.int8_attention` / Spark sparse attention（0.47–0.49）、`server_boot_id`、`supports_progress_text_metadata`、`ModelAttentionBackend` 节点、`SaveLoRA`、3D splat / `.spz` v4 输出。
- **API 前缀**：v0.50 起未带 `/api` 的 REST 路由仍可用但记录 `[DEPRECATION WARNING]`，推荐全部走 `/api`；`/ws` 与静态页保持无前缀。
- **Features**：`/features` 新增 `server_boot_id`（每次启动不同）、`supports_progress_text_metadata`、`local_mcp_connect`；`assets` / `jobsApi` 继续探测。
- **Manager 4.7**（2026-12-19）：ComfyUI 0.50 的 `manager_requirements.txt` 钉 `comfyui-manager==4.7`；仍使用 `user/__manager/config.ini`。v4.5–4.7 增加依赖预检、`dependency_management` / `dependency_policy`、`/v2/manager/boot_id` 等。
- **前端**：`comfyui-frontend-package==1.62.3`、templates 0.11.145；`--front-end-version` 语义不变。
- **Python**：README v0.50 推荐 3.12–3.14，3.15 可用但依赖/节点可能有风险；安装文档说明 3.13 稳定、3.14 部分节点有问题、3.12 可回退；torch 最低 2.7，NVIDIA 20 系+ 要求 cu130+。
- **PyTorch**：稳定线 `torch 2.14.1+cu130`（cu132 为 nightly；ROCm 7.2 Linux / 10.0 Windows）；本机运行时 `torch 2.14.1+cu130`。
- **注意力**：`--use-ck-attention` 依赖 `comfy-kitchen>=0.2.45` 的 INT8 attention；`comfy_kitchen.int8_attention_is_available()` 在本机 RTX 4070 Ti SUPER 实测通过；Spark attention 是工作流节点（Model Sparse Attention），不是启动后端。
- **3D 输出**：0.47 SPZ v4、`.spz/.splat/.ksplat`、`.ply` 等。

---

## 2. 全仓审计的关键问题

### 2.1 P0（数据丢失 / 任意文件操作 / 可执行边界）

- **P0-1 `pythonMigration.ts`**：归档 `renameSync` 失败或归档前取消后仍 `rmSync(venvPath)`，删除原 3.12 venv。
- **P0-2 备份/模型路径**：备份自带 `modelScanRoots` 被当候选根；恶意模型记录指向 `main.py` / settings 后 `model.remove/move/batchRename` 可删除或移动任意文件。
- **P0-3 备份 `pythonPath`**：裸命令（`cmd`/`powershell`/`evil`）与无锚点伪系统路径（`/tmp/evil/python/python.exe`）能通过白名单。
- **P0-4 `safeUnzip`**：直接在调用方目录解包，后置校验失败会 `rmSync(destDir)` 清掉原有文件；未阻止符号链接条目，无条目/大小限制。
- **P0-5 更新元数据串实例**：journal / archive pins / env marker 放在共享父目录，多实例并存互相覆盖。
- **P0-6 `PathCapability`**：write 范围对已存在符号链接只查父目录，可越界写；实例级 capability 在省略 `instanceId` 时仍通过。
- **P0-7 节点安装门禁**：`node.install` 的 `source:'registry'` + 任意 `repository` / `source:'manager'` + 任意 `url` 可绕过 `allowGitUrlInstall` 直接 clone；status API 失败会 fail-open。

### 2.2 P1（核心功能失真 / 安全降级 / 高概率失败）

- `updater.ts`：stable `checkout --detach` 后 nightly `@{u}`/pull 失效；torch 安装回退被 `pipIndex` 覆盖；失败路径可能误判 noTreeChange 跳过回滚；zip nightly 在语义版本安装上永远可更新；失败回滚不恢复 provenance；journal 回滚不恢复 node snapshot。
- `model.ts`：416 无校验提升 `.part`；206 窗口响应可能导致截断；递归重试外层 `finally` 删除新 controller；写流无 error 监听；未知长度伪称 `verified:'length'`。
- `appUpdate.ts`：缺 `files` 时信任检查 fail-open；手动 fallback 绕过信任检查。
- 进程存活只查 `exitCode`，忽略 `signalCode`，被信号杀死的进程可能仍显示存活。
- `attentionSelfTest.ts`：import 失败被当作未安装，整体 `ok` 仍可能 true；envProbe 截断包列表到 200/300 条。
- `launchArgs.ts`：缺 `--max-concurrent-workflows`、`--cache-ram` 第二阈值无结构化字段、`--flag=value` 校验/警告失效、单阈值 `RECENT_FLAGS_SINCE`。
- `pipVersion.ts`：`python_version` 返回完整版本；marker `and/or` 无优先级求值。
- IPC：`env.probe` 未校验 venvPath；`instance.patch` 用请求 path 做校验；导入设置绕过 aria2Path 批准。
- `startupIssues.ts`：`[INFO]` 前缀/失败后提前终止导致已加载交叉校验失效；`Cannot import ...: No module named 'x'` 丢失模块。
- `workflowConvert.ts` / `workflow.ts`：PrimitiveNode 值丢失；`widgets_values` 对象格式静默丢输入；muted/bypass 混淆；remove 可删外部路径/吞 unlink 错；ZIP README 泄露 sourcePath。
- `InstanceDetailView` / `useComfyUpdate`：Attention 开关不同步 profileDraft；跨实例旧响应污染；hydrate 后更新态永不清除；旧 batchId/runId 事件污染新任务。

---

## 3. 目标与范围

### 3.1 目标

1. 对齐 ComfyUI v0.50 / Manager 4.7 的启动参数、API 前缀、features、注意力与输出格式。
2. 关闭全仓审计发现的更新 / 环境 / 备份 / zip / 下载 / 路径 / IPC / 节点安装边界缺口。
3. 保持 `schemaVersion: 2`，不要求用户迁移数据。
4. 全部变更配正向 + 失败/拒绝反例测试；覆盖率四项 ≥85%，逐文件 ratchet 不回退。

### 3.2 非目标

- 不升 schemaVersion 3、不引入 SQLite、不做 venv 字节级快照/多实例 GPU 调度/完整画布编辑器/代码签名。
- 不放开 Python 3.12/3.14 为自动运行时（本版仍以 3.13.18 为受管/验证运行时，文案说明上游 3.12–3.14 推荐边界）。
- 不做完整 subgraph 展开（本版明确拒绝，避免静默生成错误 prompt）。
- 不做完整 ZIP64 流式写入、TLS 自签支持、真实 Windows UI 自动化。

---

## 4. 实施内容（已完成）

### WP1 — ComfyUI 0.50 / Manager 4.7 对齐

- **启动参数**：新增 `LaunchProfile.maxConcurrentWorkflows` 与 `cacheRamInactive`，`renderLaunchProfile` 渲染 `--max-concurrent-workflows N` 与双值 `--cache-ram`；LaunchProfileEditor 增加输入项；`CATALOG` 新增 `--max-concurrent-workflows` 并支持逐 flag `since`；`validateLaunchArgs`/`warnLaunchArgs` 支持 `--flag=value`、整数校验、重复去重与逐条版本门槛。
- **`/api` 前缀**：主进程 ComfyUI REST 客户端（comfyApi、capabilities、monitor、doctor、diagnostics、remote、model reconcile、health/lifecycle）全部改为 `/api/...`；`/ws` 与静态页保持。
- **Features / bootId**：`InstanceCapabilities.bootId` 读取 `/api/features.server_boot_id`；boot id 变化清理 object_info 与在线版本缓存；Monitor WS 首条 feature_flags 增加 `supports_progress_text_metadata: true`。
- **Manager 4.7**：安装/升级钉 `comfyui-manager==4.7`；修正 pre-4.4 版本告警覆盖 3.x 与 4.0–4.3；中英文文案同步。
- **注意力**：卡片新增 Comfy Kitchen 状态与 `--use-ck-attention` 开关；Sage/CK 互斥开关逻辑；自检脚本先查 metadata 再 import（已安装但 import 失败必失败），并新增 `comfyKitchen` 的 `int8_attention_is_available()` + 小型 INT8 attention 内核与有限值检查；envProbe 移除 200/300 条截断；回退错误文案截断且不再暴露完整脚本。
- **格式**：`mediaTypes` 支持 `.spz`/`.splat`/`.ksplat` 3D 分类；模型扩展名增加 `.pt2`/`.sft`。

### WP2 — 环境与更新数据安全

- **Python 迁移 / env**：`pythonMigration` 区分 `archived`/`createdVenv`，归档失败绝不删除原 venv；标记合并写入 helper `envMarker.ts` 保留已有 provenance 字段并原子写；`env.ts` 修复 `repairAbort` 在拿锁前设置导致 ENV_BUSY 后永久卡死；`pipVersion` 修复 python_version 与 marker 优先级。
- **Updater**：journal/archive pins/provenance 按实例隔离并兼容读取旧位置；备份目录冲突后缀；stable git 保存/恢复分支，nightly 可从 detached HEAD 重新 attach；env marker 原文随备份保存，回滚恢复；journal 回滚 best-effort 调用节点版本恢复；`UpdateAbortedNoTreeChange` 以真实 git tree diff 判断是否回滚；torch pip/uv 不被 pipIndex 覆盖 torch index；zip nightly 语义版本确定性判定；TOFU pin 原子写并在 overlay 成功后保留；临时 zip 在 finally 清理。
- **应用更新**：`isTrustedUpdateInfo` fail-closed（要求非空 files 数组、HTTPS、受信 host + repo 路径），手动 fallback 同样校验。
- **PathCapability / IPC**：write capability 拒绝已存在/悬空 symlink 与 symlink 父目录；实例级 capability 必须匹配 instanceId；`instance.patch` 禁止修改 path/pythonPath/venvPath 并用已存真实路径校验；`env.probe` 校验 venv/解释器批准；settings 导入拒绝未批准 aria2Path；代理密码拒绝控制字符。

### WP3 — 备份 / 压缩包 / 模型下载边界

- **备份**：恢复 `pythonPath` 只接受绝对解释器形状 + 锚定系统前缀，拒绝裸命令/伪路径/控制字符；模型记录只在本机可信模型根 + 合法扩展名内保留，否则 warning 跳过；备份 `modelScanRoots` 不再进入可信根；remotes 不导入备份明文 apiKey，只复用本机同 id+origin key 并按白名单恢复字段；PROFILE_KEYS 补充新字段。
- **模型**：`remove`/`move`/`batchRename` 执行前再次校验模型根、扩展名、realpath 与 symlink；`assertSafeDestDir` 解析最近存在祖先。
- **Zip**：`safeUnzip` 改为同父唯一 staging 解包/校验后再 rename 或安全合并；失败只清理 staging，不删原目录；条目数上限 50,000、ZIP32 声明解压总量上限 2 GiB；保留并加强 ZIP-slip/控制字符/空白检查；合并拒绝覆盖 symlink/类型冲突/特殊文件。`zipWrite` 修复 uniqueZipNames 冲突、清理非法名、循环 short write、随机临时后缀。
- **下载**：416 只接受 SHA256 匹配或已知总大小匹配的 `.part`，否则删除并最多干净重试一次；206 校验起始/结束到 EOF/长度一致，窗口化拒绝并重试；递归重试只删属于自己的 controller；写流 error 处理；清旧错误；未知长度不谎称 length 验证。

### WP4 — 实例和工作流状态

- **信号退出**：新增 `isChildAlive`（`exitCode == null && signalCode == null`）并替换 lifecycle/health/selfcheck/processTree 全部判断；early start failure 会置 error 并 settle waitReady。
- **启动日志**：`startupIssues` 支持 `[INFO]`/ANSI 前缀、失败行后继续解析、保留 Cannot import 的 No module 名称、收紧 optional 过滤。
- **工作流**：PrimitiveNode 值注入（含链式与对象值）、`widgets_values` 对象映射、muted/bypass 区分与类型路由、空 nodes[]/subgraph 明确拒绝；workflow remove 限定库/实例根且不吞错；rename 支持大小写改名；导出 README 去除 sourcePath；PNG 图选择在导入/扫描/导出/指纹/排队统一。
- **节点安装**：IPC 白名单字段，registry/manager 不接受 renderer repository/url；服务层 Registry 状态 fail-closed、Manager 从可信 channel 解析；安装/卸载/removePipDeps 接入 envLock；安装后失败回滚已发布目录与记录；卸载失败返回错误并保留 DB 记录。

### WP5 — 关键 UI 状态与文案

- `InstanceDetailView`：Attention 开关同步 profileDraft；patch 仅更新变更键；跨实例 env probe/manager 旧响应丢弃；路由切换清 manager 状态；Attention 安装/自检重入保护。
- `useComfyUpdate`：终态（done/failed/cancelled/interrupted）清 updating/repairing/updatingInstanceId；startUpdate 先 claim 槽；忽略旧 batchId 批量事件与旧 runId 日志；batch-error 运行项置 failed（取消置 cancelled）。
- **i18n**：补齐 Doctor 缺失键（venv-base/impact-pack-config/manager-v4），Manager 4.7、Comfy Kitchen/CK/缓存/并发说明、英文 security 标题修正；键对齐与动态域检查通过。

### WP6 — 测试、文档与发布

- 新增测试文件：`instanceLiveness.test.ts`、`nodePackInstallHandler.test.ts`、`workflowHardening.test.ts`、`zipSafeStaging.test.ts`、`zipWriteAtomic.test.ts`、`workflowConvertHardening.test.ts` 等，并在既有测试中补充 0.2.7 反例。
- 版本升级为 `0.2.7`（package.json、package-lock.json、APP_VERSION、README、最新安装包 latest.yml）。
- 修正 README、CHANGELOG、SECURITY、docs/TESTING、docs/COVERAGE-STATE 与本方案。

---

## 5. 验证结果（2026-12-27）

- 测试：**210 文件 / 2727 用例通过**。
- 覆盖率（全量运行时口径，不排除 `.vue`，无 istanbul ignore / coverage:accept / 阈值下降）：
  - Statements：**91.19%**（26084 / 28604）
  - Branches：**85.20%**（17741 / 20821）
  - Functions：**88.32%**（5138 / 5817）
  - Lines：**92.57%**（23059 / 24908）
- 逐文件 ratchet：**OK，187 文件比较，6 个新文件按 ≥30% 行门槛接受**。
- `test:behavior`：**97.3%**（目标 ≥90%）。
- `typecheck` / `typecheck:test` / `lint:check` / `format:check` / `check-version` / `check-i18n` / `check-hardcoded-zh` / `check-csp` / `check-test-polarity`：通过（见最终 `test:all` 记录）。
- 本地 WSL 直接验证 Windows venv 固定注意力自检脚本：Python 3.13.18、torch 2.14.1+cu130、RTX 4070 Ti SUPER/CUDA 13.0；SageAttention post6 与 Comfy Kitchen 0.2.45 INT8 attention 均为 ok；xformers 未安装。
- Windows NSIS 打包、`--e2e-smoke`、`check-asar`、校验和与 v0.2.7 Release：见 Release 页面与发布说明。

### 仍需真实设备验证（未验证）

真实 Windows 10/11 桌面点按（注意力卡片 CK 行/安装/自检/重启提示/profile 同步）、xFormers 真实 GPU 自检、多并发真实 ComfyUI 端到端、更新链路崩溃/回滚实机验收、备份/zip/下载恶意样例手工验收、安装/卸载/托盘/自启/锁屏、代码签名与 SmartScreen、macOS/Linux 实机。单元测试、CI、打包 smoke 不能代替这些验收。

---

## 6. 实施状态

- [x] WP1 ComfyUI 0.50 / Manager 4.7 对齐
- [x] WP2 环境与更新数据安全
- [x] WP3 备份 / 压缩包 / 模型下载边界
- [x] WP4 实例真相 / 工作流 / 启动日志 / 节点门禁
- [x] WP5 关键 UI 状态与双语文案
- [x] WP6 测试 / 文档 / v0.2.7 发布
