# Workbench 当前进展与下一步方向

2026-12-25 · Windows x64 · `main` 主线（0.4 聚焦功能与全量 UI 回归清零已完成，等待实机验收进入 0.5 / 1.0）

[使用指南](guide.md) · [版本路线图](roadmap.md) · [需求与验收](requirements.md) · [0.3 试用记录](versions/v0.3.md) · [开发与发布](../README.md#开发与验证)

---

## 最新进展（2026-12-25）

本机已补齐完整编译与回归环境（Node 26、Python 3.11、Rust 1.101 MSVC、MSVC v14.52 + Windows SDK、Playwright），仓库已落地分支与提交规范（见 [AGENTS.md](../AGENTS.md)），并已完成 **0.4 全部软件开发目标与代码审计修复**，合入 `main`：

1. **后台编译一键停止 + 全部报错/警告列表 + 命令历史 + 日志清理**（`feat/build-stop`、`feat/build-diagnostics-history`）：执行端记录构建进程组/PID 支持安全终止本机及远端编译进程树；日志区解析全部报错与警告并支持“全部 / 仅看错误”筛选及逐条跳转源码；自定义编译命令按工程记住近期历史；支持一键清理当前工程已结束的主机构建日志目录。
2. **Git 单文件历史与逐行 Blame**（`feat/git-file-history-blame`）：路径栏一键查当前文件提交历史（含 `--follow` 与翻页）及开启 Blame 归责视图（行尾内联摘要 + 顶部 `#blameBar` 直达提交差异，保存后自动刷新）。
3. **固件产物传输 SHA-256 校验展示**（`feat/transfer-checksum`）：端到端流式 SHA-256 校验完成后，队列行直接显示已校验摘要与一键复制按钮。
4. **源码符号大纲**（`feat/source-outline`）：零依赖解析 C/C++、设备树 `.dts`/`.dtsi`、Java/Kotlin、Python、JS/TS、Rust、Shell、Kconfig、Android.bp、Makefile、Markdown，路径栏按钮或 `Ctrl+Shift+O` 筛选跳转（高亮当前行所在符号，支持超长文件渲染保护）。
5. **串口全套高频增强**（`feat/serial-log-enhancements`、`feat/serial-reconnect-record`）：端口下拉框显示系统 USB 设备友好名；支持 `[HH:MM:SS.mmm]` 主机接收时间戳与自定义关键词高亮（含 BSP 预设）；支持板子重启/意外断线自动轮询重连（不丢重连首包）；支持流式实时落盘录制到本地 `.log` 文件（不受内存行数上限裁剪，重连后自动追加续录）。
6. **SSH 选择器返回上级单次往返 + 操作耗时与资源诊断**（`perf/ssh-picker-parent`、`feat/diagnostics-panel`、`chore/release-script-and-perf`）：`ls` 新增 `fallback: true` 消除返回上级多次往返；顶部诊断弹窗展示工程/标签/模型/Git 缓存、终端/串口/编译/传输/宿主会话及目录/读文件/搜索/Git 的近期与中位耗时，支持一键释放闲置工程与缓存。
7. **全量 Playwright UI 基线清零与深度审计修复**（`fix/ui-baseline-regressions`、`fix/audit-and-polish`）：逐项定位并修复全部 15 项既有 UI 回归失败（含 `.gitRepo` `content-visibility` 渲染陷阱、Git 面板指针按下延迟阻塞点击、浮窗源码收回后 Monaco 动画帧停滞等真实 Bug），随后完成一轮全仓深度审计，修复了串口重连丢首包、构建日志补读期误删、Windows 心跳文件读取竞争、Blame 切换标签卡加载、大纲回车双触发及块注释字符串边界、Windows 只读文件覆盖残留 `.part` 等 20 处边界缺陷。
8. **一键本机构建、回归与快捷方式同步脚本**（`scripts/release-local.ps1`）：串联前端构建、全量测试、Release 编译、旧版安全备份部署、双快捷方式原位更新及 SHA-256 核对。
9. **二轮全栈深度加固与高频效率优化**（`fix/backend-robustness-and-perf`、`perf/frontend-streaming-and-polish`、`feat/bsp-productivity-ergonomics`）：
   - **后端与性能**：修复传输符号链接目标目录与 Windows 云同步目录判定、控制通道提前取消丢包、Linux 非 UTF-8 文件名致 `serde_json` 崩溃、低波特率串口写入 60ms 超时截断、本地化 Git 环境（强制 `LC_MESSAGES=C`）、`receive_build_file` 保留设备名/异步写入/stderr 透传；中文/非 ASCII 内容搜索新增字节级快速剪枝提速 7–8 倍；将 1.4 MB Material Icons 拆出 `ui/app.css` 为独立 `ui/icons.css`，主样式表缩小 92%（1.56 MB → 125 KB）。
   - **前端流式性能与内存**：重构 `log-view.mjs` 消除高频日志每帧三连重绘、15 万行数组全拷贝及筛选全量重扫，支持水平滚动保留选区；`log.mjs` 完整剥离 Ninja/Soong CSI/OSC 转义码并用零 ICU 计时；修复 C/C++ 大纲对 `if (IS_ERR(...))` 误报并支持 Linux 内核两行函数写法；修复串口断开 `Channel.onmessage` 闭包泄漏、侧栏/分屏拖拽 1000Hz 同步写 `localStorage` 与无节流重绘。
   - **BSP 轻量效率**：新增编辑器 `Ctrl+G` 跳行与路径栏可点击坐标、`Alt+Z` 自动换行、`Ctrl+=`/`-`/`0` 字号缩放、`Ctrl+Tab` 切标签与 `Ctrl+W`/中键关标签；SSH/PowerShell 终端补齐 `Ctrl+Shift+C/V`、右键复制粘贴、多行粘贴确认、一键清屏与中键关会话；编译新增实时运行计时、`F8`/`Shift+F8` 步进诊断与 DTC/Soong `Android.bp` 报错识别；串口新增 RX 接收字节统计、本地 TX 回显开关与回看历史「↓ 回到底部」浮钮。

---

## 现在能用到什么程度

| 能力域 | 已经能完成的工作 | 当前边界 / 待补项 |
|---|---|---|
| 工程浏览与源码阅读 | 本地与 SSH 按层分页浏览（返回上级单次往返）、文件名/内容搜索、`path:行:列` 直达、跨工程恢复标签与光标、`Ctrl+Shift+O` 符号大纲 | 内容搜索限 4 MiB 内 UTF-8 文本，单次扫描 10 秒 / 200 条上限；完整 BSP 树半日实测待补 |
| 多仓 Git 审阅与提交 | 多仓发现与批查、两层差异与行号标记、逐仓暂存/取消暂存/提交、干净工作区切分支、单文件历史与逐行 Blame、32 MiB 共享缓存 | 已验证本机临时多仓与真实 SSH 单仓只读；真实远端多仓与远程写入仍待实测；不自动跨仓提交或推送 |
| 编译与任务跟踪 | 远端 `configs.tsv` 脚本试运行与编译、自定义命令与工程历史、后台运行与断线重连、首错与全部诊断列表跳转源码、一键停止编译进程树、一键清理已结束主机日志 | 远端真实大规模构建长时实测待补 |
| 文件传输 | 双栏批量上传/下载、文件树拖拽与资源管理器互拖、断线续传、端到端 SHA-256 校验展示与复制 | 大镜像弱网长时续传仍待实测 |
| 终端与本机串口 | 本机 PowerShell / 远端 SSH 交互终端；本机 8N1 串口实时终端、友好设备名、快捷指令、临时记事、接收时间戳、关键词高亮、掉线自动重连、流式落盘 `.log` 录制与日志导出 | 物理开发板高波特率收发与热拔插实测待做 |
| 布局与资源管控 | 场景切换、边缘拖放分屏、同源浮窗、按工程记住布局、资源/操作耗时诊断面板与一键释放闲置缓存 | 4~8 小时真实连续负载内存曲线待复测（目标：常规 ≤ 500 MiB，多工程编译 ≤ 800 MiB） |

---

## 最新自动化验证证据

| 测试集合 | 最新结果（2026-12-25） | 说明 |
|---|---|---|
| Python 单元测试 | **176 / 176 通过** | 覆盖目录分页与单次返回、文件读写、CJK 快速检索、构建停止与原子清理、配置、多仓 Git、文件历史/Blame、传输校验与只读覆写 |
| Rust 单元测试 | **67 / 67 通过** | 串行通过（含 SSH config 解析、固件下载 banner/超长/stderr、串口录制与低波特率写入重试、宿主校验、ConPTY 与 SSH 复用池） |
| Node 单元测试 | **36 / 36 通过** | 覆盖 `layout`、`diagnostic`（含 DTC/Soong）、`log`（含 CSI 剥离）、`git-cache`、`git-gutter`、`outline`（含内核两行函数）、`serial-format` |
| Playwright 全量 `tests/ui.cjs` | **548 / 548 通过（0 失败）** | 原有 15 项基线失败已全部清零，0.4 与后续三轮效率及加固能力全部纳入全量自动化回归 |

早期真实环境采样（SG368Z SSH 单仓计时、0.2.20 SSH 复用对比、0.2.17 四小时内存基线）保留在 [0.2 验收](versions/v0.2.md) 与 [0.3 试用记录](versions/v0.3.md)。

---

## 接下来按什么顺序做（0.5 实机验收 → 1.0 正式版）

| 顺序 | 目标项 | 完成后验收标准 |
|---|---|---|
| 1 | **配置远程 Git 仓库备份** | 配置 `origin` 远程后推送 `main` 与里程碑标签，形成异地备份 |
| 2 | **真实 SSH 多仓 BSP 树验收** | 在真实 Android BSP 多仓环境核对仓发现覆盖率、远程逐仓暂存/提交/切分支及诊断面板操作耗时数据 |
| 3 | **物理串口开发板验收** | 接真实 USB 转串口（CH340/CP2102/FTDI）实测 115200/1500000 波特率连续吐日志、热拔插自动重连与流式落盘 `.log` 完整性 |
| 4 | **4~8 小时真实负载内存复测** | 常规 ≤ 500 MiB，多工程+编译 ≤ 800 MiB，无持续泄漏；完成后即可锁定 `v1.0.0` 正式版标签 |
