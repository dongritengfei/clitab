# clitab

[English README](README.md) · 📖 [使用手册 (Wiki)](https://github.com/dongritengfei/clitab/wiki)

为 agent CLI 会话(Claude Code、Qoder CLI)打造的多标签终端:每个标签都是
一个运行你 shell 的真实 PTY,以工作目录命名 —— 当 agent 为会话设置标题后,
则显示会话名。会话需要你关注时标签会闪烁,一排并行 agent 的状态一目了然。

![clitab 演示:多会话全景、新会话亮起、跳转与标签切换](docs/screenshots/demo.gif)

基于 [Tauri 2](https://tauri.app)(Rust + portable-pty)与
[xterm.js](https://xtermjs.org) 构建。

## 特性

- **真实 PTY 标签**,以工作目录命名 —— 或其中运行的 agent 会话名
  (Claude Code / Qoder CLI)。`⌘T` 新建标签,`⌘W` 关闭,拖拽排序。
- **标签列表实时展示 agent 状态** —— 哪个会话在工作一眼可见:回合运行时
  标签上带实时计时。
- **直达需要你处理的会话** —— `⌘J`(跳到下一个等待输入的标签);标签闪烁、
  Dock 角标与 macOS 通知为你指路。
- **快速切换** —— `⌘1–9` 直达对应标签;`⌃Tab` / `⌃⇧Tab` 可在任意位置循环
  切换前后标签,首尾相接。
- **标签仪表盘** —— 实时工具计时、上一回合耗时与待处理通知,由可选的
  agent hooks 提供。
- **会话时间线** —— 记录你提交的每条 prompt 与选择的每个答案,点击条目
  即可让终端滚回当时位置;甚至跨同一标签内的多个 agent 会话存续。
- **会话恢复** —— 重新打开 clitab 即回到上次离开时的标签:顺序、名称保持
  一致,离开时仍在运行的 agent 会话自动 `--resume` 接续(活动标签在启动时
  恢复,其余标签在首次点击时恢复);已经退出的会话不会自动接续,已启动但
  从未提交 prompt 的 agent 会重新拉起一个新会话,诸如 `--yolo` 的启动参数
  也会一并恢复。恢复的会话会在
  时间线中以 **History** 行展示完整的历史——此前的用户 prompt 与
  AskUserQuestion 答案;任何恢复路径(恢复的标签、手动 `--resume <sid>`、
  agent 内 `/resume`)都会立即加载,点击即可跳转到恢复后终端中的对应位置。
- **阅读历史不丢位置** —— 向上滚动后视图停在你停下的位置,输出继续在下方
  累积;有新输出时右下角出现 `New output ↓` 提示,点击或滚回底部即可重新
  跟随实时输出。提交 prompt 或中断时会自动跳回尾部。
- **固定输入条** —— 向上滚动阅读历史时,终端底部的实时画面固定显示为窗口
  下方可直接输入的镜像条:回答 agent 的长问题不必来回滚动。`⌘⇧B` 让光标
  进出输入条;Tab 补全、多行输入(`Shift+Enter`)与输入法照常可用。
- **粘贴文件与图片为路径** —— 在终端里 `⌘V` 粘贴 Finder 复制的文件或
  文件夹时,得到经 shell 转义的绝对路径;粘贴截图或网页图片时,先保存为
  应用缓存目录下的 PNG 再粘贴其绝对路径。多项内容以空格分隔为一行,
  纯文本仍按原样粘贴。
- **从 Finder 打开** —— 服务 → "New clitab Tab Here"。
- **可调布局与字号** —— 拖拽三栏之间的分割线调整宽度(双击复位);
  `⌘=` / `⌘-` / `⌘0` 缩放终端文字。调整窗口、栏宽或字号时会保持当前
  阅读位置 —— 包括 Qoder CLI 这类重绘型 TUI,不会先跳到顶部再刷新回来。
- **TUI 智能复制** —— 选中被 agent 自动折行的段落时按逻辑行还原,而不是
  每个可视行都插入换行;真实换行、列表与空行保持不变。
- **可点击链接** —— 把鼠标移到链接上并按住 `⌘` 时链接才显示下划线且可点击:
  `http(s)` 链接用默认浏览器打开;绝对路径、`~/` 路径与相对路径(可带
  `:line[:col]`)用默认应用打开。相对路径与裸文件名按当前标签的工作目录解析,
  且仅在文件确实存在时成为链接。软换行与 TUI 硬折行上的链接同样可点。
- **检查更新** —— 启动时自动检查 GitHub Releases;发现新版本后右上角会出现
  更新按钮,点击即可在应用内下载对应架构的 DMG(显示进度)并自动打开
  安装器,把 clitab 拖入应用程序即完成更新。应用菜单中的
  **Check for Updates…** 可随时手动检查,已是最新版本时也会明确提示。
- **终端搜索** `⌘F`、跳到顶部/底部 `⌘↑` / `⌘↓`、桌面级快捷键、5000 行回滚缓冲。

## 安装 (macOS)

从 [Releases](../../releases) 按芯片下载 `.dmg` —— Apple Silicon(M1–M4)选
`aarch64`,Intel 选 `x64` —— 把 **clitab** 拖入应用程序。发布版为 ad-hoc
签名但**未公证**,全新下载会被 Gatekeeper 拦两道;完整的一次性**仍要打开**
步骤见[快速上手](https://github.com/dongritengfei/clitab/wiki/Getting-Started.zh)。

## Agent 集成

在任意标签里像普通终端一样运行 `claude` 或 `qodercli` 即可 —— 零配置就能
获得会话标题与关注闪烁。仪表盘、时间线、通知与等待队列由 agent hooks 驱动:
[Agent 配置](https://github.com/dongritengfei/clitab/wiki/Agent-Setup.zh)
提供两个 agent(Claude Code 与 Qoder CLI)各自可整段粘贴的安装提示词。
协议细节(开发者向)见 [AGENT_HOOKS.md](AGENT_HOOKS.md)。

## 文档

[快速上手](https://github.com/dongritengfei/clitab/wiki/Getting-Started.zh) ·
[日常使用](https://github.com/dongritengfei/clitab/wiki/Everyday-Use.zh) ·
[Agent 配置](https://github.com/dongritengfei/clitab/wiki/Agent-Setup.zh) ·
[Agent 功能](https://github.com/dongritengfei/clitab/wiki/Agent-Features.zh) ·
[快捷键](https://github.com/dongritengfei/clitab/wiki/Shortcuts.zh) ·
[故障排除](https://github.com/dongritengfei/clitab/wiki/Troubleshooting.zh)

## 开发

```bash
npm install
npm run tauri dev     # vite + tauri 开发构建
npm run dev:log       # 同上,输出 tee 到 /tmp/clitab-dev.log 便于报告问题
npm run tauri build   # 发布打包
```

检查与测试:

```bash
npm run typecheck   # tsc --noEmit
npm run build       # typecheck + vite build
npm test            # cargo test --lib:OSC 解析器、注册表、shell 集成、
                    # 回放环、菜单 id
```

## 许可

MIT,见 [LICENSE](LICENSE)。
