# Workbench 0.1.2 · Windows x64 试用版

为 Windows 上开发 Android BSP 的工程师提供源码阅读、编辑、Git 审查、终端、板端串口与构建记录。Workbench 是临时名称。

## 第一次使用

打开 Workbench.exe。在项目目录也可以使用“打开工作台.lnk”。本机需要 WebView2 Runtime 和 PATH 中的 Python 3.9+、Git。程序使用系统 OpenSSH。Windows 资源管理器中直接双击，无需安装 Rust 或 Node。

1. 用 Ctrl+O 打开本地目录，可粘贴绝对路径或点击浏览。右侧展开文件，Ctrl+P 按名称或内容搜索，Ctrl+S 保存。Ctrl+B 收起侧栏，右下角切换左右。点击月亮切换主题。
2. 切到 Git 后逐仓显示结果。点击仓库名称看近期提交。点击“暂存区”“工作区”分别看差异。点击文件名打开源文件。仅支持查看。状态覆盖根仓和一级目录，Android Repo 可用时使用 repo list -p。
3. 打开终端会进入选中目录。本地为 PowerShell，远程为交互 Bash。加号另开会话，叉号仅隐藏面板，断开按钮用于结束会话。应用退出会中断普通终端。
4. “编译”会在当前工程的独立 Shell 执行你输入的真实命令。请只在可信工程运行，不要在命令中填写敏感信息。可在临时工程创建 camera.c，用以下 PowerShell 命令验证失败定位。

    Write-Output 'camera.c:1:1: error: demo'
    exit 7

5. 切到另一工程后，点击上方任务入口和“首错”，Alt+左方向键返回。实际构建请把初始化与编译放在同一脚本中，明确传回退出码。远端使用 bash -lc，不继承已有交互终端的环境。
6. 串口在本机选择端口和速率，8N1 文本模式，支持发送换行、过滤、暂停跟随和导出。设备与工程为手工关联，请核对物理设备。断开前请导出日志。

## 远程连接与数据

在 Windows 上预先用 ssh 建立受信任连接，主机栏填写已配置的 SSH 别名或 user@host。需支持 BatchMode 无交互登录。远端需 Linux、python3、Git 和 Bash。Ctrl+O → SSH 工程 → 点击主机别名 → 逐层点击目录 → 打开当前目录。自动列出 ~/.ssh/config 的显式 Host 和最近主机，支持手填别名。目录和文件读取复用只读 SSH 通道，空闲 5 分钟自动释放。30 秒内再次展开使用缓存，点击刷新可立即更新。Git 和写入使用独立进程。没有常驻安装步骤。网络中断后通过任务记录重连核实，不自动重跑。

最近工程路径、任务 ID 和界面选项保存在本机 WebView2 用户数据中。任务数据在执行端用户目录下的 .cache/bsp-workbench/<任务ID>/，包括 output、pulse、exit。没有自动清理。确认任务结束后可归档相应目录。不要直接删除运行中的记录。日志视图只保留约 12–15 万行，导出限当前缓存。串口仅保留文本缓存。隐藏面板继续接收。

## 已知边界

- 试用版未签名。已验证本机临时工程和远程 SSH 目录浏览。Android 全树、物理串口、长时压力和异常掉电仍需实测。
- 仅编辑 4 MiB 内普通 UTF-8 文件。保存前检查当前内容和文件身份，保留常规权限，不能保证 ACL、扩展属性、替代数据流和其他进程同时写入的原子协调。链接、只读或混合换行文件受限。先用测试工作树。未保存内容仅在内存中。
- 全文搜索跳过 out、.repo、.git、target、node_modules 和 __pycache__，10 秒或 200 条截断。Git 差异为原始文本。未跟踪目录需从文件树展开。当前没有全工程语言服务。
- 诊断主要支持相对工程根目录或工程内绝对路径的 file:line:column 格式，带空格路径、嵌套编译目录和生成文件可能无法识别。定位指向当前源码，不是快照。
- 隐藏输出不会停止独立构建。没有一键终止后台构建，服务器清理策略、重启或注销可能中断进程。失去心跳显示未知。端口拔插后需手动断开并重新选择。

## 开发

Rust stable MSVC x64、Windows SDK、Node 22+、Python 3.11。npm ci 后 npm run build 构建调试版。发布版使用 npm run ui 后 cargo build --release --locked --features custom-protocol。通过 python -m unittest discover tests -v 运行隔离测试。源码包括 web、src 和 tests，依赖由 package-lock.json、Cargo.lock 固定。旧版设计资料保存在 docs，旧原型可从 11606c2 查看。当前实际范围以本文和源码为准。

## 0.1.2 回归说明

重读、切换和关闭标签时仅接受当前操作的返回结果，搜索定位后提供返回入口。Git 区分暂存重命名、删除、空仓和未跟踪目录。普通文件保存前增加文件身份核对，硬链接与只读文件以只读方式打开。最后检查与系统替换之间仍有极短的并发写入窗口。

只读 SSH 通道按主机限制队列并清理闲置进程。目录请求含排队最长 25 秒，普通非交互请求最长 75 秒。关闭应用时释放受管理的连接。独立编译进程按原设计分离，断线时先查看记录，避免重复运行。

本地测试使用 python -m unittest discover tests -v、cargo test --offline --features custom-protocol、npm run ui 后 node --test tests/ui.cjs。最后一组需要 Chrome 与可解析的 playwright-core。测试使用本机临时工程和模拟通道，无需连接真实服务器。
