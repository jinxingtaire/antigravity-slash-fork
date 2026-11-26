import fs from 'node:fs';
import path from 'node:path';

/**
 * Strip Antigravity wrapper tags (<USER_REQUEST>, <ADDITIONAL_METADATA>, etc.)
 * from a raw USER_INPUT content string.
 */
export function cleanUserContent(raw) {
  if (!raw || typeof raw !== 'string') return '';
  const reqMatch = raw.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/);
  if (reqMatch) {
    return reqMatch[1].trim();
  }
  return raw
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/g, '')
    .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/g, '')
    .trim();
}

function unquoteArg(val) {
  if (typeof val !== 'string') return '';
  const trimmed = val.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    try {
      return String(JSON.parse(trimmed));
    } catch {
      return trimmed.slice(1, -1);
    }
  }
  return trimmed;
}

function extractTouchedFiles(toolCalls) {
  const files = new Set();
  const pathKeys = ['Path', 'TargetFile', 'AbsolutePath', 'path', 'file', 'ScriptPath'];
  for (const tc of toolCalls || []) {
    const args = tc?.args;
    if (!args || typeof args !== 'object') continue;
    for (const key of pathKeys) {
      if (typeof args[key] === 'string' && args[key].trim()) {
        const cleaned = unquoteArg(args[key]);
        if (cleaned.startsWith('/') || cleaned.startsWith('~')) {
          files.add(cleaned);
        }
      }
    }
  }
  return [...files];
}

/**
 * Parse a conversation's transcript.jsonl into structured user/assistant turns.
 */
export function parseTranscriptTurns(transcriptPath) {
  if (!transcriptPath || !fs.existsSync(transcriptPath)) {
    return [];
  }
  const raw = fs.readFileSync(transcriptPath, 'utf8');
  const lines = raw.split(/\r?\n/);
  const turns = [];
  let current = null;

  const finalizeCurrent = () => {
    if (!current) return;
    const assistantText = current.assistantParts.join('\n\n').trim();
    const isForkCommand = /^\s*\/fork\b/i.test(current.userText);
    turns.push({
      turnIndex: turns.length + 1,
      stepStart: current.stepStart,
      stepEnd: current.stepEnd,
      createdAt: current.createdAt,
      userText: current.userText,
      assistantText,
      hasAssistantReply: assistantText.length > 0,
      isForkCommand,
      toolCounts: current.toolCounts,
      touchedFiles: [...current.touchedFiles],
    });
    current = null;
  };

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let step;
    try {
      step = JSON.parse(trimmed);
    } catch {
      continue;
    }

    const stepIndex = typeof step.step_index === 'number' ? step.step_index : null;
    if (step.source === 'USER_EXPLICIT' && step.type === 'USER_INPUT') {
      finalizeCurrent();
      current = {
        stepStart: stepIndex,
        stepEnd: stepIndex,
        createdAt: step.created_at || null,
        userText: cleanUserContent(step.content || ''),
        assistantParts: [],
        toolCounts: {},
        touchedFiles: new Set(),
      };
      continue;
    }

    if (!current) continue;
    if (stepIndex !== null) current.stepEnd = stepIndex;

    if (step.source === 'MODEL' && step.type === 'PLANNER_RESPONSE') {
      const content = typeof step.content === 'string' ? step.content.trim() : '';
      if (content && !current.assistantParts.includes(content)) {
        current.assistantParts.push(content);
      }
      if (Array.isArray(step.tool_calls)) {
        for (const tc of step.tool_calls) {
          const toolName = tc?.name;
          if (toolName) {
            current.toolCounts[toolName] = (current.toolCounts[toolName] || 0) + 1;
          }
        }
        for (const fp of extractTouchedFiles(step.tool_calls)) {
          current.touchedFiles.add(fp);
        }
      }
    }
  }

  finalizeCurrent();
  return turns;
}

/**
 * Resolve transcript file path for a conversation ID inside brainDir.
 */
export function resolveTranscriptPath(brainDir, conversationId) {
  if (!brainDir || !conversationId) return null;
  const base = path.join(brainDir, conversationId, '.system_generated', 'logs');
  const compact = path.join(base, 'transcript.jsonl');
  if (fs.existsSync(compact)) return compact;
  const full = path.join(base, 'transcript_full.jsonl');
  if (fs.existsSync(full)) return full;
  return null;
}

/**
 * List user-facing artifact files in a conversation's brain directory.
 */
export function listConversationArtifacts(brainDir, conversationId) {
  if (!brainDir || !conversationId) return [];
  const convRoot = path.join(brainDir, conversationId);
  if (!fs.existsSync(convRoot)) return [];
  const results = [];

  const walk = (dir, depth) => {
    if (depth > 3) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      if (entry.name.endsWith('.metadata.json') || entry.name.includes('.metadata.json.resolved')) {
        continue;
      }
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath, depth + 1);
      } else if (entry.isFile()) {
        results.push(fullPath);
      }
    }
  };

  walk(convRoot, 0);
  return results;
}

/**
 * Scan brainDir for conversations that have a transcript file.
 */
export function listConversationsFromBrain(brainDir, { currentConvId = null, limit = 30 } = {}) {
  if (!brainDir || !fs.existsSync(brainDir)) return [];
  let entries;
  try {
    entries = fs.readdirSync(brainDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const items = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
    const convId = entry.name;
    const transcriptPath = resolveTranscriptPath(brainDir, convId);
    if (!transcriptPath) continue;
    let mtimeMs = 0;
    try {
      mtimeMs = fs.statSync(transcriptPath).mtimeMs;
    } catch {
      mtimeMs = 0;
    }
    const turns = parseTranscriptTurns(transcriptPath);
    if (turns.length === 0) continue;

    const firstUser = turns[0]?.userText || '';
    const lastTurn = turns[turns.length - 1];
    const previewTitle = firstUser.replace(/\s+/g, ' ').slice(0, 60) || convId;
    items.push({
      id: convId,
      title: previewTitle,
      turnCount: turns.length,
      updatedAtMs: mtimeMs,
      updatedAt: mtimeMs ? new Date(mtimeMs).toISOString() : null,
      lastUserPreview: (lastTurn?.userText || '').replace(/\s+/g, ' ').slice(0, 80),
      isCurrent: Boolean(currentConvId && convId === currentConvId),
      transcriptPath,
    });
  }

  items.sort((a, b) => {
    if (a.isCurrent !== b.isCurrent) return a.isCurrent ? -1 : 1;
    return b.updatedAtMs - a.updatedAtMs;
  });

  return items.slice(0, limit);
}

function truncateText(text, maxLen) {
  if (!text) return '';
  if (text.length <= maxLen) return text;
  return `${text.slice(0, maxLen).trimEnd()}\n... [已截断，原长 ${text.length} 字符]`;
}

/**
 * Pick the effective fork turn index: if omitted, pick the latest completed turn
 * (ignoring a trailing /fork command turn that hasn't replied yet).
 */
export function resolveDefaultForkTurn(turns) {
  if (!Array.isArray(turns) || turns.length === 0) return 0;
  for (let i = turns.length - 1; i >= 0; i -= 1) {
    const t = turns[i];
    if (t.isForkCommand && !t.hasAssistantReply) continue;
    return t.turnIndex;
  }
  return turns[turns.length - 1].turnIndex;
}

/**
 * Build a clean, structured fork handoff prompt that preserves context up to forkTurnIndex.
 */
export function buildForkContextPrompt({
  conversationId,
  sourceTitle,
  turns,
  forkTurnIndex,
  branchPrompt = '',
  mode = 'hybrid',
  maxChars = 24000,
  artifacts = [],
  worktreeInfo = null,
}) {
  const safeTurn = Math.max(1, Math.min(forkTurnIndex || resolveDefaultForkTurn(turns), turns.length));
  const selectedTurns = turns.slice(0, safeTurn);

  const allTouchedFiles = new Set();
  for (const t of selectedTurns) {
    for (const f of t.touchedFiles || []) {
      allTouchedFiles.add(f);
    }
  }

  const lines = [];
  lines.push('# 会话分支上下文继承（Fork Handoff）');
  lines.push('');
  lines.push(`- **源会话 ID**：\`${conversationId}\``);
  if (sourceTitle) {
    lines.push(`- **源会话主题**：${sourceTitle}`);
  }
  lines.push(`- **分叉节点**：第 ${safeTurn} 轮（共 ${turns.length} 轮，仅继承第 1 ~ ${safeTurn} 轮上下文）`);
  lines.push(`- **继承模式**：\`${mode}\``);
  if (worktreeInfo?.worktreePath) {
    lines.push(`- **独立 Git Worktree 目录**：\`${worktreeInfo.worktreePath}\`（分支 \`${worktreeInfo.branchName}\`）`);
    lines.push('  > 请后续所有文件读取、修改与命令执行优先在该 Worktree 目录下进行，避免影响原工作区。');
  }
  lines.push('');

  if (allTouchedFiles.size > 0) {
    lines.push('## 已涉及的文件路径');
    for (const f of [...allTouchedFiles].slice(0, 30)) {
      lines.push(`- \`${f}\``);
    }
    lines.push('');
  }

  if (artifacts.length > 0) {
    lines.push('## 源会话产物文件');
    for (const a of artifacts.slice(0, 15)) {
      lines.push(`- \`${a}\``);
    }
    lines.push('');
  }

  lines.push('## 分叉点之前的历史对话');
  lines.push('');

  const recentVerbatimCount = mode === 'summary' ? 1 : mode === 'full' ? selectedTurns.length : 4;
  const verbatimStartIdx = Math.max(0, selectedTurns.length - recentVerbatimCount);
  const perTurnBudget = Math.max(1200, Math.floor((maxChars - 3000) / Math.max(1, selectedTurns.length)));

  for (let i = 0; i < selectedTurns.length; i += 1) {
    const t = selectedTurns[i];
    const isRecent = i >= verbatimStartIdx;
    lines.push(`### 第 ${t.turnIndex} 轮`);
    lines.push(`**用户**：${truncateText(t.userText || '(空)', isRecent ? 4000 : 1000)}`);
    if (t.assistantText) {
      const assistantCap = mode === 'full'
        ? Math.min(8000, perTurnBudget * 2)
        : isRecent
          ? Math.min(5000, Math.max(2200, perTurnBudget))
          : 700;
      lines.push(`**助手**：${truncateText(t.assistantText, assistantCap)}`);
    } else {
      lines.push('**助手**：*(本轮暂无助手文本回复)*');
    }
    if (t.touchedFiles && t.touchedFiles.length > 0) {
      lines.push(`*涉及文件：${t.touchedFiles.slice(0, 8).map((f) => `\`${path.basename(f)}\``).join('、')}*`);
    }
    lines.push('');
  }

  lines.push('---');
  lines.push('');
  if (branchPrompt && branchPrompt.trim()) {
    lines.push('## 新分支任务指令');
    lines.push('');
    lines.push(branchPrompt.trim());
  } else {
    lines.push('## 新分支启动说明');
    lines.push('');
    lines.push('这是从源会话上述节点分裂出的独立分支会话。请先简要确认你已完整继承上述上下文与当前所处进度（2-4 句话即可），然后等待我给出本分支的下一步具体指令。');
  }

  let promptText = lines.join('\n');
  if (promptText.length > maxChars + 4000) {
    promptText = `${promptText.slice(0, maxChars + 3500)}\n\n...[为控制首轮上下文长度已截断超长部分]`;
  }

  const baseTitle = (sourceTitle || turns[0]?.userText || conversationId)
    .replace(/\s+/g, ' ')
    .replace(/^\[Fork[^\]]*\]\s*/i, '')
    .slice(0, 36);
  const branchHint = branchPrompt && branchPrompt.trim()
    ? ` · ${branchPrompt.trim().replace(/\s+/g, ' ').slice(0, 20)}`
    : '';
  const suggestedTitle = `[Fork #${safeTurn}] ${baseTitle}${branchHint}`;

  return {
    promptText,
    suggestedTitle,
    forkTurnIndex: safeTurn,
    totalTurns: turns.length,
    touchedFilesCount: allTouchedFiles.size,
  };
}
