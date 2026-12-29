# Workbench · Android BSP 开发工作台

**Windows x64 本机试用版 0.3.1**　[使用指南](docs/guide.md) · [进展与待办](docs/progress.md) · [路线图](docs/roadmap.md) · [0.3 Git 试用记录](docs/versions/v0.3.md)

在 Windows 上浏览和编辑本地或 SSH 工程的源码，查看 Git 差异、运行终端、托管本机烧录工具、收发串口文本。

## 开始使用

- **启动**　双击根目录的「打开工作台」或任务栏上的同名固定项。两者都启动 `dist\v0.3.1-dock\Workbench.exe`。
- **烧录**　点击“烧录”进入工具区，用 `＋` 登记本机 QFIL、RKDevTool 等 EXE。标签只切换视图，点击“启动”或右键选择“启动工具”才打开程序。原版工具可内嵌或使用独立窗口。详见[使用说明](docs/guide.md#管理本机烧录工具)。
- **切换工程**　点顶部工程名，浏览当前工程的上一级目录。点文件夹行的任意位置进入该目录，点 `..` 返回上一级。也可以粘贴路径，按回车浏览。点“确定”打开路径框中的目录。
- **编译**　打开远程工程，点“编译”选择配置和目标。工作台读取登记表，从对应配置目录启动 `./build.sh`。可先点“试运行”核对步骤；运行中可通过工具栏或配置区的「停止」按钮安全中止后台构建进程树；支持全部报错/警告列表跳源码、按工程记住自定义命令历史，以及一键清理已结束的主机构建日志。[查看使用说明](docs/guide.md#用远程脚本编译)
- **传输**　可在工作台和 Windows 资源管理器之间拖动文件，或点“传输”打开双栏批量上传、下载。断线后重试可续传；传输完成自动展示端到端已验证的 SHA-256 摘要并支持一键复制。[查看传输说明](docs/guide.md#在本机和远程之间传输文件)
- **阅读与诊断**　路径栏右侧提供「源码符号大纲」（`Ctrl+Shift+O`，支持 C/C++、DTS、Python、Rust 等）、「文件提交历史」和「Git Blame 逐行归责」；顶部提供「资源与会话状态诊断」弹窗，可查看工程/模型/Git 缓存及目录/读文件/搜索/Git 操作耗时，并一键释放闲置缓存。
- **串口与分屏**　串口支持 USB 设备友好名显示、实时终端、快捷指令、临时记事、接收时间戳、自定义关键词高亮（含 BSP 预设）、掉线自动重连以及流式实时落盘 `.log` 录制。左侧“终端”打开大工作区，右侧“终端”在源码旁展开或收起，两处共用当前工程的会话。拖动文件、Git 或终端时，色块预览停靠范围，拖到边缘分屏、中央合并，标签栏竖线指示插入位置。详见[分屏操作](docs/guide.md#把串口和终端放到源码右侧)。
- **解压试用包**　直接打开包内的 `Workbench.exe`。试用版未签名。Windows 需要 WebView2 Runtime，PATH 中需要 Python 3.9+ 和 Git。远程开发另需系统 OpenSSH，Linux 端需 Python 3、Git 和 Bash。只读状态查询需要 Git 2.15 或更高版本。
- **从源码启动**　仅克隆仓库时，按下方[开发与验证](#开发与验证)构建。

按 `Ctrl+O` 打开本地或 SSH 工程。用 `Ctrl+P` 搜文件名或内容，已知路径时粘贴 `src/main.c:42:5` 并按 `Alt+Enter`。用 `Ctrl+S` 保存，`Ctrl+G` 跳转行号，`Alt+Z` 切换自动换行，`Ctrl+=`/`-`/`0` 缩放字号，`Ctrl+W` 关闭标签，`Ctrl+Shift+O` 查看源码符号大纲，`Ctrl+Shift+F` 找回上次搜索，`F8`/`Shift+F8` 步进编译报错。

**本机体验更新**　右上角可切换高对比度黑色与清冽雾灰。重启会恢复上次工程、侧栏、源码标签顺序和光标位置。优先重读当前文件，选择其他标签时再读取相应文件。SSH 连接失败时可在启动页直接重试。

**检查和提交 Git 改动**　打开 SSH 工程后，工作台在后台查询分支、当前仓库历史和改动。点侧栏 Git，点文件看差异，点 `+` 暂存或 `−` 取消暂存。填写说明后点提交或按 `Ctrl+Enter`，只提交当前仓库的暂存内容。下方历史每页 40 条，可拖动调整高度。点分支名可以搜索和切换本地分支。用“全部仓库”按改动、失败或已暂存筛选。详见[操作指南](docs/guide.md#核对-git-改动)和[查询范围与重试](docs/git.md#进度与重试)。

**使用前请留意**　先在测试工作树试用。草稿仅在当前进程中保留，退出前请保存。提交包含该仓已暂存的所有内容，包括在终端暂存的内容。不会自动推送。切换分支要求目标仓库干净。完整 BSP 树半日工作、弱网长时运行和物理串口仍待验证。

## 按任务查文档

| 想了解什么 | 从这里开始 |
|---|---|
| 连接 SSH、切换工程、分屏、终端和串口 | [使用指南](docs/guide.md) |
| 已有能力、性能实测、当前问题与下一步 | [当前进展](docs/progress.md) · [版本路线图](docs/roadmap.md) |
| 最初的工作痛点和验收标准 | [产品愿景](docs/vision.md) · [需求与验收](docs/requirements.md) |
| 各阶段的验证范围 | [0.1 基础工作台](docs/versions/v0.1.md) · [0.2 源码阅读](docs/versions/v0.2.md) · [0.3 多仓 Git 试用](docs/versions/v0.3.md) |
| 代码结构、界面行为与 Git 查询 | [系统架构](docs/architecture.md) · [界面规范](docs/design-system.md) · [Git 实现与验证](docs/git.md) |
| 为什么这样设计、旧方案和调研在哪里 | [决策与历史资料](docs/decisions/README.md) |

## 开发与验证

使用 Windows x64、Rust stable MSVC、Node.js 22+ 和 Python 3.11。Visual Studio 或 Build Tools 需安装“使用 C++ 的桌面开发”工作负载，包含 MSVC 链接器和 Windows SDK。构建会把 [web](web/app.ts) 打包到 `ui/`，由 [Tauri 宿主](src/main.rs) 加载。[执行脚本](src/host.py) 随程序内嵌。

```powershell
npm ci
npm run build
.\target\debug\workbench.exe
```

从仓库根目录运行回归。浏览器测试需要本机 Chrome，且 Node 能解析 `playwright-core`。它使用模拟的 Tauri 接口。Rust 构建和测试在缓存齐全时可附加 `--offline`。

```powershell
python scripts/bundle-host.py --check
npm run ui
python -m unittest discover tests -v
cargo test --locked --features custom-protocol -- --test-threads=1
node --test --test-concurrency=4 tests/ui/*.test.cjs tests/layout.mjs tests/diagnostic.mjs tests/log.mjs tests/git-cache.mjs tests/git-gutter.mjs tests/outline.mjs tests/serial-format.mjs
```

文件树和标签使用 [Material Icon Theme](https://github.com/material-extensions/vscode-material-icon-theme) 的图标。构建时内嵌 SVG，常见 BSP 文件名与目录映射见 [file-icons.mjs](web/file-icons.mjs)。发布时将 `ui/Material-Icon-Theme-LICENSE.txt` 与字体许可一同放入程序目录。

界面使用小米 [MiSans](https://hyperos.mi.com/font/zh/download/) 原版 Regular 和 Medium。编辑器与终端分别使用 [Maple Mono CN 和 Maple Mono NF CN](https://github.com/subframe7536/maple-font/releases/tag/v7.9)，编译和串口日志使用 [Sarasa Mono SC](https://github.com/be5invis/Sarasa-Gothic/releases/tag/v1.0.44)。字体以 WOFF2 格式内置，运行时无需联网或安装系统字体。发布时附上 `ui/Font-Licenses.txt`。

### Git 工作流与版本管理

- `main` 保持稳定可构建；新功能、缺陷修复和较大重构从 `main` 拉出短分支（`feat/*`、`fix/*`、`refactor/*`、`docs/*`），验证通过后合并回 `main` 并清理旧分支。
- 按可独立验证的改动小步提交，使用 `<type>: <摘要>` 格式；不要把多天的大改动长期留在未提交工作区。
- 仅在阶段性验证完成或发包时打 `vX.Y.Z` 附注标签。配置远程仓库后及时同步分支和标签。详见 [项目协作要求](AGENTS.md#git-工作流与提交规范)。

### 每次修改都要更新快捷方式

**每轮修改完成后，交付前必须原位更新项目根目录和 Windows 任务栏的两个「打开工作台」快捷方式。** 即使只改文档、版本号不变或程序路径不变，也要保存两个快捷方式，再重新读取目标并核对程序 SHA-256。具体路径见 [项目协作要求](AGENTS.md)。

影响程序的改动需先构建、验证并更新本机程序。仅修改文档时沿用最新已验证的构建即可。

### 发布和更新本机入口

1. 核对 Cargo、npm 清单和锁文件、Tauri 窗口标题、欢迎页及说明中的版本。在一致的源码上执行 `npm run ui` 和 `cargo build --release --locked --features custom-protocol`。
2. 完成自动化和桌面回归，把程序、[使用指南](docs/guide.md)（包内命名为 `README.md`）和第三方声明放入新的版本目录。核对压缩包、版本和标签，记录测试环境及待验收项。保留已发布的历史目录。
3. 更新本机程序前备份旧文件。可直接运行一键脚本 `.\scripts\release-local.ps1` 自动完成前端构建、轻量校验（`bundle-host.py --check` + 快速 Node 单元测试）、Release 编译、旧版备份、更新 `dist\v0.3.1-dock\Workbench.exe`、同步使用指南与第三方声明，并原位更新与核对根目录和任务栏两个「打开工作台」快捷方式及 SHA-256。正式发版或大重构收尾需要全量回归（Python + Node + Rust + Playwright）时附加 `-FullTests` 参数。已打开的工作台需要重新启动才会加载新版。

历次发布时的说明可通过 Git 标签查阅，例如 `git show v0.2.20:README.md`。
