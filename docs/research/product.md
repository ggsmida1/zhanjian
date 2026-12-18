# 栈间的 15 项设计取舍

2026-12-17 · [方向与首版](../direction.md) · [技术与许可](stack.md) · [先前的编辑器调研](editors.md) · [嵌入式工具调研](embedded.md)

参考产品用来回答具体设计问题。链接指向产品文档或上游仓库，最后两列是对栈间的建议。未对竞品执行同机横评，不据此判断谁最快。这里的“首版”指首个可供本人日常试用的 Windows 桌面版。

## 1. 打开工程后，先看到什么

|领域|一手资料与可借鉴之处|首版决定|有条件再做|
|---|---|---|---|
|视觉|[Zed](https://zed.dev/features) 的代码视图、[Sublime Text](https://www.sublimetext.com/) 的文件快跳和分屏|代码占主体，单行主工具栏，路径可复制。默认浅色试用，深色同等支持，字号独立可调|混合主题由长时间阅读反馈决定|
|工作空间|[Wave](https://docs.waveterm.dev/) 把终端和预览放在一起，[Zed](https://zed.dev/docs/multibuffers) 能聚合多个文件片段|阅读、调试、编译三种状态。每工程分别记住布局，终端可收回。只允许一个面板拥有键盘输入|确认有三窗同时工作的高频场景后再加任意嵌套布局|
|代码|[Zed 多文件视图](https://zed.dev/docs/multibuffers)、[Cursor 变更审阅](https://cursor.com/blog/2-0)、[JetBrains 导航](https://www.jetbrains.com/help/idea/navigating-through-the-source-code.html)|先做跳行、返回、同名文件路径、搜索命中上下文和只读差异。先复用编辑控件|可控保存后再做多文件编辑。编译数据库就绪后试语义导航|
|命令|[Raycast](https://www.raycast.com/) 的动作入口和 [Sublime](https://www.sublimetext.com/) 的快速导航|命令、文件、会话共用搜索入口，分组显示目标主机。相同动作复用菜单和快捷键|低频操作收进面板。输入焦点在终端时优先保留 Shell 快捷键|
|项目管理|[Kiro Specs](https://kiro.dev/docs/specs/) 把需求、设计、实施分开，[JetBrains Services](https://www.jetbrains.com/help/idea/services-tool-window.html) 集中呈现运行配置|用 Markdown 维护栈间自己的决策。产品内工作空间只存主机、根目录、最近文件、布局、设备关联和任务引用|先不开发看板、规格编辑器和团队协作系统|

### 同尺寸评审

2026-12-17 Chrome 原型测量，读取编辑内容容器边界。0.7 默认分屏，0.8 默认阅读；这衡量的是首次进入时的空间分配。两个版本均可进一步切换布局。

|窗口|0.7 内容框|0.8 内容框|变化|
|---|---:|---:|---|
|1440 × 900|724 × 688|1181 × 776|宽度占比约 50% → 82%，内容框面积增加约 84%|
|982 × 520|458 × 308|798 × 396|窄桌面保留约 81% 宽度|
|390 × 900|390 × 364|390 × 716|主要来自收起终端|

桌面正文起点从 182px 移至 100px，字号由 14px 改为 16px，不能把面积增幅当作可读代码量增幅。复评用相同字号、同一份含长路径和长行的实际文件，数完整代码行、水平滚动和回原位操作次数。右侧文件栏、浅色默认、16px 都属于候选偏好。此前原型 A/B/C 和产品定位 A/B/C 是两套问题；用户选择的是综合工作台，不等于指定 Git 审查布局。

## 2. 终端、设备与任务可以各自活多久

|领域|一手资料与可借鉴之处|首版决定|有条件再做|
|---|---|---|---|
|SSH|[MobaXterm](https://mobaxterm.mobatek.net/features.html) 会话和文件浏览、[Warp Blocks](https://docs.warp.dev/terminal/blocks/) 命令输出分组、[WezTerm](https://wezterm.org/multiplexing.html) 的多路复用|服务器别名、完整终端、工作目录打开 Shell、全屏与分屏。显式启动的构建才分组，普通交互保留原始终端行为|有可靠 Shell 集成再跟随 cd；不要从提示符猜路径。独立窗口只换视图，不能重开连接|
|串口|[tio](https://github.com/tio/tio) 断线等待和设备 ID，[Serial Studio](https://github.com/serial-studio/Serial-Studio) 结构化遥测，[Moba](https://mobaxterm.mobatek.net/features.html) 串口会话|收发、换行、时间戳、过滤、标记、日志导出。切工程不换设备，重连身份不明确就让人选择，不补发旧指令|自定义帧、曲线、仪表盘等到出现连续结构化数据再加|
|日志|[lnav](https://lnav.org/features) 按时间聚合；[Logcat](https://developer.android.com/studio/debug/logcat) 支持过滤与并排|串口保留原始字节或原日志，主机接收时间与设备启动时间分列，暂停滚动仍接收。记录丢弃量和原因|两次开机日志按启动标记对齐。无校准时并排，禁止按不同时间基直接推断因果|
|编译|[Warp](https://docs.warp.dev/terminal/blocks/)、[JetBrains Services](https://www.jetbrains.com/help/idea/services-tool-window.html)、[tmux](https://github.com/tmux/tmux/wiki/Getting-Started)|任务记录绑定主机、目录、目标、命令摘要和日志偏移。启动不抢焦点，跨工程定位首条可解析错误，可返回。保留原始日志|服务器允许时复用持久会话；断网存活要单独验收。并行构建中最早报错未必是根因|
|Android|[AOSP 构建](https://source.android.com/docs/setup/build/building) 需要建立目标环境，[Repo](https://source.android.com/docs/setup/reference/repo) 管多个项目|使用工程已有脚本或显式配置，展示目标和产物路径；不替用户猜 lunch 目标或硬编码厂商目录|先比较启动日志和产物，再做 DTS 引用、Kconfig、ADB、分区与烧录。刷写单独评审|

**关键区别。** 文件栏当前路径、Shell 的当前路径、构建启动目录是三个值。打开新目录不往现有 Shell 注入 cd。编译可能需要 source、lunch 与脚本在同一 Shell 内执行，不能把已有交互环境假定为新任务环境。任务详情应显示实验运行所用的目标和目录。用户明确启动才运行脚本。

## 3. Android 大树上哪些操作最值得加速

|领域|一手资料与可借鉴之处|首版决定|有条件再做|
|---|---|---|---|
|远程开发|[Zed Remote](https://zed.dev/docs/remote-development) 与 [JetBrains Gateway](https://www.jetbrains.com/help/idea/remote-development-overview.html) 将部分重活放在源码主机|本地渲染和串口，远端跑 Git、搜索和编译。先验证系统 SSH 和已有远端工具，显示缺项|握手反复成为主要耗时后试长连接；需要增量索引和语义服务且允许安装，再引入远端常驻组件|
|文件|[WinSCP](https://winscp.net/eng/docs/ui_commander) 双栏传输、[Yazi](https://github.com/sxyazi/yazi) 预览|树按需展开、收藏、预览、复制路径和目录开终端；不在打开工程时递归枚举|先加单文件可靠传输，再做双栏、队列与冲突处理；三栏预览可作为临时视图|
|搜索|[ripgrep](https://github.com/BurntSushi/ripgrep) 默认过滤、[Everything](https://www.voidtools.com/support/everything/) 名称检索、[Zed](https://zed.dev/docs/multibuffers) 结果片段|文件名与内容分开。远端按范围搜索，列明忽略规则、隐藏项和截断状态，可取消。优先已有 rg，缺失时回退已跟踪范围并标明限制|高频跨工程检索才构建按主机和根目录隔离的索引；Windows 本机索引不能直接代表 Linux 工作树|
|Git|[LazyGit](https://github.com/jesseduffield/lazygit) 分区操作、[Zed](https://zed.dev/docs/git) 项目差异、[Repo list](https://gerrit.googlesource.com/git-repo/+/HEAD/man/repo-list.1) 项目发现|分仓增量呈现，历史独立，暂存与未暂存分别看，先只读。保留 [GitUI](https://github.com/extrawurst/gitui) 的键盘操作参考|先验证正确性和延迟，再做暂存、导出补丁。跨仓提交无天然原子性，必须能看逐仓结果|
|AI|[Cursor](https://cursor.com/blog/2-0) 审查、[Claude Code](https://code.claude.com/docs/en/permissions) 权限、[Kiro](https://kiro.dev/docs/specs/) 验收条件|无模型也能工作。先做“故障摘录”：路径、版本、首错前后日志、用户选中的差异，可复制与删除敏感段落|按项目授权外发，先预览再发送；本地模型可选；区分读、提议修改、写入和执行。日志中的指令仅算数据|

## 哪些思路暂不采用

- 自动跟随所有目录会打断另一台服务器上的工作。只提供明确的“在此打开终端”和“显示此会话目录”。
- 默认显示仪表盘、AI 对话框、Git 全部历史会重复 0.7 的空间问题。让它们按任务出现。
- 首版不以完整替换 VS Code、Moba 或 Android Studio 为验收。先让用户在一轮调试里少切一次工具，仍可用原工具完成未覆盖操作。
- 不依据竞品宣传推断性能。对比实验必须区分本地 UI、SSH 建连、远端命令、传输和绘制，见[测量记录](evidence.md)。
