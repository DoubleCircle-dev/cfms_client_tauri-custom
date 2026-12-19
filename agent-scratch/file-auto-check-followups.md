# 文件自动检查后续事项（2026-12-19）

本轮改动已经把交互式“检查文件更新 → 确认更新”和后台自动检查统一到
`src-tauri/src/custom/file_auto_check.rs` 的一条流水线：

1. `build_check_report` 遍历服务器目录、对比 SHA-256；
2. 手动检查通过 `check_file_updates` 返回计划，强制 `auto_download = false`，
   前端只把它放入待更新队列；
3. 自动检查按 `file_auto_update_auto_download` 设置决定是否立即执行同一份计划；
4. 手动确认后的 `apply_file_updates` 和后台自动执行共用 `apply_plan`；
5. 自动模式开启“立即下载”时，会按设置镜像删除服务器上已不存在的本地文件；
   无法列举的文件夹、`*.cfms-folder-holdup` 标记目录以及超过遍历深度的目录会
   被跳过并保护，不产生删除。

以下问题暂未在这一轮处理，留作后续。

## 路径与迁移

- 检查路径由 `make_download_path` / `sanitize_download_segment` 生成，实际写入
  还会经过 `download_paths::sanitize_name`。控制字符、末尾点/空格、Windows
  保留名（`CON`、`NUL` 等）和 `..` 会让“检查路径”和“落盘路径”不一致，
  可能导致反复判定为过期或下载失败。应让检查侧复用最终路径规则，或由后端
  返回实际相对路径。
- 旧版本可能已经把嵌套文件扁平化下载到根目录；新版本改用 `relativePath`
  后会生成嵌套路径。旧扁平文件会被当成“服务器已不存在”的本地文件。需要
  迁移策略（按哈希识别移动或至少保留旧文件），直接删除有数据丢失风险。
- 单文件直接下载仍走 `relativePath = false`（例如
  `src/lib/features/files/file-object-actions.svelte.ts`），与镜像下载根的两
  种布局不一致。

## 结果语义与待更新队列

- 后台执行仍只是把下载请求入队，报告在入队后立即发送；`downloaded` /
  `updated` / `download_failed` 不包含后续传输结果。
- 后台报告仍由 `applyAutoCheckReport` 在 `autoDownload = true` 时整体清空
  待更新队列，不区分成功、跳过和失败。
- 手动确认路径现在会等待任务完成，但结果计数仍是入队计数；失败的单个任务
  会由 `waitForActiveDownloads` 抛出，未做逐文件结果回写。
- 拒绝下载的文档会创建本地占位文件，但没有写入前端的 `deniedDocuments`
  状态，后续检查仍会把它报告为过期。访问受限内容需要单独的“已拒绝”语义。
- 自动报告在真正下载前就把条目标记为“最近更新”。

## 设置与调度

- 调度器仍缓存设置 60 秒；`notify_settings_changed()` 只唤醒，不会使缓存
  失效。
- 修改检测间隔不会重算当前 `next_check_at`，新的间隔只影响下一次检查之后。
- 偏好读取的临时失败会被当成“未登录/未启用”，导致停止 keep-alive、清空调度
  和报告。

## 账号作用域与可靠性

- 后台报告只有用户名，没有服务器标识；前端按
  `historyKey.endsWith(':username')` 判断归属，同名用户跨服务器可能串入
  历史和待更新队列。`applySchedule` 在账号校验前执行。
- 手动检查的 `appliedReportAt` 去重跨两种模式共享，极端的时钟/并发情况下
  可能吞掉一次报告；需要评估是否按模式分开。
- 后台只保存最新一份报告，检查历史在前端收到事件后才持久化；WebView 冻结
  或进程被回收时，后台检查结果会丢失。前端目前只在账号 scope 变化时刷新
  调度状态，回到前台没有主动刷新。
- 原生检查和应用共用 `check_lock`，但下载任务本身不在锁内；后台可能在手动
  下载尚未落盘时开始下一轮检查。
- 账号切换/登出发生在检查与确认之间时，确认请求没有再次校验计划所属账号。

## 前台旧实现与功能等价性

- `src/lib/sync-all.svelte.ts` 的 `syncFiles` / `planServerSync` /
  `planQueuedSync` 完整服务端遍历与执行引擎已经没有任何产品调用者（只有测试），
  可以后续删除，或明确改造成“同步全部文件”的独立入口。
- `registerDevtoolHook` 仍保留一条开发用遍历，不影响产品流程，但属于第三份
  比较逻辑。
- 原生 `apply_plan` 没有旧前端的“同内容移动”识别：服务器上重命名/移动的目录
  目前会按删除 + 重新下载处理。
- 统一后的检查不再维护旧前端的文件夹访问状态（`access_revoked` /
  `access_restored`）和 `.cfms-no-folder-access` 占位标记；如果这些历史提示
  仍然需要，应把必要信息并入原生报告，而不是恢复前端遍历。
- 后台自动执行不会像手动确认那样在启用 Git 跟踪时提交快照；手动路径通过
  `finalizeAppliedFileUpdates` 保留提交行为。

## 验证与预览

- 工作树基线本身已存在 `pnpm check:fluent` 失败：`src/lib/shared/fluent/theme.css`
  与生成器输出不一致，导致 `pnpm check` 及 `palettes.dom.test.ts` 的静态 CSS
  断言失败；这与本功能无关，需要在合并前单独刷新生成资源。
- 缺少调度器/应用计划的集成测试；建议补充：设置立即生效、删除顺序、深度
  截断保护、不可访问目录保护、逐文件结果和账号切换。
- 浏览器预览 fixtures 模式没有 `check_file_updates` / `apply_file_updates`
  的处理器；交互式检查在该模式下会报错。需要时补充 fixture 或明确的降级。
