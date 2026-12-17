# 栈间（工作名）· Android 远程开发工作台

**需求与设计讨论稿 0.5**　·　2026-12-17　·　项目目录 `E:\software-e\栈间`

希望在一个窗口里连上开发服务器，读 Android 代码，观察设备串口，并能随时回答两个问题。**我刚才改了哪些文件？这段代码上一次是怎么改的？**

目前最影响工作的是 Git 面板在远程大型工程中迟迟列不出改动。另一个已知痛点是 VS Code 编译终端区域太小，切换工作目录后看不到原编译进展。建议把编译状态和日志作为独立任务保留，具体后台行为还需真实 SSH 验证。

## 先看实际画面

[打开三种布局的离线交互原型](docs/prototype/index.html)　·　[界面评审方法](docs/design.md)

在同一组模拟数据里，左、右方向键切换 **A 代码阅读、B 双终端、C 改动审查**。可以看改动和历史、切换工程目录、启动一段模拟编译并在另一个目录中查看原任务的状态和输出。页面没有接入真实 SSH、Git、串口或编译进程，任务和日志均为模拟数据。三种布局都可以继续调整。静态图：[A](docs/prototype/previews/proto-A-final.png) · [B](docs/prototype/previews/proto-B-final.png) · [C](docs/prototype/previews/proto-C-final.png) · [编译任务抽屉](docs/prototype/previews/proto-build-task.png)。

## 根目录快捷入口

双击 `打开栈间.lnk` 可在当前电脑打开离线原型。重新克隆后如果快捷方式未复制过来，可运行受 Git 管理的 [打开栈间原型.cmd](打开栈间原型.cmd)。这两个入口目前都指向设计原型，不是已经完成的桌面应用。
## 按问题找文档

| 想弄清什么 | 去哪里看 |
|---|---|
| 哪些是用户说过的，哪些只是建议 | [01　需求与验收](docs/requirements.md) |
| Git 转圈时要显示什么，如何验证快慢 | [02　远程 Git 专题](docs/git.md) |
| 哪种布局适合长时间使用，怎么比较 | [03　界面设计与评审](docs/design.md) |
| Zed、Lapce、Helix、Code - OSS、Wave、Tabby、tio、GitUI 做对了什么 | [04　现代编辑器、终端与 Git](docs/research/editors.md) |
| Simple embedded、Arduino IDE 2、ESP-IDF、PlatformIO、EIDE、LogFilter 有什么值得借鉴 | [05　嵌入式与 Android 工具](docs/research/embedded.md) |
| 为什么这样取舍，下次怎么接着讨论 | [06　决策与变更记录](docs/decisions.md) |

## 现状和边界

**已经确认**　编辑器使用 SSH / Remote 打开 Linux 上的 Android 工程。当前通过 Moba 的 SSH 终端编译，因为 IDE 集成终端区域太小，编译后切换到其他工作目录继续工作也不方便。栈间是否提供独立编译任务仍待评估。开发板串口接在本机电脑。日常还会看代码、未提交改动和提交历史。

**目前的只读观察**　R:\ 映射到网络共享 \\192.168.1.176\rk3576，下面有多个产品目录。浅层查看在一个 RK3576 路径发现 .git 标记，尚未确认当前 IDE 打开的是哪个目录。

**仍待确认**　目标服务器、代码是否也能通过 SMB 路径访问、Git 仓库结构、如何把编译任务和当前工作目录解耦、远程编辑保存、正式名称、技术框架和界面。烧录和 AI 仍属远期想法。

## 下一轮怎么更新

项目内这组 Markdown 是持续维护的原稿。后续讨论沿用需求编号，将确认、调整或搁置的结果写回原章节，在[变更记录](docs/decisions.md)补日期、原因及影响。原型用来提问，体验过的功能不会自动转成正式需求。导出的阅读页和压缩包对应标注的版本，重新导出时以原稿为准。
