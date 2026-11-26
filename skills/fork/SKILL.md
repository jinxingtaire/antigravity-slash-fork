---
name: fork
description: >-
  将当前对话从最新轮次或指定历史轮次分裂（Fork）为一个新的独立会话，并自动继承上下文与已修改文件清单（可选新建 Git Worktree）。当用户输入 /fork 或要求“从这里 fork / 分裂新会话 / 从第 N 轮分支”时触发。
---

# `/fork` 会话分支指令

当用户调用 `/fork`（可附带参数，例如 `/fork 换成 Python 实现`、`/fork 从第 3 轮开始，改用 Redis`、`/fork --worktree 尝试重构`）时，按以下步骤立即执行分裂：

## 1. 解析用户意图

从用户消息中提取以下可选参数（未提及则使用默认值）：

- `turnIndex`（可选，整数）：例如“从第 3 轮”“`#3`”“`--turn 3`”。若未指定，**不要传或留空**，服务端会自动选择 `/fork` 之前最新已完成的那一轮。
- `branchPrompt`（可选，字符串）：用户在 `/fork` 之后给出的新分支目标或新指令（去掉轮次和开关标志后的文本）。
- `mode`（可选）：`"hybrid"`（默认）、`"full"`（用户要求“完整原文”/“全量”）、`"summary"`（用户要求“仅摘要”）。
- `createWorktree`（可选，布尔）：当用户明确提到 `worktree` / “隔离分支” / “新建工作树”时设为 `true`。
- `model`（可选）：如用户指定 `flash` / `pro` / `flash_lite`。

## 2. 调用 `fork_conversation` 工具

优先调用 MCP 工具 `call_mcp_tool`（`ServerName: "conversation-fork_fork"`，`ToolName: "fork_conversation"`），传入解析出的参数（如未知当前 `conversationId`，可省略让服务端自动识别最近会话，或从环境变量中获取后传入）。

## 3. 处理返回结果

### 情况 A：`structuredContent.created === true`
服务端已直接通过 `ConversationService/CreateConversation` 创建成功。向用户简洁汇报：
- 分叉源轮次（第 `forkTurnIndex` 轮 / 共 `totalTurns` 轮）
- 新会话标题与可点击链接：`[<title>](conversation://<newConversationId>)`
- 若创建了 Git Worktree，附带 Worktree 路径与分支名

### 情况 B：`structuredContent.needsClientCreate === true`
说明 MCP 子进程中未注入 `ANTIGRAVITY_LS_ADDRESS` / `ANTIGRAVITY_CSRF_TOKEN`，改由 `run_command` 调用本地 `ConversationService/CreateConversation` 完成创建：

1. 将 `structuredContent.promptText` 写入临时 JSON 请求体文件（例如 `/tmp/fork_req.json`），包含：
   - `title`: `structuredContent.suggestedTitle`
   - `model`: `structuredContent.model`（默认 `"pro"`）
   - `tags`: `["forked"]`
   - `projectId`: `$ANTIGRAVITY_PROJECT_ID`（如果环境变量非空）
   - `prompt`: `[{"text": <promptText>}]`
2. 使用 `curl` 调用 `http://$ANTIGRAVITY_LS_ADDRESS/product.v1.ConversationService/CreateConversation`（携带 `-H "Content-Type: application/json"`、`-H "Connect-Protocol-Version: 1"`、`-H "x-antigravity-csrf-token: $ANTIGRAVITY_CSRF_TOKEN"`）。
   - 先在标准沙盒模式下执行；若因沙盒阻止访问本地端口而失败，再用 `BypassSandbox: true` 仅重跑该 `curl` 命令（保持 `toolSummary` 一致）。
3. 拿到返回的新 `conversation.id` 后，调用 `record_fork_history` 记录本次分叉，并用 `[<title>](conversation://<id>)` 向用户汇报完成结果，最后清理 `/tmp/fork_req.json`。
