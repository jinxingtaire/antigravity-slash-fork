#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import readline from 'node:readline';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {
  parseTranscriptTurns,
  resolveTranscriptPath,
  listConversationArtifacts,
  listConversationsFromBrain,
  resolveDefaultForkTurn,
  buildForkContextPrompt,
} from './transcript.mjs';

const execFileAsync = promisify(execFile);

const SERVER_INFO = { name: 'conversation-fork', version: '1.0.0' };

function parseArgs(argv) {
  let dataDir = null;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg.startsWith('--data_dir=')) {
      dataDir = arg.slice('--data_dir='.length);
    } else if (arg === '--data_dir' && argv[i + 1]) {
      dataDir = argv[i + 1];
      i += 1;
    }
  }
  return { dataDir };
}

const { dataDir: DATA_DIR } = parseArgs(process.argv.slice(2));
const STATE_FILE = DATA_DIR ? path.join(DATA_DIR, 'state.json') : null;

function loadState() {
  const defaults = {
    defaultMode: 'hybrid',
    defaultModel: 'pro',
    recentForks: [],
  };
  if (!STATE_FILE) return defaults;
  try {
    if (fs.existsSync(STATE_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
      return {
        ...defaults,
        ...parsed,
        recentForks: Array.isArray(parsed.recentForks) ? parsed.recentForks.slice(0, 30) : [],
      };
    }
  } catch {
    // Fallback to defaults on corrupt state.
  }
  return defaults;
}

function saveState(nextState) {
  if (!STATE_FILE) return;
  try {
    fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
    fs.writeFileSync(STATE_FILE, JSON.stringify(nextState, null, 2), 'utf8');
  } catch {
    // Non-fatal if persistence fails.
  }
}

let appState = loadState();

function getAppDataDir() {
  return process.env.ANTIGRAVITY_APP_DATA_DIR || path.join(os.homedir(), '.gemini', 'antigravity');
}

function getBrainDir() {
  return path.join(getAppDataDir(), 'brain');
}

function resolveTargetConversationId(requestedId) {
  if (requestedId && typeof requestedId === 'string' && requestedId.trim()) {
    return requestedId.trim();
  }
  if (process.env.ANTIGRAVITY_CONVERSATION_ID) {
    return process.env.ANTIGRAVITY_CONVERSATION_ID;
  }
  const convs = listConversationsFromBrain(getBrainDir(), { limit: 1 });
  return convs[0]?.id || null;
}

function getLsConnectionInfo() {
  const address = process.env.ANTIGRAVITY_LS_ADDRESS || '';
  const csrf = process.env.ANTIGRAVITY_CSRF_TOKEN || '';
  return {
    available: Boolean(address && csrf),
    address,
    csrf,
    projectId: process.env.ANTIGRAVITY_PROJECT_ID || '',
  };
}

async function callConversationService(method, body) {
  const { available, address, csrf } = getLsConnectionInfo();
  if (!available) {
    throw new Error('当前 MCP 进程未注入 ANTIGRAVITY_LS_ADDRESS / ANTIGRAVITY_CSRF_TOKEN');
  }
  const res = await fetch(`http://${address}/product.v1.ConversationService/${method}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Connect-Protocol-Version': '1',
      'x-antigravity-csrf-token': csrf,
    },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`ConversationService/${method} 返回 HTTP ${res.status}: ${text}`);
  }
  try {
    return JSON.parse(text);
  } catch {
    return { raw: text };
  }
}

async function createGitWorktreeIfRequested({ createWorktree, repoPath, branchName }) {
  if (!createWorktree) return null;
  const targetRepo = (repoPath || process.cwd() || '').trim();
  if (!targetRepo || targetRepo === '/' || !fs.existsSync(targetRepo)) {
    throw new Error('创建 Git Worktree 需要有效的本地 Git 仓库路径');
  }

  const { stdout: topLevelOut } = await execFileAsync('git', ['-C', targetRepo, 'rev-parse', '--show-toplevel']);
  const gitRoot = topLevelOut.trim();
  if (!gitRoot) {
    throw new Error(`目录不是 Git 仓库：${targetRepo}`);
  }

  const shortId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const safeBranch = (branchName && branchName.trim())
    ? branchName.trim().replace(/[^a-zA-Z0-9._/-]/g, '-')
    : `fork/${shortId}`;
  const repoName = path.basename(gitRoot);
  const worktreePath = path.join(path.dirname(gitRoot), `${repoName}-fork-${shortId}`);

  await execFileAsync('git', ['-C', gitRoot, 'worktree', 'add', '-b', safeBranch, worktreePath]);
  return {
    gitRoot,
    worktreePath,
    branchName: safeBranch,
  };
}

const TOOLS = [
  {
    name: 'get_conversation_turns',
    title: '读取会话轮次摘要',
    description: '读取指定或当前会话的轮次列表（用于确认可分叉的历史轮次编号与内容摘要）。',
    inputSchema: {
      type: 'object',
      properties: {
        conversationId: {
          type: 'string',
          description: '可选：源会话 ID；省略时自动读取当前或最近会话。',
        },
      },
    },
  },
  {
    name: 'fork_conversation',
    title: '从指定轮次 Fork 新会话',
    description:
      '供 /fork 指令调用：从指定会话的指定轮次（默认为最新已完成轮次）提取继承上下文，创建新的独立分支会话；当 MCP 进程无法直连 ConversationService 时，返回可直接创建会话的完整上下文载荷。',
    inputSchema: {
      type: 'object',
      properties: {
        conversationId: {
          type: 'string',
          description: '源会话 ID；省略时自动使用当前或最近会话。',
        },
        turnIndex: {
          type: 'number',
          description: '从第几轮开始 Fork（1-based）；省略时默认从最新已完成轮次 Fork。',
        },
        branchPrompt: {
          type: 'string',
          description: '可选：新分支会话中要探索的新方向或附加指令。',
        },
        mode: {
          type: 'string',
          enum: ['hybrid', 'full', 'summary'],
          description: '上下文继承模式：hybrid（默认，近期原文+早期精简）、full（尽可能保留原文）、summary（精简交接）。',
        },
        title: {
          type: 'string',
          description: '可选：新会话自定义标题。',
        },
        model: {
          type: 'string',
          description: '可选：新会话模型（如 flash、pro、flash_lite）。',
        },
        projectId: {
          type: 'string',
          description: '可选：目标项目 ID。',
        },
        createWorktree: {
          type: 'boolean',
          description: '可选：是否为该分支同时创建一个隔离的 Git Worktree。',
        },
        repoPath: {
          type: 'string',
          description: '可选：创建 Git Worktree 时的源仓库路径。',
        },
        branchName: {
          type: 'string',
          description: '可选：新建 Git Worktree 的分支名。',
        },
      },
    },
  },
  {
    name: 'record_fork_history',
    title: '记录分叉结果',
    description: '当外部脚本完成分叉会话创建后，保存分叉记录。',
    inputSchema: {
      type: 'object',
      properties: {
        sourceConversationId: { type: 'string' },
        newConversationId: { type: 'string' },
        forkTurnIndex: { type: 'number' },
        title: { type: 'string' },
        method: { type: 'string' },
      },
    },
  },
];

async function handleToolCall(name, args = {}) {
  if (name === 'get_conversation_turns') {
    const brainDir = getBrainDir();
    const targetId = resolveTargetConversationId(args.conversationId);
    if (!targetId) {
      return {
        isError: true,
        content: [{ type: 'text', text: '未找到可用的会话 ID。' }],
      };
    }
    const transcriptPath = resolveTranscriptPath(brainDir, targetId);
    const turns = parseTranscriptTurns(transcriptPath);
    const defaultTurnIndex = resolveDefaultForkTurn(turns);
    const summaryLines = turns.map(
      (t) => `- 第 ${t.turnIndex} 轮: ${t.userText.replace(/\s+/g, ' ').slice(0, 80)}`
    );
    return {
      content: [
        {
          type: 'text',
          text: `会话 ${targetId} 共 ${turns.length} 轮（默认分叉点：第 ${defaultTurnIndex} 轮）：\n${summaryLines.join('\n')}`,
        },
      ],
      structuredContent: {
        conversationId: targetId,
        defaultTurnIndex,
        turns: turns.map((t) => ({
          turnIndex: t.turnIndex,
          createdAt: t.createdAt,
          userPreview: t.userText.replace(/\s+/g, ' ').slice(0, 120),
          hasAssistantReply: t.hasAssistantReply,
          isForkCommand: t.isForkCommand,
        })),
      },
    };
  }

  if (name === 'fork_conversation') {
    const brainDir = getBrainDir();
    const targetId = resolveTargetConversationId(args.conversationId);
    if (!targetId) {
      return {
        isError: true,
        content: [{ type: 'text', text: '未找到可用的源会话 ID。' }],
      };
    }

    const transcriptPath = resolveTranscriptPath(brainDir, targetId);
    const turns = parseTranscriptTurns(transcriptPath);
    if (turns.length === 0) {
      return {
        isError: true,
        content: [{ type: 'text', text: `源会话 ${targetId} 暂无可解析的对话轮次日志。` }],
      };
    }

    const requestedTurn =
      typeof args.turnIndex === 'number' && args.turnIndex >= 1
        ? args.turnIndex
        : resolveDefaultForkTurn(turns);

    const worktreeInfo = await createGitWorktreeIfRequested({
      createWorktree: Boolean(args.createWorktree),
      repoPath: args.repoPath,
      branchName: args.branchName,
    });

    const artifacts = listConversationArtifacts(brainDir, targetId);
    const mode = ['hybrid', 'full', 'summary'].includes(args.mode) ? args.mode : appState.defaultMode;
    const sourceTitle = (turns[0]?.userText || '').replace(/\s+/g, ' ').slice(0, 60) || targetId;

    const built = buildForkContextPrompt({
      conversationId: targetId,
      sourceTitle,
      turns,
      forkTurnIndex: requestedTurn,
      branchPrompt: args.branchPrompt || '',
      mode,
      artifacts,
      worktreeInfo,
    });

    const finalTitle = (args.title && args.title.trim()) || built.suggestedTitle;
    const model = (args.model && args.model.trim()) || appState.defaultModel || 'pro';
    const projectId = (args.projectId && args.projectId.trim()) || getLsConnectionInfo().projectId || undefined;

    let created = false;
    let newConversationId = null;
    let createError = null;

    if (getLsConnectionInfo().available) {
      try {
        const body = {
          title: finalTitle,
          model,
          tags: ['forked', `fork-turn-${built.forkTurnIndex}`],
          prompt: [{ text: built.promptText }],
        };
        if (projectId) {
          body.projectId = projectId;
        }
        const resp = await callConversationService('CreateConversation', body);
        newConversationId = resp?.conversation?.id || null;
        created = Boolean(newConversationId);
      } catch (err) {
        createError = err instanceof Error ? err.message : String(err);
      }
    } else {
      createError = 'MCP server 环境变量未包含 ANTIGRAVITY_LS_ADDRESS / ANTIGRAVITY_CSRF_TOKEN';
    }

    if (created) {
      appState.recentForks = [
        {
          sourceConversationId: targetId,
          newConversationId,
          forkTurnIndex: built.forkTurnIndex,
          title: finalTitle,
          method: 'ConversationService',
          createdAt: new Date().toISOString(),
          worktreePath: worktreeInfo?.worktreePath || null,
          branchName: worktreeInfo?.branchName || null,
        },
        ...(appState.recentForks || []),
      ].slice(0, 30);
      saveState(appState);

      return {
        content: [
          {
            type: 'text',
            text: `已从第 ${built.forkTurnIndex} 轮成功分裂出新会话：${finalTitle}（ID: ${newConversationId}）`,
          },
        ],
        structuredContent: {
          created: true,
          method: 'ConversationService',
          sourceConversationId: targetId,
          newConversationId,
          title: finalTitle,
          forkTurnIndex: built.forkTurnIndex,
          totalTurns: built.totalTurns,
          touchedFilesCount: built.touchedFilesCount,
          worktreeInfo,
        },
      };
    }

    return {
      content: [
        {
          type: 'text',
          text: `已生成第 ${built.forkTurnIndex} 轮的 Fork 上下文载荷（标题：${finalTitle}）。${createError ? `说明：${createError}` : ''}`,
        },
      ],
      structuredContent: {
        created: false,
        needsClientCreate: true,
        createError,
        sourceConversationId: targetId,
        suggestedTitle: finalTitle,
        model,
        projectId: projectId || null,
        forkTurnIndex: built.forkTurnIndex,
        totalTurns: built.totalTurns,
        touchedFilesCount: built.touchedFilesCount,
        promptText: built.promptText,
        worktreeInfo,
      },
    };
  }

  if (name === 'record_fork_history') {
    appState.recentForks = [
      {
        sourceConversationId: args.sourceConversationId || null,
        newConversationId: args.newConversationId || null,
        forkTurnIndex: args.forkTurnIndex || null,
        title: args.title || 'Fork 会话',
        method: args.method || 'ConversationService',
        createdAt: new Date().toISOString(),
      },
      ...(appState.recentForks || []),
    ].slice(0, 30);
    saveState(appState);
    return {
      content: [{ type: 'text', text: '已记录 Fork 历史' }],
      structuredContent: { ok: true },
    };
  }

  return {
    isError: true,
    content: [{ type: 'text', text: `未知工具：${name}` }],
  };
}

function sendResponse(id, result) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, result })}\n`);
}

function sendError(id, code, message) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } })}\n`);
}

async function handleMessage(msg) {
  if (!msg || typeof msg !== 'object') return;
  const { id, method, params } = msg;
  if (id === undefined || id === null) return;

  try {
    if (method === 'initialize') {
      const protocolVersion = params?.protocolVersion || '2025-03-26';
      sendResponse(id, {
        protocolVersion,
        capabilities: {
          tools: {},
        },
        serverInfo: SERVER_INFO,
      });
      return;
    }

    if (method === 'ping') {
      sendResponse(id, {});
      return;
    }

    if (method === 'tools/list') {
      sendResponse(id, { tools: TOOLS });
      return;
    }

    if (method === 'tools/call') {
      const result = await handleToolCall(params?.name, params?.arguments || {});
      sendResponse(id, result);
      return;
    }

    sendError(id, -32601, `Method not found: ${method}`);
  } catch (err) {
    if (method === 'tools/call') {
      sendResponse(id, {
        isError: true,
        content: [{ type: 'text', text: err instanceof Error ? err.message : String(err) }],
      });
      return;
    }
    sendError(id, -32603, err instanceof Error ? err.message : String(err));
  }
}

const rl = readline.createInterface({
  input: process.stdin,
  crlfDelay: Infinity,
});

rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch (err) {
    process.stderr.write(`Invalid JSON-RPC input: ${err}\n`);
    return;
  }
  handleMessage(parsed);
});
