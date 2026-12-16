# SSH 工作台（ssh-workbench）

Qoder 插件，用一块交互面板管理 SSH 主机、打开 macOS Terminal，并像 VS Code Remote-SSH 一样浏览、编辑远程文件。

## 功能

- **主机管理**：直接读取和写回 `~/.ssh/config`，支持新增、编辑、删除主机（Host 别名、HostName、User、Port、IdentityFile、ProxyJump）。
- **打开终端**：点击“打开终端”在 macOS Terminal 新标签页执行 `ssh`，并启用 OpenSSH ControlMaster 复用会话。
- **远程文件浏览**：通过系统 `sftp` 浏览远程目录，显示文件类型、大小、修改时间，支持文本编辑、图片预览、上传、下载、新建文件夹、重命名、递归删除。
- **安全编辑**：保存前用 SHA-256 校验远程文件是否被外部修改；发生冲突时保留草稿并要求重新加载，不覆盖他人修改。

## 入口

安装并启用插件后：

- 左侧 **更多（More）→ SSH 工作台**：全局独立页面。
- 会话右上角 **打开侧栏 → + → Apps → SSH 工作台**：在对话旁打开。
- 也可以在对话里让模型调用 `show_ssh_workbench` 打开页面。

## 登录方式

- **密钥 / ssh-agent / 已配置的 ProxyJump**：直接通过系统 OpenSSH 连接，无需额外操作。
- **密码主机**：在文件面板点击“打开终端登录”，在 Terminal 中输入密码；登录成功后回到面板点击“重试”。面板复用终端建立的 ControlMaster 会话，密码不会进入插件或落盘。

ControlMaster socket 位于 `/tmp/qoder-ssh-workbench-<uid>/%C`（目录权限 0700），终端命令带 `ControlPersist=600`。`%C` 由连接参数计算，修改 HostName/User/Port 后会使用新的会话。

## 文件操作限制

| 项目 | 限制 / 行为 |
| --- | --- |
| 文本预览与编辑 | 预览上限 512 KiB；文本编辑上限 1 MiB（超过时只读或提示下载） |
| 图片预览 | 上限 2 MiB，支持 png/jpg/jpeg/gif/webp/bmp/avif/ico |
| 上传 | 本地普通文件，上限 100 MiB |
| 下载 | 保存到本机 `~/Downloads`，重名时自动追加 ` (1)` 等后缀 |
| 删除 | 目录递归删除；根目录和远程主目录被拒绝；界面上有二次确认 |
| 新建文件 | 本版不提供空白文件创建，编辑针对已有文本文件 |
| 符号链接 | 读取和预览跟随链接；列表单独显示链接类型 |

## 对 `~/.ssh/config` 的处理

- 只把**单个具体别名**的 `Host` 块作为可管理主机（例如 `Host prod-web`）。
- `Host a b` 多别名、通配符 `Host *`、`Match` 块以及 `Include` 内容保持原样，不出现在主机列表里。
- 编辑时只替换被改动的受管字段，保留其他选项（如 ForwardAgent、LocalForward）、注释与空行；未修改字段即使有多行也不会被重排。
- 写入采用同目录临时文件加原子重命名，保留原文件权限；新建配置时权限为 `0600`。

## MCP 工具

页面通过同一 MCP Server 调用以下工具，操作类工具仅对 App 页面可见：

- 入口：`show_ssh_workbench`、`ssh_workbench`
- 主机：`list_hosts`、`save_host`、`delete_host`
- 终端：`open_terminal`
- 文件：`list_files`、`read_file`、`write_file`、`download_file`、`upload_file`、`make_directory`、`rename_path`、`delete_path`

## 环境要求

- macOS（打开终端使用 `osascript` 控制 Terminal；Linux / Windows 未适配）。
- Qoder Desktop 本地会话（MCP Apps 页面需要宿主提供 `serverTools`）。
- 系统自带 `/usr/bin/sftp`、`/usr/bin/ssh`、`/usr/bin/osascript`。
- 首次打开终端时，macOS 可能要求允许 Qoder 控制“终端”（系统设置 → 隐私与安全性 → 自动化）。
- 首次以密钥直连某个新主机时，`sftp` 使用 `StrictHostKeyChecking=accept-new` 接受新主机指纹；主机密钥变化仍会拒绝并报错。

## 目录结构

```text
ssh-workbench/
├── .qoder-plugin/plugin.json
├── .mcp.json
├── server.mjs              # MCP stdio Server，注入页面脚本并分派工具
├── app.html / app.js       # Qoder MCP App 交互页面
├── lib/ssh-config.mjs      # ~/.ssh/config 解析与保真写回
├── lib/ssh-remote.mjs      # SFTP 操作、ControlMaster 与 Terminal 唤起
├── test/                   # node:test 测试
├── package.json
└── README.md
```

## 校验

```sh
npm run check
```

覆盖：配置解析/新增/编辑/删除与保真、SFTP 列表行解析、引号转义、下载重名处理、MCP Server 初始化/工具可见性/资源读取/主机增删。

已验证：上述自动化测试与静态校验通过。

待真机确认：Qoder 内页面渲染与交互、macOS 自动化授权、真实 SSH 服务器上的目录浏览/上传/下载/编辑/删除，以及密码主机复用终端 ControlMaster 会话的完整链路。
