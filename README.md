# Feishu Notify

Codex Desktop（Codex++）与飞书之间的**双向会话桥** tweak。

不是单向提醒工具，而是同时支持：

- 任务完成通知（结果摘要、耗时、结果图片）
- 每个 Codex 会话对应一个飞书群
- 在飞书里继续对话、补充要求
- 在飞书里发起新任务
- 图文往返

当前版本面向单用户自用，通过设置里的目标用户 Open ID 定向服务。

## 架构

Codex 控制与飞书控制解耦，通过 core 层的归一化事件互通：

```
src/shared    常量、i18n、IPC 通道名、日志（主/渲染进程共用）
src/feishu     飞书传输：SDK 长连接 + REST 客户端、卡片、图片
src/agent      Codex 桥：webview 注入探针 + 适配器
src/core       编排：状态存储、会话管理、通知器、路由
src/main       主进程入口（把各模块接起来）
src/renderer   渲染进程入口（设置页 + 侧边栏开关）
```

- 飞书消息接收使用 WebSocket 长连接，避免轮询消耗配额。
- 日志由单一开关控制 debug 拼接与写盘；info/warn/error 始终独立写盘。

## 环境要求

- 已安装 Codex++（Codex Desktop）。
- Node.js 18+（构建用）。
- 一个飞书自建应用，拿到 App ID、App Secret，并配置好机器人相关权限与长连接事件订阅。

## 构建与部署

### 1. 安装依赖

```powershell
npm install
```

飞书 SDK（`@larksuiteoapi/node-sdk`）体积较大，不会被打进 `index.js`，而是在部署时随包复制到 tweak 目录下的 `node_modules`，运行时按需 require。

### 2. 构建并部署

```powershell
npm run build
```

即 `node build.js`。该脚本会：

1. 用 esbuild 把主进程与渲染进程入口打包成单个 `index.js`。
2. 把 `index.js`、`manifest.json` 复制到 Codex++ 的 tweak 目录。
3. 首次部署时把飞书 SDK 的 `node_modules` 一并复制过去（已存在则跳过）。

部署目标目录由脚本按平台自动推导（无需手改路径）：

- 取用户配置目录（Windows 为 `%APPDATA%`，其它平台为 `$HOME`）
- 拼接 `codex-plusplus/tweaks/<tweak-id>`

其中 tweak id 为 `io.github.consolexp.feishu-notify`。

开发时可用 watch 模式，改动 `src/` 后自动重新构建并部署：

```powershell
npm run dev
```

### 3. 在 Codex++ 中启用

1. 重启（或重新加载）Codex++，使其加载新部署的 tweak。
2. 打开该 tweak 的设置页。
3. 填写飞书 App ID、App Secret、目标用户 Open ID。
4. 打开总开关。

凭证保存在 tweak 的运行数据中，不写进代码仓库。

## 配置项

- **App ID / App Secret**：飞书自建应用凭证。
- **目标用户 Open ID**：接收私聊通知、被拉入会话群的用户。
- **群标题是否带项目名**：开启时群名形如「项目名 - 会话标题」，关闭时只显示会话标题。
- **运行中 / 完成 头像**：任务完成后群头像从运行态切到完成态。
- **调试日志开关**：控制 debug 日志的拼接与写盘；info/warn/error 始终写盘。

## 使用

- Codex 一轮任务完成后，飞书会收到结果通知（正文 + 耗时；含图片时以图片消息发送）。
- 每个 Codex 会话首次需要同步到飞书时，自动创建对应飞书群，并私聊提示可直接打开该群。
- 在会话群里回复即可把补充输入转发回对应的 Codex 会话。
- 打开总开关时会截断历史消息，重新启用不会被旧积压刷屏。

## 日志

运行日志写在 tweak 运行数据目录下的 `logs/` 中，按日期切分文件（`feishu-notify-<日期>.log`）。排查问题时优先看这里。

## 许可

见仓库声明。
