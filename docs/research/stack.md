# 栈间技术选型与复用边界

[回到总览](../../README.md) · 2026-12-17 · 技术建议，待实机验证

## 结论

第一版沿用 Electron，逐步给主进程与界面之间的消息加上 TypeScript 类型。保留现有 JS 模块，先做 Windows 上能连续工作半天的版本。将工程、会话、任务放在窗口之外管理。优先投资远程 Git 的可见进度、编译记录和可靠串口。暂不自研编辑器内核、SSH 协议或 GPU 渲染器。

依据是[本地依赖](../../package.json)、[主进程](../../src/main/main.cjs)、[远端模块](../../src/main/lib/remote.cjs)和[现有界面](../../src/renderer/app.js)。现有草稿已经采用 Electron、esbuild、xterm.js 与 serialport。本机读取安装包清单，Electron 41.0.3、xterm 5.5.0、addon-fit 0.10.0、serialport 13.0.0、esbuild 0.25.12 均标记 MIT。此结论优化的是第一版的验证成本。尚无五套等功能程序的性能对比，也没有实机证据表明更换窗口框架能缩短服务器上的 Git 操作。

## 桌面框架

|路线与一手资料|可利用之处|代价和重评条件|
|---|---|---|
|[Electron，MIT](https://github.com/electron/electron) · [进程模型](https://www.electronjs.org/docs/latest/tutorial/process-model)|保留网页布局、Node 库、独立窗口。可把持续运行的服务交给独立进程|随包分发 Chromium 与 Node。验证多窗口内存、启动、打包后的串口原生模块。首选|
|[Tauri，MIT 或 Apache-2.0](https://github.com/tauri-apps/tauri) · [Windows WebView2](https://v2.tauri.app/reference/webview-versions/)|保留网页编辑器和终端，用 Rust 提供系统服务|需改写 Node 服务或另带辅助进程。仍须测 WebView 进程总内存。若分发体积、启动或空闲内存达不到目标，优先做同界面对照|
|[GPUI](https://gpui.rs/) · [版本策略](https://gpui.rs/docs/reference/versioning/)|Rust 原生界面的候选。可研究 Zed 如何按窗口管理视图与焦点|官方提示 1.0 前可能出现破坏性变更。网页组件无法直接作为原生控件复用。仅在渲染成为实测瓶颈时试验，先验证中文输入、缩放和选区|
|[Floem，MIT](https://github.com/lapce/floem) · [Lapce](https://github.com/lapce/lapce)|适合研究 Rust 细粒度更新与编辑器交互|需重新验证终端绘制、辅助功能和多窗口。与 GPUI 走同一组测试，避免同时维护两条产品线|
|[Qt Serial Port](https://doc.qt.io/qt-6/qtserialport-index.html) · [Qt 许可](https://doc.qt.io/qt-6/licensing.html)|C++ 桌面方案，有串口模块。若工作重心转向设备仪器且团队熟悉 Qt，可优先复评|现有界面和 Node 服务迁移成本高。Serial Port 可选商业、LGPLv3 或 GPL 路线，其他模块逐项核对|

## 五个重点参考

|参考与源码边界|值得借鉴|栈间的具体取舍|
|---|---|---|
|[Zed 源码](https://github.com/zed-industries/zed)主体 GPL-3.0-or-later，部分组件另标 Apache-2.0；[GPUI 清单](https://github.com/zed-industries/zed/blob/main/crates/gpui/Cargo.toml)需按选定版本核查|[多文件片段](https://zed.dev/docs/multibuffers)、[远程开发](https://zed.dev/docs/remote-development)|先做只读搜索片段，逐段标明主机、路径、行号。点击回源文件。借鉴低干扰布局，无须移植 Zed 编辑器|
|[Wave Terminal](https://github.com/wavetermdev/waveterm) Apache-2.0|终端、文件、预览在同一工作空间组合|保留代码、代码加终端、双终端三种快捷布局。窗口仅订阅会话，收回时保留草稿、日志与会话标识|
|[Warp 当前仓库](https://github.com/warpdotdev/warp#license) 中 warpui_core 与 warpui 为 MIT，其余代码按仓库说明为 AGPL v3|[命令区块](https://docs.warp.dev/terminal/blocks/)|先给明确启动的编译任务记录命令、目录、退出码和原始输出。交互式终端保留连续字节流，避免靠提示符猜命令边界|
|[LazyGit](https://github.com/jesseduffield/lazygit) [MIT](https://github.com/jesseduffield/lazygit/blob/master/LICENSE)|分区、键盘导航、选中即看差异|用[Android Repo](https://source.android.com/docs/setup/reference/repo)识别多仓库工程，普通 Git 路径单独支持。先看改动，再按需看历史。首版不做跨仓库写入|
|[Cursor 产品交互](https://cursor.com/blog/2-0) · [条款第 5 节](https://cursor.com/terms-of-service)|任务与修改审查分离|本轮未找到完整产品可自由复用的源码授权。仅参考交互。将源码片段、差异、日志组织成可预览的上下文，默认不外发，后期再接模型|

许可证标记仅描述所引来源。发布前固定版本与提交，核对每个实际打包文件、原生二进制、字体、图标和传递依赖，生成第三方声明，记录修改及再分发义务。仓库首页与旧缓存冲突时以所用提交中的许可证为准。栈间的分发方式待定，暂不复制强互惠许可的产品实现。

## 组件与服务

- 编辑器先试 [Monaco，MIT](https://github.com/microsoft/monaco-editor)，评估多文档模型、差异视图和本地打包的 Worker。以 [CodeMirror 6](https://codemirror.net/) 做轻量对照。先验证打开、搜索、跳行、撤销和外部修改冲突。仅引入编辑控件无法直接获得 Android 工程语义跳转，后续独立验证远端语言服务。
- [xterm.js，MIT](https://github.com/xtermjs/xterm.js) 负责终端显示与输入。后端负责 SSH 会话与窗口尺寸传递。用中文输入、方向键、全屏程序和缩放验证，单行命令回显不算交互终端通过。[流控建议](https://xtermjs.org/docs/guides/flowcontrol/)用于压测高速输出。
- [serialport，MIT](https://github.com/serialport/node-serialport) 由单一服务持有设备，多个窗口订阅。暂停滚动时继续接收。验证[原生依赖打包](https://www.electronjs.org/docs/latest/tutorial/using-native-node-modules)、热插拔、端口占用和设备身份变化。
- [Electron 安全建议](https://www.electronjs.org/docs/latest/tutorial/security)落实到窗口隔离和最小接口。主进程验证调用来源、工作区和参数。日志与源码按文本展示。窗口只接收需要的输出切片，磁盘归档与渲染分别限流。
- 自研部分集中于跨模块关联。每条请求带工程、仓库、请求序号。任务另存主机、启动目录、版本与日志位置。断连先标未知，重连核实后再显示结果。窗口关闭、SSH 断开、服务端任务结束是三个独立事件。

## 如何推翻当前选择

以下为建议实验，数值为试验目标，尚未实测。

1. 用同一台 Windows 主机、相同缩放和相同数据。记录打包版本、机器、网络、仓库数量和缓存状态。冷启动和热启动分开，各取至少 20 次，报告中位数与 P95。测到首次可操作，内存包含所有子进程。分别测单窗、独立终端和关闭后回落。
2. 在同一工程分别记录远端命令起止、首批结果到达、首屏绘制、全部结束。比较普通状态查询与[暂不枚举新文件](https://git-scm.com/docs/git-status)的结果和耗时。后者明确标注缺失范围并补扫。用录制结果本地回放，区分网络与渲染成本。
3. 回放相同的十万行编译日志并同步接收带序号的串口样本。切换工程、输入中文、拖动分屏、关闭弹窗。目标是输入到绘制 P95 小于 100 毫秒、归档无缺号、无跨工程串写。记录队列峰值和内存变化。
4. 远端慢就先优化查询范围与并发。事件拥塞就先批处理与虚拟列表。若同一回放下渲染仍超标，再用 Tauri 做最小对照。仅当替换方案在主要瓶颈上稳定改善，且中文输入、串口和多窗口均通过，才重新选型。
