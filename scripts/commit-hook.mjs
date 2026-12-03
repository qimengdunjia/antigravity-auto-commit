import { spawnSync } from 'node:child_process';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const MAX_STATUS_LINES = 200;
const INJECTED_PROMPT_PREFIX =
  'Generate a commit message for the following file changes, which are likely relevant to this conversation.';

function readStdin() {
  return new Promise((resolve) => {
    let raw = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => {
      raw += chunk;
    });
    process.stdin.on('end', () => resolve(raw));
  });
}

function getStateDir() {
  const base = process.env.PLUGIN_DATA || join(tmpdir(), 'agy-auto-commit');
  const dir = join(base, 'turns');
  mkdirSync(dir, { recursive: true });
  return dir;
}

function logEvent(event, detail) {
  try {
    const base = process.env.PLUGIN_DATA || join(tmpdir(), 'agy-auto-commit');
    mkdirSync(base, { recursive: true });
    appendFileSync(
      join(base, 'auto-commit.log'),
      `${new Date().toISOString()} [${event}] ${detail}\n`,
      'utf8'
    );
  } catch {
    // Ignore logging errors
  }
}

function resolveTranscriptPath(payload) {
  if (payload.transcriptPath && existsSync(payload.transcriptPath)) {
    return payload.transcriptPath;
  }
  if (payload.artifactDirectoryPath) {
    const fallback = join(payload.artifactDirectoryPath, '.system_generated', 'logs', 'transcript.jsonl');
    if (existsSync(fallback)) return fallback;
  }
  return payload.transcriptPath || '';
}

function sanitizeId(id) {
  return String(id || 'default').replace(/[^a-zA-Z0-9._-]/g, '_');
}

function getStatePath(conversationId) {
  return join(getStateDir(), `${sanitizeId(conversationId)}.json`);
}

function loadState(conversationId) {
  const p = getStatePath(conversationId);
  if (!existsSync(p)) return null;
  try {
    return JSON.parse(readFileSync(p, 'utf8'));
  } catch {
    return null;
  }
}

function saveState(conversationId, state) {
  writeFileSync(getStatePath(conversationId), JSON.stringify(state, null, 2), 'utf8');
}

function clearState(conversationId) {
  const p = getStatePath(conversationId);
  try {
    if (existsSync(p)) rmSync(p, { force: true });
  } catch {
    // Ignore cleanup errors
  }
}

function extractUserRequestText(lastUserInput) {
  if (typeof lastUserInput !== 'string') return '';
  let text = lastUserInput;
  const reqMatch = text.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/);
  if (reqMatch) {
    text = reqMatch[1];
  }
  return text.trim();
}

/**
 * Parse whether lastUserInput is a /commit (or /<plugin>:commit) slash command.
 * Supports both raw input and <USER_REQUEST>...</USER_REQUEST> wrapped input.
 */
function parseSlashCommit(lastUserInput) {
  const text = extractUserRequestText(lastUserInput);
  if (!text) return null;
  const cmdMatch = text.match(/^\/(?:[a-z0-9_-]+:)?commit(?:\s+([\s\S]*))?$/i);
  if (!cmdMatch) return null;
  return { extraNote: (cmdMatch[1] || '').trim() };
}

/**
 * After PreInvocation injects a userMessage step, Antigravity updates
 * payload.lastUserInput to that injected commit prompt. Recognize both
 * the original /commit command and the injected prompt as the active commit turn.
 */
function isActiveCommitTurnInput(lastUserInput) {
  if (parseSlashCommit(lastUserInput)) return true;
  const text = extractUserRequestText(lastUserInput);
  return text.startsWith(INJECTED_PROMPT_PREFIX);
}

function normalizePath(p) {
  if (!p || typeof p !== 'string') return '';
  if (p.startsWith('file://')) {
    try {
      return fileURLToPath(p);
    } catch {
      return p;
    }
  }
  return p;
}

function runGit(args, cwd, input = undefined) {
  return spawnSync('git', args, {
    cwd,
    input,
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: 10 * 1024 * 1024,
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: '0',
    },
  });
}

function findGitRepoRoot(payload) {
  const candidates = [];
  if (payload.cwd) candidates.push(normalizePath(payload.cwd));
  if (Array.isArray(payload.workspacePaths)) {
    for (const wp of payload.workspacePaths) {
      const norm = normalizePath(wp);
      if (norm && !candidates.includes(norm)) candidates.push(norm);
    }
  }

  for (const dir of candidates) {
    if (!dir || !existsSync(dir)) continue;
    const res = runGit(['rev-parse', '--show-toplevel'], dir);
    if (res.status === 0 && res.stdout.trim()) {
      return res.stdout.trim();
    }
  }
  return null;
}

function getFileChangeList(repoRoot) {
  const res = runGit(['-c', 'core.quotepath=false', 'status', '--porcelain=v1', '-uall'], repoRoot);
  if (res.status !== 0) {
    throw new Error((res.stderr || res.stdout || 'git status failed').trim());
  }
  const lines = res.stdout
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0);
  if (lines.length === 0) return '';
  if (lines.length <= MAX_STATUS_LINES) {
    return lines.join('\n');
  }
  const kept = lines.slice(0, MAX_STATUS_LINES);
  kept.push(`... and ${lines.length - MAX_STATUS_LINES} more changed files`);
  return kept.join('\n');
}

function buildCommitPrompt(fileChangeList, extraNote) {
  const parts = [
    'Generate a commit message for the following file changes, which are likely relevant to this conversation. Both staged and unstaged changes are being committed.',
    fileChangeList,
    'Base the commit message on your knowledge of these changes from the conversation so far, to the extent possible:',
    '- Summarize what the change accomplishes at a high level.',
    '- Focus on WHY the change is being made—the underlying problem, motivation, constraints, and rationale behind key decisions discussed in the conversation—rather than merely listing or narrating the modified files.',
    'Your tools are disabled. You cannot read files, write files, run commands, search, or take any actions.',
    'Respond with ONLY the raw commit message text exactly as it should be committed, with no surrounding commentary, filler text, or extra formatting like code fences.',
  ];
  if (extraNote) {
    parts.push(`Additional user preference: ${extraNote}`);
  }
  return parts.join('\n');
}

function readTranscriptEntries(transcriptPath) {
  if (!transcriptPath || !existsSync(transcriptPath)) return [];
  const raw = readFileSync(transcriptPath, 'utf8');
  const lines = raw.split(/\r?\n/).filter((l) => l.trim().length > 0);
  const entries = [];
  for (let i = 0; i < lines.length; i++) {
    try {
      entries.push({ lineIdx: i, data: JSON.parse(lines[i]) });
    } catch {
      // Skip malformed partial lines if any
    }
  }
  return entries;
}

function getFullContentIfTruncated(transcriptPath, lineIdx, entry) {
  const truncated = Array.isArray(entry.truncated_fields) && entry.truncated_fields.includes('content');
  if (!truncated || !transcriptPath) return entry.content || '';
  const fullPath = join(dirname(transcriptPath), 'transcript_full.jsonl');
  if (!existsSync(fullPath)) return entry.content || '';
  try {
    const lines = readFileSync(fullPath, 'utf8').split(/\r?\n/).filter((l) => l.trim().length > 0);
    if (lineIdx < lines.length) {
      const fullEntry = JSON.parse(lines[lineIdx]);
      if (typeof fullEntry.content === 'string') return fullEntry.content;
    }
  } catch {
    // Fall back to compact transcript content
  }
  return entry.content || '';
}

function getTranscriptLineCount(transcriptPath) {
  return readTranscriptEntries(transcriptPath).length;
}

function extractCommitMessageFromTranscript(transcriptPath, preTranscriptLineCount) {
  const entries = readTranscriptEntries(transcriptPath);
  const minIndex = typeof preTranscriptLineCount === 'number' ? preTranscriptLineCount : 0;

  for (let i = entries.length - 1; i >= minIndex; i--) {
    const { lineIdx, data } = entries[i];
    if (data.type === 'USER_INPUT') {
      // Reached the injected/user prompt without seeing a model reply after it yet
      break;
    }
    if (data.type !== 'PLANNER_RESPONSE') continue;
    if (Array.isArray(data.tool_calls) && data.tool_calls.length > 0) {
      // This invocation attempted a tool call; wait for the final text-only response
      return null;
    }
    const content = getFullContentIfTruncated(transcriptPath, lineIdx, data);
    if (typeof content === 'string' && content.trim().length > 0) {
      return cleanCommitMessage(content);
    }
  }
  return null;
}

function cleanCommitMessage(raw) {
  let msg = raw.trim();
  // Strip accidental wrapping markdown code fences if the model included them
  const fenceMatch = msg.match(/^```[^\r\n]*\r?\n([\s\S]*?)\r?\n```$/);
  if (fenceMatch) {
    msg = fenceMatch[1].trim();
  }
  return msg;
}

function performGitCommit(repoRoot, commitMessage) {
  const addRes = runGit(['add', '-A'], repoRoot);
  if (addRes.status !== 0) {
    return {
      ok: false,
      error: `执行 git add -A 失败：${(addRes.stderr || addRes.stdout || `退出码 ${addRes.status}`).trim()}`,
    };
  }

  const commitRes = runGit(['commit', '-F', '-'], repoRoot, commitMessage);
  if (commitRes.status !== 0) {
    return {
      ok: false,
      error: `执行 git commit 失败：${(commitRes.stderr || commitRes.stdout || `退出码 ${commitRes.status}`).trim()}`,
    };
  }

  const shaRes = runGit(['rev-parse', '--short', 'HEAD'], repoRoot);
  const sha = shaRes.status === 0 ? shaRes.stdout.trim() : '';
  const summary = (commitRes.stdout || '').trim();
  return {
    ok: true,
    sha,
    summary,
  };
}

function handlePreInvocation(payload) {
  const convId = payload.conversationId;
  const parsed = parseSlashCommit(payload.lastUserInput);
  const existing = loadState(convId);

  if (!parsed) {
    // If PreInvocation fires again inside the same /commit turn after injecting userMessage,
    // keep the active state without re-injecting.
    if (existing && existing.status === 'awaiting_message' && isActiveCommitTurnInput(payload.lastUserInput)) {
      return {};
    }
    // Normal turn: clear any leftover state from an earlier aborted /commit turn
    clearState(convId);
    return {};
  }

  const initialNumSteps = typeof payload.initialNumSteps === 'number' ? payload.initialNumSteps : 0;
  const turnKey = `${convId}:${initialNumSteps}`;

  if (existing && existing.turnKey === turnKey) {
    // Already injected prompt in this turn
    return {};
  }

  const repoRoot = findGitRepoRoot(payload);
  if (!repoRoot) {
    clearState(convId);
    return {
      injectSteps: [
        {
          errorMessage: {
            userMessage: '`/commit` 失败：当前工作区不是 Git 仓库。',
          },
        },
      ],
      terminationBehavior: 'terminate',
    };
  }

  let fileChangeList;
  try {
    fileChangeList = getFileChangeList(repoRoot);
  } catch (err) {
    clearState(convId);
    return {
      injectSteps: [
        {
          errorMessage: {
            userMessage: `\`/commit\` 获取文件变更列表失败：${err.message}`,
          },
        },
      ],
      terminationBehavior: 'terminate',
    };
  }

  if (!fileChangeList) {
    clearState(convId);
    return {
      injectSteps: [
        {
          errorMessage: {
            userMessage: '`/commit` 跳过：当前 Git 仓库没有未提交的变更（工作区干净）。',
          },
        },
      ],
      terminationBehavior: 'terminate',
    };
  }

  const transcriptPath = resolveTranscriptPath(payload);
  const preTranscriptLineCount = getTranscriptLineCount(transcriptPath);
  saveState(convId, {
    turnKey,
    status: 'awaiting_message',
    repoRoot,
    initialNumSteps,
    preTranscriptLineCount,
    createdAt: new Date().toISOString(),
  });
  logEvent('PreInvocation', `conv=${convId} repo=${repoRoot} preLines=${preTranscriptLineCount}`);

  const prompt = buildCommitPrompt(fileChangeList, parsed.extraNote);
  return {
    injectSteps: [
      {
        userMessage: prompt,
      },
    ],
  };
}

function handlePostInvocation(payload) {
  const convId = payload.conversationId;
  const state = loadState(convId);
  if (!state || state.status !== 'awaiting_message') {
    return {};
  }
  if (!isActiveCommitTurnInput(payload.lastUserInput)) {
    clearState(convId);
    return {};
  }

  const transcriptPath = resolveTranscriptPath(payload);
  const commitMessage = extractCommitMessageFromTranscript(
    transcriptPath,
    state.preTranscriptLineCount ?? 0
  );
  if (!commitMessage) {
    const curLines = getTranscriptLineCount(transcriptPath);
    logEvent(
      'PostInvocation',
      `conv=${convId} no final message yet (curLines=${curLines} preLines=${state.preTranscriptLineCount ?? 0} transcript=${transcriptPath})`
    );
    // Either the model called a tool or transcript not yet flushed
    return {};
  }

  const result = performGitCommit(state.repoRoot, commitMessage);
  logEvent('PostInvocation', `conv=${convId} commit ok=${result.ok} sha=${result.sha || ''} err=${result.error || ''}`);
  saveState(convId, {
    ...state,
    status: result.ok ? 'committed' : 'failed',
    result,
    completedAt: new Date().toISOString(),
  });

  if (!result.ok) {
    return {
      injectSteps: [
        {
          errorMessage: {
            userMessage: `自动执行 \`git commit\` 失败：\n${result.error}`,
          },
        },
      ],
      terminationBehavior: 'terminate',
    };
  }

  const subject = commitMessage.split(/\r?\n/)[0];
  const notice = [
    `[auto-commit] Git 提交成功（${result.sha || 'HEAD'}）。`,
    `提交标题：${subject}`,
    result.summary ? `\n${result.summary}` : '',
  ]
    .filter(Boolean)
    .join('\n');

  return {
    injectSteps: [
      {
        systemMessage: {
          systemMessage: notice,
        },
      },
    ],
    terminationBehavior: 'terminate',
  };
}

function handleStop(payload) {
  const convId = payload.conversationId;
  const state = loadState(convId);
  if (!state) {
    return {};
  }

  if (state.status === 'committed' || state.status === 'failed') {
    clearState(convId);
    return {};
  }

  // Only attempt fallback commit on normal NO_TOOL_CALL completion
  if (
    state.status === 'awaiting_message' &&
    payload.terminationReason === 'NO_TOOL_CALL' &&
    isActiveCommitTurnInput(payload.lastUserInput)
  ) {
    const transcriptPath = resolveTranscriptPath(payload);
    const commitMessage = extractCommitMessageFromTranscript(
      transcriptPath,
      state.preTranscriptLineCount ?? 0
    );
    if (commitMessage) {
      const result = performGitCommit(state.repoRoot, commitMessage);
      logEvent('Stop', `conv=${convId} fallback commit ok=${result.ok} sha=${result.sha || ''} err=${result.error || ''}`);
      if (!result.ok) {
        process.stderr.write(`[auto-commit] fallback git commit failed: ${result.error}\n`);
      }
    } else {
      const curLines = getTranscriptLineCount(transcriptPath);
      logEvent(
        'Stop',
        `conv=${convId} fallback found no message (curLines=${curLines} preLines=${state.preTranscriptLineCount ?? 0} transcript=${transcriptPath})`
      );
    }
  }

  clearState(convId);
  return {};
}

async function main() {
  const eventArg = process.argv[2] || '';
  const raw = await readStdin();
  let payload = {};
  try {
    payload = raw.trim() ? JSON.parse(raw) : {};
  } catch {
    payload = {};
  }

  const eventName = eventArg || payload.hookEventName || '';
  let output = {};

  try {
    if (eventName === 'PreInvocation') {
      output = handlePreInvocation(payload);
    } else if (eventName === 'PostInvocation') {
      output = handlePostInvocation(payload);
    } else if (eventName === 'Stop') {
      output = handleStop(payload);
    }
  } catch (err) {
    process.stderr.write(`[auto-commit] hook error (${eventName}): ${err.message}\n`);
    output = {};
  }

  process.stdout.write(`${JSON.stringify(output)}\n`);
}

main();
