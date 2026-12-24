# 早期调研 · 嵌入式编辑器与 Android 日志工具

2026-12-15 · 6 个开源项目 · [决策与研究索引](../decisions/README.md)

以下为当时的设计建议。现版串口的连接、发送和缓存规则见[使用指南](../guide.md#串口与数据保留)，物理设备仍需单独验收。

代码在哪台机器上？终端正在向哪台设备输入？当前仓库有哪些文件改过？建议让这三个答案在同一个窗口内可见。栈间尤其需要把主机、代码目录和串口分别标清。

本页依据项目源码、作者截图和官方文档整理，未在真实 Android 工程或开发板上做性能测试。文中的交互建议供评审，端口和设备名称均为示例。

## 1. Simple embedded · 最接近的布局参考

你提供的 [Chenalanson/simpleide](https://github.com/Chenalanson/simpleide) 在 [README](https://github.com/Chenalanson/simpleide/blob/60fe53617a3ce2254d825c0c0e6c6ac0d7cd31d8/README.md#L1-L9) 中称为 **Simple embedded**。它允许直接打开文件夹。调研锁定 [xiug 分支的 60fe536](https://github.com/Chenalanson/simpleide/commit/60fe53617a3ce2254d825c0c0e6c6ac0d7cd31d8)，查询当日 [GitHub Releases](https://github.com/Chenalanson/simpleide/releases) 未列出公开发行版。

| 观察到的做法 | 栈间可借鉴的设计 |
| --- | --- |
| [主界面截图](https://github.com/Chenalanson/simpleide/blob/60fe53617a3ce2254d825c0c0e6c6ac0d7cd31d8/docs/screens/01-main.png)中，左上角是工程信息，左侧是文件树，中央是代码，下方是输出，右侧集中放构建操作。 | 把工程信息压成“主机名 + 工作目录”两行。左侧可切换文件与改动，底部留给 SSH 和串口。省下常驻构建按钮的宽度，让长路径和代码有更多空间。 |
| [图文教程](https://github.com/Chenalanson/simpleide/blob/60fe53617a3ce2254d825c0c0e6c6ac0d7cd31d8/docs/USAGE.md#L44-L54)展示从构建日志定位文件与行号，以及错误、警告过滤。 | 先支持 SSH 输出里能定位的路径。遇到本地和服务器都有的同名文件，按日志所属主机打开。映射不明时显示候选路径。 |
| [主题面板](https://github.com/Chenalanson/simpleide/blob/60fe53617a3ce2254d825c0c0e6c6ac0d7cd31d8/docs/screens/08-settings-theme.png)用小段代码演示配色，[设置说明](https://github.com/Chenalanson/simpleide/blob/60fe53617a3ce2254d825c0c0e6c6ac0d7cd31d8/docs/USAGE.md#L323-L334)包含全局预览。 | 用同一份 Kotlin 代码、Git 增删行、串口告警来试主题。尤其检查浅色模式下的行号、路径和已选文件是否清楚。 |

该项目用系统 OpenSSH [执行远程构建命令](https://github.com/Chenalanson/simpleide/blob/60fe53617a3ce2254d825c0c0e6c6ac0d7cd31d8/README.md#L175-L189)，串口 CLI 有[独立收发线程](https://github.com/Chenalanson/simpleide/blob/60fe53617a3ce2254d825c0c0e6c6ac0d7cd31d8/src/serial_cli.rs#L92-L128)。这些证据只覆盖构建与收发。栈间还需单独评估长期交互式 SSH、远程目录浏览，以及切走代码标签后串口能否持续接收。

### Git 值得借鉴的部分和需要重新验证的部分

[只读改动列表](https://github.com/Chenalanson/simpleide/blob/60fe53617a3ce2254d825c0c0e6c6ac0d7cd31d8/docs/USAGE.md#L86-L150)可用 `Ctrl+Shift+G` 打开。[刷新函数](https://github.com/Chenalanson/simpleide/blob/60fe53617a3ce2254d825c0c0e6c6ac0d7cd31d8/src/app.rs#L7375-L7388)将状态同步给文件树。[状态查询源码](https://github.com/Chenalanson/simpleide/blob/60fe53617a3ce2254d825c0c0e6c6ac0d7cd31d8/src/git.rs#L27-L64)一次请求全部未跟踪文件并等待命令返回。按 [Git 官方说明](https://git-scm.com/docs/git-status#_untracked_files_and_performance)，大工作树枚举未跟踪文件可能耗时。尚不能据此判定原 IDE 卡住的原因。

建议在同一份代码上对比直接完整查询与先列已跟踪改动、随后补齐未跟踪文件。记录第一批文件何时出现、完整列表何时就绪、过程中终端能否输入。分步方案须始终标出“正在查找新文件”，完整查询成功后才允许显示“没有改动”。若第一批为空、稍后发现一个新文件，面板也不能短暂显示为干净。

## 2. 另外五个项目能解决哪些具体问题

### Arduino IDE 2 · 读代码时保留设备输出

[Arduino IDE 2](https://github.com/arduino/arduino-ide) 将串口监视器放进[编辑器底部标签](https://github.com/arduino/docs-content/blob/7e23c7fd606238663b30feaac4e097da0bbe79e1/content/software/ide-v2/tutorials/ide-v2-serial-monitor/ide-v2-serial-monitor.md#L27-L40)，不同工程窗口可[各自监视一块板](https://github.com/arduino/docs-content/blob/7e23c7fd606238663b30feaac4e097da0bbe79e1/content/software/ide-v2/tutorials/ide-v2-serial-monitor/ide-v2-serial-monitor.md#L79-L109)。

建议把串口绑定到会话。切到另一个文件或查看 Diff，原来的串口仍接收输出。需要对照时，把 SSH 与串口并排，输入焦点始终带有目标名称。

### ESP-IDF 扩展 · 清楚显示实际连接参数

[ESP-IDF 的 VS Code 扩展](https://github.com/espressif/vscode-esp-idf-extension)把选端口与开始监视分为两个动作，允许用扩展配置覆盖工程波特率。[官方监视说明](https://docs.espressif.com/projects/vscode-esp-idf-extension/zh_CN/latest/monitoroutput.html)

建议在串口标题中显示“开发板 A · COM3 · 115200”，点击波特率即可查看来源和临时切换。调另一块板时不覆盖原会话的参数。

### PlatformIO Core · 把显示选项与连接分开

[PlatformIO Core](https://github.com/platformio/platformio-core) 的[串口监视器](https://docs.platformio.org/en/latest/core/userguide/device/cmd_monitor.html)支持组合毫秒时间戳、十六进制显示和文件记录，也能在掉线后自动重连。

建议将“时间戳”和“跟随输出”留在面板上，十六进制、换行方式和录制放入展开菜单。断线后仍保留历史输出，若设备身份不明确，先让人确认再恢复发送。

### Embedded IDE · 保留清晰的工具边界

[EIDE 的功能清单](https://github.com/github0null/eide/blob/7e16b50ca1ab02225c6d2dc3083d138144d3100b/README_ZH-CN.md#L26-L41)涵盖工程导入、构建和烧录，也注明建议借助独立的 Serial Monitor 插件完成串口监视。

栈间的高频动作是连服务器、开串口、看源码和查改动。启动时可直接做这四件事，暂不要求选芯片、安装编译器或配置 Android 构建环境。

### LogFilter · 暂停阅读时区分屏幕和录制

[LogFilter](https://github.com/laomou/LogFilter/blob/088659ec1a99250bc2cb733fb6eae4a3224a1d3f/README_zh.md#L9-L24)支持 Android logcat、按标签或进程筛选、关键词高亮和书签。其[录制说明](https://github.com/laomou/LogFilter/blob/088659ec1a99250bc2cb733fb6eae4a3224a1d3f/README_zh.md#L26-L45)明确区分有限的预览缓存和磁盘记录，并说明暂停期间的数据不会写入文件。

建议让“停止跟随”只停止画面滚动，并提示下方新增的行数。如果以后支持录制，再另设“停止录制”，显示文件路径和采集状态。现阶段可先把这套交互用在串口，ADB 接入另行讨论。

## 3. 同一块工作区如何适应不同任务

建议用同一份工程试两种比例。读源码时，中央给代码留足横向空间，底部只露出最近几行。调试设备时，双击终端标题放大 SSH 与串口，代码留在上方。再次双击后应恢复原来的滚动位置和分隔比例。这样就能用实际操作判断窄屏是否还需要右侧工具栏。

## 4. 评审界面时试三件事

1. 同时开着服务器和板卡，从 Git 改动跳进源码，再回终端。发送前能否直接说出命令将发往哪台机器？
2. 让 Git 刷新变慢，再模拟失败。能否继续查看串口输出，辨认旧结果的时间，单独重试失败的仓库？
3. 在窄窗口阅读一个长路径文件，收起侧栏、打开差异，再恢复布局。原来的日志位置、选中文件和端口是否保留？
