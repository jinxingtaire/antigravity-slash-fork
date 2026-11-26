# Antigravity Slash Fork (`antigravity-slash-fork`)

把 **Antigravity CLI（`agy`）的 `/fork` 会话分支体验**带到 **Antigravity 桌面端 / IDE** 的零依赖插件：在对话中直接输入 **`/fork`**，即可从最新轮次或任意历史轮次分裂出一条独立新会话，并自动继承上下文与已修改文件清单（可选同时创建隔离的 Git Worktree）。

---

## 一、为什么做这个插件？

Antigravity CLI（`agy`）内置了 `/fork` 斜杠指令，但在桌面端 / IDE 对话框里没有直接可用的 `/fork` 命令。本插件通过 **Skill（`/fork` 斜杠指令）+ 零依赖本地 MCP Server** 补齐了这一工作流，且支持更细粒度的分支控制：

1. **一键从当前进度分叉**：输入 `/fork` 即可开启新会话，不污染原对话主线。
2. **回溯到任意历史轮次分叉**：支持 `/fork 从第 2 轮开始，改用方案 B`，只继承第 `1 ~ N` 轮上下文。
3. **直达新分支方向**：支持 `/fork <新方向>`，在新会话首条上下文里直接注入分支目标。
4. **可选 Git Worktree 代码隔离**：支持 `/fork --worktree`，自动为新分支创建独立的 Git worktree 与分支，避免并行实验互相覆盖文件。
5. **三种上下文继承模式**：`hybrid`（默认，近期轮次保留完整原文 + 早期精简）、`full`（尽量完整原文）、`summary`（精简交接摘要）。

---

## 二、工作原理

由于 Antigravity 插件机制目前不提供直接克隆底层原始轨迹（Trajectory）的接口，本插件采用**本地日志解析 + 上下文重构 + `ConversationService/CreateConversation`** 实现：

```mermaid
flowchart LR
  User["用户输入 /fork ..."] -->|"激活 Skill"| Skill["skills/fork/SKILL.md"]
  Skill -->|"MCP tools/call: fork_conversation"| Server["零依赖 Node.js MCP Server<br/>(server/index.mjs)"]
  Server -->|"解析 transcript.jsonl + 产物清单"| Transcript["server/transcript.mjs"]
  Transcript -->|"组装分叉上下文 Prompt"| Server
  Server -->|"CreateConversation API<br/>(或回退到 Agent curl 调用)"| LS["Antigravity Language Server"]
  LS -->|"生成独立新会话"| NewChat["新分支会话（继承上下文）"]
```

1. **零外部依赖**：仅依赖系统内置的 Node.js（v18+），无需 `npm install`。
2. **安全读取会话日志**：MCP Server 运行在独立进程中，直接读取 `~/.gemini/antigravity/brain/<conversationId>/.system_generated/logs/transcript.jsonl` 与产物列表，按 `USER_INPUT` / `PLANNER_RESPONSE` 还原每一轮对话及涉及文件路径。
3. **自动创建新会话**：优先由 MCP Server 直连 `ConversationService/CreateConversation`；若进程环境未注入本地连接信息，则返回完整上下文载荷由 Skill 通过本地 `ConversationService` 接口完成创建。

---

## 三、安装与使用

### 前置要求
- **Antigravity Desktop App / IDE**
- **Node.js**（建议 v18+）

### 一键安装

将本仓库克隆到 Antigravity 的全局插件目录：

```bash
git clone https://github.com/jinxingtaire/antigravity-slash-fork.git ~/.gemini/config/plugins/antigravity-slash-fork
chmod +x ~/.gemini/config/plugins/antigravity-slash-fork/bin/fork-server
```

安装后 Antigravity 会自动发现并启用插件（无需手动编辑 `config.json`）。

### 使用示例

在任意对话输入框中键入 `/fork`：

```text
/fork
/fork 改用 Go 重写并发模块
/fork 从第 3 轮开始，换成 Redis 缓存方案
/fork --worktree 尝试重构路由层
/fork --full 保留完整上下文继续排查
```

---

## 四、目录结构

```text
antigravity-slash-fork/
├── plugin.json               # 插件清单（名称、描述、图标、推荐提示词）
├── mcp_config.json           # MCP 服务配置（${PLUGIN_ROOT} / ${PLUGIN_DATA}）
├── bin/fork-server           # 启动脚本
├── server/
│   ├── index.mjs             # 零依赖 Node.js MCP Server
│   └── transcript.mjs        # transcript.jsonl 解析与上下文重构引擎
├── skills/
│   └── fork/SKILL.md         # /fork 斜杠指令定义
├── assets/logo.svg           # 插件图标
├── .gitignore
└── LICENSE
```

---

## 五、License

[MIT](LICENSE)
