> 历史讨论稿。默认布局、选型和排期已撤回。请以《栈间 · 产品与交互设计依据》为准。

# 栈间第一版产品决策与竞品研究

2026-12-18 · 立项建议 · Windows 客户端 / Linux 编译机 / 本机开发板

**建议进入第一版制作。栈间是一款面向 Android BSP 工程师的独立开发工作台。它首先要让你在远程编译机、多个源码目录和手边的开发板之间切换时，始终知道在编哪一版、刚才改了什么、现在连着哪块板。**

## 01　第一版值得每天打开的理由

一天里最值得解决的是这几分钟。你启动一次很慢的编译，去另一个工程看驱动。过了一会，编译失败了。现在要找回那个终端，往上翻过几千行输出，复制路径，换回正确目录，再等 Git 列出改动。每一步都有工具能做，连起来却要求人记住所有对应关系。

**栈间把“一次编译”保留成可以随时回去的记录。** 你可以关掉眼前的日志，继续读另一个工程。出错后点一下看原始上下文，再点一下到对应源码。旁边可以直接查看这个仓的差异。按一次返回，刚才读到的代码、光标、滚动位置和串口都还在。整个过程无需复制路径，也不用等所有仓扫完。

### 用上次原型里的两个工程演一遍

以下为设计示例，工程名沿用样稿，端口、命令和路径均为示意。

| 时刻 | 屏幕上看到的内容 | 栈间必须保证的事情 |
|---|---|---|
| 09:00 | 在 RK3576 启动 kernel 编译，日志占满主区 | 记录主机、工作树、启动目录、目标、命令、时间、任务 ID 和日志位置。能取到时附相关仓提交号和脏状态 |
| 09:02 | 切回 SG368Z 阅读 camera.c，顶栏保留「RK3576 · kernel · 运行中」 | 仅切换视图。COM3 仍标 SG368Z，窗口焦点仍在源码 |
| 09:07 | 「RK3576 · 失败 · 查看错误」 | 不自动切屏。展开第一条可定位诊断，显示前后文、退出码和完整日志入口。识别失败就打开原文 |
| 09:08 | 点 drivers/media/camera.c:218，查看当前仓差异 | 先按任务的主机、目录和编译子目录解析路径。同名候选让用户选。文件变过时标「当前内容」，不用当前行冒充当时源码 |
| 09:09 | 看完差异，按返回恢复 SG368Z | 不切串口、不向终端写命令、不丢未保存草稿。再次打开失败任务仍能回到刚才的日志行 |

**一次编译记录不等于源码快照。** 提交号覆盖不了未提交修改，成功编译也不能证明设备运行了这次产物。先允许手动把某段串口日志关联到任务，标明“用户关联”。以后有可靠的产物标识与设备版本，再做自动匹配。这是栈间向板级调试扩展的起点。

### 产品取舍

- **保留上次确定的 C 方向。** 独立综合工作台。第一批用户就是在 Windows 用 SSH 读 Linux 大工程、同时接本地板子的开发者。先让编译、查改动和看串口这段日常工作可以留在栈间。重构、复杂调试和提交发布仍可回原工具。
- **让工程组织工作，让任务跨工程常驻。** 工程记主机、根目录、文件和布局。任务有独立生命周期。串口跟物理设备走。文件树位置、交互 Shell 的当前目录、任务起始目录各自独立。
- **开屏直接回到上次读的位置。** 沿用 0.8 阅读布局。已有研究记录在 1440 × 900 下，0.7 默认代码框宽 724 像素，0.8 为 1181 像素，约占窗口 82%。这来自项目 docs/research/product.md，两版默认分屏和字号不同，仅用于说明空间分配。首版只保留一排工程与任务入口，侧栏可折叠。终端或串口能独占主区，也能和源码并排。窄屏优先单区。浅色深色跟随系统，字号可调。
- **第一版允许功能少，不能误导用户。** 未查完不能报干净，未确认存活不能报运行中，丢了日志必须标缺口，设备身份不明不能自动续发。AI 不参与判定这些状态。

## 02　哪些产品真正改变了设计

比较依据为官方文档、开源实现与项目现有实验。下表右栏为产品判断。未逐一安装所有竞品，未做不同厂商的速度排名。

| 关键问题 | 一手证据 | 栈间的决定 |
|---|---|---|
| 为什么还需要独立产品 | [VS Code Tasks](https://code.visualstudio.com/docs/debugtest/tasks) 已能解析诊断，[终端](https://code.visualstudio.com/docs/terminal/advanced)支持会话恢复，[MobaXterm](https://mobaxterm.mobatek.net/features.html)集成 SSH 文件浏览和串口 | 把这些当现有基线。独立产品的投资理由是把另一个工程的报错、对应仓的修改和本机板子同时交代清楚。若试用仍需反复手找路径，优先修这一步 |
| 读代码时如何少切页 | [Zed Multibuffer](https://zed.dev/docs/multibuffers)可把散落片段放进同一视图，[工作区源码](https://github.com/zed-industries/zed/blob/main/crates/workspace/src/workspace.rs)保留导航与序列化状态，[JetBrains](https://www.jetbrains.com/help/idea/navigating-through-the-source-code.html)提供位置导航 | 首先做可连续读的诊断片段和差异，每段显示仓与路径。提供“回到中断前”，把整次跨工程查看作为一次返回操作。多文件直接改写后置 |
| 工作区如何不拥挤 | [Wave](https://docs.waveterm.dev/)让终端与预览共处，[ShellController](https://github.com/wavetermdev/waveterm/blob/main/pkg/blockcontroller/shellcontroller.go)显式管理进程停止与退出 | 学可组合视图。用户关闭面板只隐藏，结束会话是独立动作。先做单区和双区。弹窗复用同一会话和输入焦点通过验证后再加 |
| 怎样避免在长终端里翻找 | [Warp Blocks](https://docs.warp.dev/terminal/blocks/)按命令组织输出，[SSH](https://docs.warp.dev/terminal/warpify/ssh/)需要适配远端环境。[Zed Tasks](https://zed.dev/docs/tasks)与 [JetBrains Services](https://www.jetbrains.com/help/idea/services-tool-window.html)展示运行任务的组织方式 | 仅对用户从“开始编译”发起的任务承诺记录、退出码和回看。普通 SSH 保留终端语义。用户可以把常用命令存成配置，执行前看清主机和目录 |
| 怎样让大工程早点可用 | [Zed Remote](https://zed.dev/docs/remote-development)用本地 UI 和远端服务，[JetBrains Gateway](https://www.jetbrains.com/help/idea/remote-development-overview.html)连接远程 IDE 后端 | 计算放在源码所在主机。首版先用系统 SSH 和已有工具，避免强制部署完整索引服务。实测握手占主导再复用连接。远端允许安装且需要语义分析时再试常驻服务 |
| SSH 掉线意味着什么 | [WezTerm](https://wezterm.org/multiplexing.html)区分连接与多路复用会话。项目已有独立远端任务脚本 | 普通终端断线明确提示。独立任务重连后先查原 ID，不自动重跑。服务器清理进程或记录丢失时显示未知，附最后确认时间 |
| Android 构建有何特殊之处 | [AOSP 构建说明](https://source.android.com/docs/setup/build/building)与 [envsetup.sh](https://android.googlesource.com/platform/build/+/refs/heads/main/envsetup.sh)涉及环境初始化和目标选择 | 工程保存厂商脚本或在同一 Shell 中完成初始化、选目标和执行。新任务不会天然继承另一个终端的环境。允许在原终端手动执行，并区分记录能力 |
| 怎样让串口适合板级开发 | [tio](https://github.com/tio/tio)提供重连与拓扑标识，[Serial Studio](https://github.com/Serial-Studio/Serial-Studio)擅长帧数据与仪表盘 | 先做端口、波特率、换行、收发、时间戳、查找和导出。暂停只停跟随。端口号复用时重新确认设备。曲线等结构化数据需求出现再做 |
| 能否统一看各种日志 | [lnav](https://lnav.org/features)支持按时间浏览多份日志，[Logcat 源码](https://android.googlesource.com/platform/system/logging/+/refs/heads/main/logcat/logcat.cpp)提供格式与过滤选项 | 统一查找和标记，保留来源与原始内容。板端开机秒数、Windows 接收时间和服务器时间分列。第二阶段按启动标记并排对比两次启动，避免仅靠时间先后断言因果 |
| 文件管理做到哪 | [WinSCP Commander](https://winscp.net/eng/docs/ui_commander)方便双栏传输，[Yazi](https://github.com/sxyazi/yazi)提供异步预览 | 读代码默认树形按需展开、预览、收藏目录、复制路径和在此开终端。等拿镜像成为高频动作再增加传输队列和双栏 |
| 怎么找到文件和命令 | [Everything](https://www.voidtools.com/support/everything/)重名称，[ripgrep](https://github.com/BurntSushi/ripgrep)按规则筛选内容，[Sublime Text](https://www.sublimetext.com/)和 [Raycast](https://www.raycast.com/)提供快速动作入口 | 同一入口区分文件名、内容和命令。标明当前主机、范围、忽略项和截断。远端缺 rg 时回退到 Git 已跟踪范围并说明。默认避开 .repo 和 out，可显式搜索产物。终端保留 Shell 快捷键 |
| AI 什么时候有用 | [Cursor 2.0](https://cursor.com/blog/2-0)强调审查变更，[Claude Code](https://code.claude.com/docs/en/permissions)区分操作权限，[Kiro Specs](https://kiro.dev/docs/specs/)组织需求与实施 | 先允许复制选中的错误上下文、版本和差异，预览删减。Kiro 的方法用在项目文档。等资料可追溯后试“这次编译与上次成功时有何差异”，引用原日志行与文件。默认不外发，读、发送、修改、执行分别授权。首版不常驻聊天栏 |

## 03　多仓库改动怎样做到先可用、再查全

**首版打开 Git 时，开发者先看到正在读的驱动改过哪里，再看到配套的设备树和配置文件有没有一起改。** 当前仓的差异应该可以立刻点开，后台结果陆续出现时保留当前选中项和滚动位置。

### 为什么还要做一层聚合

- [Android Repo 的 list 源码](https://gerrit.googlesource.com/git-repo/+/refs/heads/main/subcmds/list.py)显示，`repo list -p` 默认列出当前筛选组内已检出的项目路径。建议把范围写成“已检出的 Repo 项目”，允许手动补充厂商独立 Git 仓。清单之外的散落文件、未检出项目和已提交但未推送的提交均需另行处理。
- [Repo 的 status 源码](https://gerrit.googlesource.com/git-repo/+/refs/heads/main/subcmds/status.py)已经支持 `-j` 并行查询，所查主线代码仍指定 `ordered=True`。排在前面的慢仓可能挡住后面的结果。栈间应优先调度当前文件所属仓、最近修改仓，在源码所在机器上限制并发，完成一个就展示一个。断线后旧结果标明时间，失败可单仓重试。
- [Zed Project Diff](https://zed.dev/docs/git)适合连续审阅改动，[LazyGit](https://github.com/jesseduffield/lazygit#stage-hunks-or-individual-lines)展示如何从文件聚焦到差异块、区分已暂存和未暂存，[GitUI](https://github.com/gitui-org/gitui)强调异步 Git 操作。建议第一版只借鉴选择、预览、键盘跳转和后台刷新。跨仓写操作、逐行暂存与改写历史留到后续。

### 一个容易漏掉真实改动的反例

在本地 Git 2.49.0.windows.1 临时仓实测。先提交内容为 A 的 `camera.c`，改成 B 后暂存，再把磁盘上的内容改回 A，并新建 `new/board one.dts`。

| 检查 | 实测结果 | 产品含义 |
|---|---|---|
| `git diff HEAD` | 空 | 仅靠这一项会漏掉准备提交的 B |
| `git diff --cached` 和 `git diff` | 分别显示 A → B、B → A | 同一文件计一次，允许看两个方向 |
| `git status --porcelain=v2 -z -uno` | 仅有 `MM camera.c`，此处省略元数据 | 快扫阶段只可称“已跟踪文件已查” |
| 上一命令换成 `-unormal`、`-uall` | 分别另见 `new/`、`new/board one.dts` | 目录计数不能当文件总数 |

依据为 [Git status](https://git-scm.com/docs/git-status) 和 [Git diff](https://git-scm.com/docs/git-diff)。后台可采用 `git --no-optional-locks status --porcelain=v2 -z -unormal`，按需展开未跟踪目录。若实测很慢再引入分阶段扫描，避免每个仓默认跑两遍。按 NUL 分隔解析，单独处理重命名、冲突、未跟踪和二进制文件。

**验收建议**　模拟一个慢仓、一个失败仓和一个含上述改动的仓。慢仓完成前应能打开改动仓的两份差异。界面明确“已查 1/3，失败 1，检查中 1”，绝不能显示“全部干净”。再用真实 BSP 工程分别记录首份可读差异耗时、全部查询耗时和编译期间的额外负载，与同机 `repo status -j` 和逐仓 Git 结果对照。上述本地小实验只验证 Git 语义，尚未验证远程性能。

### 本机调度实验

复跑项目 docs/research/zj-bench.cjs。Windows、Node 24.19.0、Git 2.49.0.windows.1，8 个临时仓，每仓 256 个已跟踪文件，其中 1 个已改，另新增 1 个未跟踪文件。轮换配置顺序，预热 1 轮，统计后续 7 轮中位数。计时从调度到 Git 子进程返回，未计 SSH、差异读取或绘制。

| 每次并行仓数 | 未跟踪项 | 首个仓返回 | 全部返回 | 返回记录 |
|---:|---|---:|---:|---:|
| 1 | normal | 127 ms | 934 ms | 16 |
| 2 | normal | 141 ms | 523 ms | 16 |
| 4 | normal | 164 ms | 327 ms | 16 |
| 2 | no | 139 ms | 515 ms | 8 |

本机把并发从 1 提到 4，总时间缩短约 65%，首个仓反而晚了约 29%。这个小样本里略过新文件只省 8 ms，却少了一半记录。**第一版先发当前仓查询，其余仓从低并发开始，按完成顺序追加。** 优先级策略本身尚待实测。服务端避免每仓单独 SSH 握手，比较同一连接分批返回结果的成本。历史查询和点开的差异排在后台遍历前。切工程或取消后，按主机、根目录、仓路径和查询代次丢弃过期响应。

## 04　沿用什么，必须改什么

**沿用 Electron 和现有 JS 模块，优先给跨进程消息与任务状态补 TypeScript 类型。** 当前项目 package.json 已接入 xterm.js 和 serialport。先在受支持版本上跑通真实工作，换框架不能直接消除远端 Git 等待。

| 路线 | 证据与判断 | 什么时候改变决定 |
|---|---|---|
| [Electron](https://www.electronjs.org/docs/latest/tutorial/process-model) | 保留现有桌面代码。窗口负责展示，会话和任务由窗口之外的服务持有。主进程只做协调，重解析与高频输出分批处理 | [官方时间表](https://releases.electronjs.org/schedule)列出草稿 41.0.3 所属的 41 系列在 2026-08-24 结束支持。第一步在受支持稳定版上验证打包、[原生模块](https://www.electronjs.org/docs/latest/tutorial/using-native-node-modules)、中文输入、缩放与串口 |
| [Tauri 2](https://v2.tauri.app/reference/webview-versions/) | Windows 用 WebView2，能保留网页 UI。Node 服务需迁移或独立部署 | 若冷启动、安装体积或全进程内存实测影响日常使用，再以同一界面和日志对照 |
| [GPUI](https://gpui.rs/docs/reference/versioning/) / [Floem](https://github.com/lapce/floem) | Rust 原生方向。GPUI 官方说明 1.0 前可能有破坏性变化。Floem 值得研究局部响应。两者都增加现有网页编辑和终端组件的迁移工作 | 先排除数据传输与列表渲染问题。若仍受绘制限制，再验证中文输入、多窗口、选择复制与终端 |
| [Qt Serial Port](https://doc.qt.io/qt-6/qtserialport-index.html) | 有专门串口组件，需重做大量客户端工作，并核对[模块许可](https://doc.qt.io/qt-6/licensing.html) | 当设备仪器能力成为产品主体时重新评估 |

### 复用边界

- 编辑器优先试 [Monaco](https://github.com/microsoft/monaco-editor)，MIT 许可，适合先验证源码与差异。它不自带完整 VS Code 插件运行环境。若加载和内存成本过高，用 [CodeMirror](https://codemirror.net/) 做同文件对照。首版不承诺补全、语义跳转和大型重构。
- 保留 xterm.js 与 serialport。依据 [xterm.js 流控说明](https://xtermjs.org/docs/guides/flowcontrol/)，持续输出必须限制绘制队列。磁盘日志与屏幕分离，按字节偏移补读，流式解码跨块中文，屏幕只保留有限行。设备无法减速时须记录溢出。按 [Electron 安全建议](https://www.electronjs.org/docs/latest/tutorial/security)限制窗口能力，将远端内容按文本展示。
- [Zed 工作区](https://github.com/zed-industries/zed/blob/main/crates/workspace/Cargo.toml)标 GPL-3.0-or-later，[Wave](https://github.com/wavetermdev/waveterm/blob/main/LICENSE)标 Apache-2.0，[LazyGit](https://github.com/jesseduffield/lazygit/blob/master/LICENSE)标 MIT。[Warp 默认分支说明](https://github.com/warpdotdev/warp/blob/master/README.md#license)将 warpui_core 和 warpui 标为 MIT，其余为 AGPL v3，旧 main 分支的说明不同。[Cursor](https://cursor.com/terms-of-service)仅做交互参考。首版独立实现工作流，不移植这些产品源码。打包前按实际版本核对组件、传递依赖、字体和图标的许可与声明。

### 现有草稿的四个开工检查

| 位置 | 本次证据 | 第一版处理 |
|---|---|---|
| src/main/lib/remote.test.cjs 第 44 行 | 原始测试因正则缺结束符无法加载。在独立副本修正该表达式后 8 项通过，含模拟 SSH | 先修测试基线。模拟通过不能代表已连上服务器 |
| src/main/lib/remote.cjs 的 poll | 复跑 docs/research/check-boundaries.cjs。积压 524288 字节时首标记完整，多 1 字节就缺首字节，1 MiB 时跳过前半。远端文件仍在。模拟缺少退出记录时返回 running | 区分看尾部和完整读取。记录缺口并允许补读。用心跳或进程证据确认存活，未确认时显示未知。退出后等日志补齐再标完整 |
| 同模块 gitDiff | 默认相对 HEAD。上面的 MM 反例实测合并差异为 0 字节，两层差异各 121 字节 | 按索引与工作树分别请求。未跟踪显示内容预览，冲突标类型，不能把空输出等同无变化 |
| 同模块 writeFile | 静态检查发现同目录临时文件替换，没有旧版本比对和原权限复制。可能覆盖并发修改、替换符号链接或改变脚本权限 | 第一轮先只读。首版争取开放普通 UTF-8 文件手动保存。写前核对版本、保留权限和换行、冲突时保留草稿并给对比。链接和无法保障元数据的文件保持只读。未经验证不默认启用 |

## 05　制作顺序和试用标准

**第一轮只演示从编译失败回到原工作。** 用真实 Windows 客户端和 Linux 测试目录，启动一条可控的失败任务，切工程，点诊断，查看正确文件，返回原位。再断开连接并恢复。过程中不触碰生产构建，不依赖 AI。先证明跨工程关联可靠，再扩展更多面板。

| 顺序 | 交付内容 | 如何判定可用 |
|---|---|---|
| 1 · 编译与阅读 | 真实 SSH、按需目录、文件名和内容搜索、行号高亮、全屏终端、任务日志与返回 | 两工程含同名文件。切换十次不串工程，错误到正确行最多两次点击，一次返回。1 MiB 以上日志开头、中间、末尾都可查。断线重连不重复启动 |
| 2 · 改动与历史 | 当前仓优先、可选 Repo 聚合、手动刷新、取消重试、两层差异、近期提交与涉及文件 | 慢仓不挡快仓，失败仓可单独重试。覆盖新文件、重命名、冲突和 MM。按相同范围与服务器 Git 逐仓核对，缺一仓就不能报全局干净 |
| 3 · 板端与编辑 | 本机串口与源码并排，暂停跟随、搜索导出、目标确认。普通文本保存按前述条件开放 | SSH 断开后串口仍收发。十万行构建回放同时输入有序串口样本，核对归档序号。切工程不换板、拔插不误发。另一个编辑器改文件时能阻止盲写 |
| 4 · 实际试用 | 选日常 BSP 工程连续工作半天，对照平时的 VS Code 和 MobaXterm 组合 | 记录找回失败任务到打开正确代码的时间、手动复制路径次数、首次可读差异和全部扫描耗时、额外工具切换及原因 |

**建议试用门槛**　同一人、同一工程、相近负载，交替完成至少 5 组可复现故障。目标是无需手抄路径，定位时间中位数减少三分之一，且无错误主机写入、错误设备发送、漏报为干净、无提示日志缺失。以上均为建议目标，尚无实机成绩。单独记录 SSH 建连、服务器执行、传输和界面绘制，避免把网络时间算成界面卡顿。

如果仍频繁切回旧工具，按具体原因排下一版。常为改一两行离开，就补安全编辑。常为找镜像离开，就补产物定位与传输。常为判断驱动变化离开，就优先做两次启动日志对照。AI、任意分屏、全套 Git 写操作、ADB 刷写与板级工具箱均等真实需求验证后再排。

**最终判断**　第一版可以简陋，但必须让人放心地离开正在编译的工程，并且随时能回来。这个目标可以从现有草稿开工，下一次评审应当直接看真实任务和真实差异。
