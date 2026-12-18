#!/usr/bin/env node
// Move a DeepSeek Harness (DSH) session and its subagent logs to another
// workspace. DSH has no official cross-workspace move API, so this rewrites
// each session header's cwd, relocates its log, and updates workspace.json.
// Run only while DSH is fully closed.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import readline from 'node:readline/promises';

const SESSION_FILE = 'session.v4.jsonl.zstd';
const ZSTD_MAGIC = 0xfd2fb528;
const DSH_HOME = path.resolve(process.env.DSH_HOME || path.join(os.homedir(), '.dsh'));
const WORKSPACE_FILE = path.join(DSH_HOME, 'storages', 'workspace.json');
const SESSIONS_ROOT = path.join(DSH_HOME, 'sessions');
const PROJCACHE_DIR = path.join(DSH_HOME, 'storages', 'session_projcache', 'sessions');
const DSH_PROCESS_NAME = (process.env.DSH_PROCESS_NAME || 'DeepSeek Harness').replace(/\.exe$/i, '');
const THIS_SCRIPT = path.resolve(process.argv[1]);

const USAGE = `用法:
  node migrate-session.mjs list [--workspace <工作区 id 或标题>]
  node migrate-session.mjs find <标题关键字>
  node migrate-session.mjs --session <会话 id> --to <工作区 id 或标题>
  node migrate-session.mjs --session <会话 id> --to <工作区 id 或标题> --apply [--yes]
  node migrate-session.mjs --restore <备份目录>

说明:
  - 不带 --apply 时只预演，不修改任何文件。
  - --apply 和 --restore 必须在 DSH 完全退出后执行；交互确认需输入 MIGRATE。
  - --no-subagents 不移动子代理日志（不推荐）。
  - --skip-process-check 仅供隔离测试/特殊环境使用。
环境变量:
  DSH_HOME          DSH 数据目录，默认 ~/.dsh
  DSH_PROCESS_NAME  Windows 桌面进程名，默认 DeepSeek Harness（不含 .exe）`;

function log(message = '') {
  process.stdout.write(message + '\n');
}

function fail(message) {
  throw new Error(message);
}

function usageFail() {
  log(USAGE);
  process.exit(1);
}

function parseArgs(argv) {
  const opts = {
    apply: false,
    yes: false,
    noSubagents: false,
    skipProcessCheck: false,
    session: undefined,
    to: undefined,
    restore: undefined,
    workspace: undefined,
    command: undefined,
    query: undefined,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--apply') opts.apply = true;
    else if (arg === '--yes') opts.yes = true;
    else if (arg === '--no-subagents') opts.noSubagents = true;
    else if (arg === '--skip-process-check') opts.skipProcessCheck = true;
    else if (arg === '--session' || arg === '--to' || arg === '--workspace' || arg === '--restore') {
      const value = argv[++i];
      if (value === undefined || value.startsWith('--')) fail(`参数 ${arg} 需要一个值`);
      opts[arg.slice(2)] = value;
    } else if (arg.startsWith('-')) {
      fail(`未知参数: ${arg}`);
    } else if (!opts.command) {
      opts.command = arg;
    } else if (opts.command === 'find') {
      opts.query = (opts.query ? `${opts.query} ` : '') + arg;
    } else {
      fail(`多余的位置参数: ${arg}`);
    }
  }
  return opts;
}

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function realOrResolved(input) {
  try {
    return fs.realpathSync.native(input);
  } catch {
    return path.resolve(input);
  }
}

function comparablePath(input) {
  const resolved = realOrResolved(input);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function samePath(a, b) {
  return comparablePath(a) === comparablePath(b);
}

// Mirrors projectKey() in dsh-session-persistence-jsonl: separator runs
// collapse to one '-', unsafe code units use uppercase ~XXXX, leading dashes
// are stripped, and the slug is capped at 251 code units.
function projectDirName(workspacePath) {
  let readable = '';
  let separatorRun = false;
  for (let i = 0; i < workspacePath.length; i++) {
    const code = workspacePath.charCodeAt(i);
    const ch = String.fromCharCode(code);
    if (ch === '/' || ch === '\\' || ch === ':') {
      if (!separatorRun) readable += '-';
      separatorRun = true;
    } else if (ch !== '~' && /^[A-Za-z0-9._-]$/.test(ch)) {
      readable += ch;
      separatorRun = false;
    } else {
      readable += '~' + code.toString(16).toUpperCase().padStart(4, '0');
      separatorRun = false;
    }
  }
  const slug = readable.replace(/^-+/, '') || 'root';
  return `--${slug.slice(0, 251)}--`;
}

function splitZstdFrames(buf, stopAfterFirst = false) {
  const frames = [];
  let off = 0;
  while (off < buf.length) {
    const start = off;
    if (off + 4 > buf.length) fail('zstd 帧被截断');
    const magic = buf.readUInt32LE(off);
    if ((magic & 0xfffffff0) === 0x184d2a50) {
      if (off + 8 > buf.length) fail('zstd 可跳过帧被截断');
      const size = buf.readUInt32LE(off + 4);
      off += 8 + size;
      if (off > buf.length) fail('zstd 可跳过帧被截断');
      frames.push({ start, end: off, skippable: true });
      if (stopAfterFirst) break;
      continue;
    }
    if (magic !== ZSTD_MAGIC) fail(`不是有效的 zstd 帧（偏移 ${off}）`);
    off += 4;
    if (off >= buf.length) fail('zstd 帧被截断');
    const fhd = buf[off++];
    const fcsFlag = fhd >> 6;
    const singleSegment = (fhd >> 5) & 1;
    const checksum = (fhd >> 2) & 1;
    const didFlag = fhd & 3;
    if (!singleSegment) off += 1;
    off += [0, 1, 2, 4][didFlag];
    off += fcsFlag === 0 ? (singleSegment ? 1 : 0) : [0, 2, 4, 8][fcsFlag];
    let last = 0;
    while (!last) {
      if (off + 3 > buf.length) fail('zstd 数据块被截断');
      const bh = buf.readUIntLE(off, 3);
      off += 3;
      last = bh & 1;
      const type = (bh >> 1) & 3;
      const size = bh >>> 3;
      if (type === 0 || type === 2) off += size;
      else if (type === 1) off += 1;
      else fail('zstd 数据块类型非法');
      if (off > buf.length) fail('zstd 数据块被截断');
    }
    if (checksum) {
      off += 4;
      if (off > buf.length) fail('zstd 校验和被截断');
    }
    frames.push({ start, end: off, skippable: false });
    if (stopAfterFirst) break;
  }
  return frames;
}

function decodeFrame(buf, frame) {
  return zlib.zstdDecompressSync(buf.subarray(frame.start, frame.end));
}

function assertZstdSupport() {
  if (
    typeof zlib.zstdCompressSync !== 'function' ||
    typeof zlib.zstdDecompressSync !== 'function' ||
    zlib.constants.ZSTD_c_checksumFlag === undefined
  ) {
    fail('需要 Node.js >= 22 且内置 zstd；请升级 Node 后重试。');
  }
}

function compressHeaderFrame(headerLine) {
  assertZstdSupport();
  return zlib.zstdCompressSync(Buffer.from(headerLine + '\n', 'utf8'), {
    params: { [zlib.constants.ZSTD_c_checksumFlag]: 1 },
  });
}

function parseHeaderBuffer(buf, frames, file, expectedId) {
  if (frames.length === 0 || frames[0].skippable) {
    fail(`会话日志缺少 header 帧: ${file}`);
  }
  const first = decodeFrame(buf, frames[0]);
  const lf = first.indexOf(0x0a);
  if (lf < 0) fail(`会话日志 header 帧缺少换行: ${file}`);
  const headerLine = first.subarray(0, lf).toString('utf8');
  if (first.subarray(lf + 1).length > 0) {
    fail(`header 帧包含额外内容，格式不受支持: ${file}`);
  }
  const header = JSON.parse(headerLine);
  if (header.type !== 'session' || header.version !== 4) {
    fail(`不支持的会话格式（需要 type=session, version=4）: ${file}`);
  }
  if (header.id !== expectedId) {
    fail(`会话 header 身份不匹配（目录 ${expectedId}，header ${header.id}）: ${file}`);
  }
  if (typeof header.cwd !== 'string' || !path.isAbsolute(header.cwd)) {
    fail(`会话 header cwd 非法: ${file}`);
  }
  return { header, headerLine };
}

function readSessionHeader(file, expectedId) {
  const buf = fs.readFileSync(file);
  const frames = splitZstdFrames(buf);
  return { buf, frames, ...parseHeaderBuffer(buf, frames, file, expectedId) };
}

function readSessionHeaderLight(file, expectedId) {
  let fd;
  let prefix;
  try {
    fd = fs.openSync(file, 'r');
    const buffer = Buffer.alloc(64 * 1024);
    const n = fs.readSync(fd, buffer, 0, buffer.length, 0);
    prefix = buffer.subarray(0, n);
  } catch (error) {
    return readSessionHeader(file, expectedId);
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
  try {
    const frames = splitZstdFrames(prefix, true);
    return { buf: prefix, frames, ...parseHeaderBuffer(prefix, frames, file, expectedId) };
  } catch (error) {
    if (error?.message?.includes('会话') || error?.message?.includes('格式')) throw error;
    return readSessionHeader(file, expectedId);
  }
}

function parseEventLines(eventsBuffer) {
  let count = 0;
  for (const line of eventsBuffer.toString('utf8').split('\n')) {
    if (!line.trim()) continue;
    JSON.parse(line);
    count++;
  }
  return count;
}

function readEvents(buf, frames) {
  const parts = [];
  for (let i = 1; i < frames.length; i++) {
    if (frames[i].skippable) continue;
    parts.push(decodeFrame(buf, frames[i]));
  }
  return Buffer.concat(parts);
}

function rewriteSessionFile(file, expectedId, newCwd) {
  const { buf, frames, header, headerLine } = readSessionHeader(file, expectedId);
  const oldEvents = readEvents(buf, frames);
  const oldEventCount = parseEventLines(oldEvents);

  if (header.cwd === newCwd) {
    return { newBuffer: buf, header, headerLine, changed: false, eventCount: oldEventCount };
  }

  const newHeader = { ...header, cwd: newCwd };
  const newHeaderLine = JSON.stringify(newHeader);
  if (!newHeaderLine || newHeaderLine.includes('\n')) fail('新的 header 行非法');
  const newFirst = compressHeaderFrame(newHeaderLine);
  const newBuffer = Buffer.concat([newFirst, buf.subarray(frames[0].end)]);
  const newFrames = splitZstdFrames(newBuffer);
  if (newFrames.length !== frames.length) fail('重写 header 后 zstd 帧数量变化');

  const decodedFirst = decodeFrame(newBuffer, newFrames[0]);
  if (!decodedFirst.equals(Buffer.from(newHeaderLine + '\n', 'utf8'))) {
    fail('新的 header 帧解码结果不符');
  }
  for (let i = 1; i < frames.length; i++) {
    if (frames[i].skippable) continue;
    const oldPlain = decodeFrame(buf, frames[i]);
    const newPlain = decodeFrame(newBuffer, newFrames[i]);
    if (!oldPlain.equals(newPlain)) fail(`事件帧 ${i} 的字节内容发生变化`);
  }
  const newEvents = readEvents(newBuffer, newFrames);
  if (!oldEvents.equals(newEvents)) fail('事件文本发生变化');
  const newEventCount = parseEventLines(newEvents);
  if (oldEventCount !== newEventCount) fail('事件数量发生变化');

  return {
    newBuffer,
    header: newHeader,
    headerLine: newHeaderLine,
    changed: true,
    eventCount: newEventCount,
  };
}

function atomicWrite(file, data, encoding) {
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  try {
    const fd = fs.openSync(tmp, 'w');
    try {
      fs.writeFileSync(fd, data, encoding ?? 'utf8');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, file);
  } catch (error) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      // Best-effort cleanup only.
    }
    throw error;
  }
}

function writeNewFile(dest, buffer) {
  if (fs.existsSync(dest)) fail(`目标文件已存在，拒绝覆盖: ${dest}`);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  atomicWrite(dest, buffer);
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function describeProbeError(error) {
  return [error?.code, error?.status ? `exit ${error.status}` : '', error?.message]
    .filter(Boolean)
    .join(': ')
    .slice(0, 300) || '未知错误';
}

function parsePowerShellPids(output) {
  return output
    .split(/\s+/)
    .map((s) => Number(s.trim()))
    .filter((pid) => Number.isInteger(pid) && pid > 0 && pid !== process.pid);
}

function parseTasklistPids(output, imageName) {
  const pids = [];
  const re = new RegExp(`^"${escapeRegExp(imageName)}","(\\d+)"`, 'i');
  for (const line of output.split(/\r?\n/)) {
    const match = re.exec(line.trim());
    if (match) {
      const pid = Number(match[1]);
      if (Number.isInteger(pid) && pid > 0 && pid !== process.pid) pids.push(pid);
    }
  }
  return pids;
}

// Returns { pids: number[], error: null } when a probe succeeded, or
// { pids: null, error } when every probe failed. Only a successful probe can
// prove that DSH is closed; an unknown state is surfaced to the caller.
function detectDshProcesses() {
  if (process.platform !== 'win32') {
    return { pids: null, error: '仅 Windows 支持自动进程检测' };
  }
  const systemRoot = process.env.SystemRoot || process.env.windir || 'C:\\Windows';
  const imageName = `${DSH_PROCESS_NAME}.exe`;
  const errors = [];
  const options = {
    encoding: 'utf8',
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 15000,
  };

  const tasklistExe = path.join(systemRoot, 'System32', 'tasklist.exe');
  if (fs.existsSync(tasklistExe)) {
    try {
      const output = execFileSync(
        tasklistExe,
        ['/FI', `IMAGENAME eq ${imageName}`, '/FO', 'CSV', '/NH'],
        options,
      );
      return { pids: parseTasklistPids(output, imageName), error: null };
    } catch (error) {
      errors.push(`tasklist: ${describeProbeError(error)}`);
    }
  } else {
    errors.push('tasklist.exe 不存在');
  }

  const psExe = path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  if (fs.existsSync(psExe)) {
    try {
      const safeName = DSH_PROCESS_NAME.replace(/'/g, "''");
      const output = execFileSync(
        psExe,
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          `Get-Process -Name '${safeName}' -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Id`,
        ],
        options,
      );
      return { pids: parsePowerShellPids(output), error: null };
    } catch (error) {
      errors.push(`powershell: ${describeProbeError(error)}`);
    }
  } else {
    errors.push('powershell.exe 不存在');
  }

  return { pids: null, error: errors.join('; ') };
}

function ensureDshClosed(opts) {
  if (opts.skipProcessCheck) {
    log('警告: 已跳过 DSH 进程检测（--skip-process-check）。请确保 DSH 已完全退出。');
    return;
  }
  const probe = detectDshProcesses();
  if (probe.pids === null) {
    log(`警告: 无法确认 DeepSeek Harness 进程状态（${probe.error}）。`);
    log('请确保 DeepSeek Harness 及其托盘进程已完全退出；后续确认步骤仍然有效。');
    return;
  }
  if (probe.pids.length > 0) {
    fail(
      `检测到 DeepSeek Harness 仍在运行（PID: ${probe.pids.join(', ')}）。` +
        '请完全退出（必要时在任务管理器结束进程）后再运行。',
    );
  }
  log('已确认 DeepSeek Harness 未在运行。');
}

function loadRegistry() {
  if (!fs.existsSync(WORKSPACE_FILE)) fail(`找不到工作区注册表: ${WORKSPACE_FILE}`);
  const raw = fs.readFileSync(WORKSPACE_FILE, 'utf8');
  const registry = JSON.parse(raw);
  if (registry?.unit?.name !== 'workspace') fail('workspace.json 结构不符合预期（缺少 workspace unit）');
  if (registry.unit.version !== 2) {
    fail(`不支持的工作区注册表版本: ${registry.unit.version}（本技能已在 v2 上测试）`);
  }
  if (!registry.global || typeof registry.global !== 'object') fail('workspace.json 缺少 global');
  const workspaces = registry?.tables?.workspaces;
  if (!workspaces || typeof workspaces !== 'object') fail('workspace.json 缺少 tables.workspaces');
  for (const [id, ws] of Object.entries(workspaces)) {
    if (!ws || typeof ws.path !== 'string' || !Array.isArray(ws.sessionIds)) {
      fail(`工作区 ${id} 的数据结构不符合预期`);
    }
  }
  return { workspaceFile: WORKSPACE_FILE, raw, registry, workspaces };
}

function workspaceEntries(registry) {
  return Object.entries(registry.tables.workspaces).map(([id, ws]) => ({ id, ...ws }));
}

function resolveWorkspace(registry, ref) {
  const workspaces = registry.tables.workspaces;
  if (workspaces[ref]) return { id: ref, ...workspaces[ref] };
  const entries = workspaceEntries(registry);
  let matches = entries.filter((ws) => ws.title === ref);
  if (matches.length === 0) {
    matches = entries.filter((ws) => String(ws.title).toLowerCase() === ref.toLowerCase());
  }
  if (matches.length === 1) return matches[0];
  if (matches.length > 1) {
    fail(`工作区 "${ref}" 匹配到多个，请改用 id: ${matches.map((ws) => ws.id).join(', ')}`);
  }
  fail(`找不到工作区: ${ref}（可用 list 查看）`);
}

function buildSessionIndex() {
  const entries = [];
  const byId = new Map();
  if (!fs.existsSync(SESSIONS_ROOT)) return { entries, byId };
  for (const project of fs.readdirSync(SESSIONS_ROOT, { withFileTypes: true })) {
    if (!project.isDirectory()) continue;
    const projectDir = path.join(SESSIONS_ROOT, project.name);
    for (const session of fs.readdirSync(projectDir, { withFileTypes: true })) {
      if (!session.isDirectory()) continue;
      const dir = path.join(projectDir, session.name);
      const file = path.join(dir, SESSION_FILE);
      if (!fs.existsSync(file)) continue;
      const entry = {
        id: session.name,
        project: project.name,
        dir,
        file,
        header: null,
        headerError: null,
      };
      try {
        entry.header = readSessionHeaderLight(file, session.name).header;
      } catch (error) {
        entry.headerError = error?.message ?? String(error);
      }
      entries.push(entry);
      if (!byId.has(session.name)) byId.set(session.name, []);
      byId.get(session.name).push(entry);
    }
  }
  return { entries, byId };
}

function findUniqueEntry(index, id) {
  const entries = index.byId.get(id);
  if (!entries || entries.length === 0) {
    fail(`找不到会话日志: ${id}（需要 ${SESSION_FILE}；本技能仅支持 v4 zstd 格式）`);
  }
  if (entries.length > 1) {
    fail(`会话 id 存在多个日志，拒绝继续:\n${entries.map((entry) => `  ${entry.file}`).join('\n')}`);
  }
  const entry = entries[0];
  if (!entry.header) fail(`无法读取会话 header (${entry.file}): ${entry.headerError}`);
  return entry;
}

function getCachedTitle(sessionId) {
  try {
    const file = path.join(PROJCACHE_DIR, `${sessionId}.json`);
    if (!fs.existsSync(file)) return null;
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    const title = data?.record?.rows?.title?.val;
    return typeof title === 'string' && title.length > 0 ? title : null;
  } catch {
    return null;
  }
}

function scanTitleFromLog(file) {
  try {
    const buf = fs.readFileSync(file);
    const frames = splitZstdFrames(buf);
    let title = null;
    for (let i = 1; i < frames.length; i++) {
      if (frames[i].skippable) continue;
      const plain = decodeFrame(buf, frames[i]);
      for (const line of plain.toString('utf8').split('\n')) {
        if (!line.trim()) continue;
        let event;
        try {
          event = JSON.parse(line);
        } catch {
          continue;
        }
        if (event?.type === 'session/title' && typeof event.data?.title === 'string') {
          title = event.data.title;
        }
      }
    }
    return title;
  } catch {
    return null;
  }
}

function getSessionTitle(entry) {
  return getCachedTitle(entry.id) ?? scanTitleFromLog(entry.file);
}

function cmdList(opts) {
  const { registry } = loadRegistry();
  const entries = workspaceEntries(registry);
  const order = Array.isArray(registry.global.workspaceIds) ? registry.global.workspaceIds : [];
  entries.sort((a, b) => {
    const ai = order.indexOf(a.id);
    const bi = order.indexOf(b.id);
    return (ai < 0 ? Number.MAX_SAFE_INTEGER : ai) - (bi < 0 ? Number.MAX_SAFE_INTEGER : bi);
  });

  if (!opts.workspace) {
    log(`DSH 数据目录: ${DSH_HOME}`);
    for (const ws of entries) {
      log(`- ${ws.id}`);
      log(`  标题: ${ws.title ?? '(无标题)'}`);
      log(`  路径: ${ws.path}`);
      log(`  sessionIds: ${ws.sessionIds.length}`);
    }
    return;
  }

  const ws = resolveWorkspace(registry, opts.workspace);
  const archived = new Set(registry.global.archivedSessionIds ?? []);
  const index = buildSessionIndex();
  log(`工作区: ${ws.title ?? '(无标题)'} (${ws.id})`);
  log(`路径: ${ws.path}`);
  log(`会话（${ws.sessionIds.length}）:`);
  for (const id of ws.sessionIds) {
    const matches = index.byId.get(id) ?? [];
    const entry = matches[0];
    const title = entry ? getSessionTitle(entry) : null;
    const cwd = entry?.header?.cwd ?? null;
    log(`- ${id}${archived.has(id) ? ' [已归档]' : ''}`);
    log(`  标题: ${title ?? (entry ? '(标题不可用)' : '(日志未找到)')}`);
    if (cwd) log(`  header.cwd: ${cwd}`);
  }
}

function cmdFind(opts) {
  if (!opts.query) fail('find 需要标题关键字');
  const { registry } = loadRegistry();
  const index = buildSessionIndex();
  const owners = new Map();
  for (const ws of workspaceEntries(registry)) {
    for (const id of ws.sessionIds) {
      if (!owners.has(id)) owners.set(id, []);
      owners.get(id).push(ws);
    }
  }
  const query = opts.query.toLowerCase();
  let count = 0;
  const seen = new Set();
  for (const entry of index.entries) {
    if (seen.has(entry.id)) continue;
    seen.add(entry.id);
    const title = getSessionTitle(entry);
    if (!title || !title.toLowerCase().includes(query)) continue;
    const wsList = owners.get(entry.id) ?? [];
    const ownerText = wsList.length > 0
      ? wsList.map((ws) => `${ws.title ?? '(无标题)'} (${ws.id})`).join(' / ')
      : '(未归属工作区)';
    log(`- ${entry.id}`);
    log(`  标题: ${title}`);
    log(`  当前工作区: ${ownerText}`);
    log(`  header.cwd: ${entry.header?.cwd ?? '(header 读取失败)'}`);
    log(`  日志: ${entry.file}`);
    count++;
  }
  if (count === 0) log(`没有标题包含 "${opts.query}" 的会话。`);
}

function checkDestinationEncoding(destProjectDir) {
  const dir = path.join(SESSIONS_ROOT, destProjectDir);
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const sessionDir = path.join(dir, entry.name);
    for (const fileName of fs.readdirSync(sessionDir)) {
      if (fileName.startsWith('session.v') && fileName.endsWith('.jsonl')) {
        fail(
          `目标项目目录使用明文 JSONL 编码（${fileName}），而源会话是 zstd 编码；` +
            'DSH 不允许同一存储根混用两种编码，拒绝迁移。',
        );
      }
      if (fileName.startsWith('session.v') && !fileName.endsWith('.jsonl.zstd')) {
        fail(`目标项目目录存在不支持的会话文件 ${fileName}，拒绝迁移。`);
      }
    }
  }
}

function buildPlan(opts, registryInfo) {
  const { registry } = registryInfo;
  const index = buildSessionIndex();
  const targetEntry = findUniqueEntry(index, opts.session);
  const destination = resolveWorkspace(registry, opts.to);

  const owners = workspaceEntries(registry).filter((ws) => ws.sessionIds.includes(opts.session));
  if (owners.length === 0) {
    fail('主会话不属于任何工作区的 sessionIds（可能已归档或为孤立会话），本脚本只迁移已归属工作区的会话。');
  }
  if (owners.length > 1) {
    fail(`主会话同时登记在多个工作区: ${owners.map((ws) => `${ws.title} (${ws.id})`).join(', ')}`);
  }
  const source = owners[0];
  if (source.id === destination.id) fail('会话已经在目标工作区中');
  if (!samePath(targetEntry.header.cwd, source.path)) {
    fail(
      `主会话 header.cwd 与源工作区路径不一致:\n  header.cwd: ${targetEntry.header.cwd}\n  源工作区路径: ${source.path}`,
    );
  }

  let destinationCwd;
  try {
    destinationCwd = fs.realpathSync.native(destination.path);
    if (!fs.statSync(destinationCwd).isDirectory()) fail('不是目录');
  } catch {
    fail(`目标工作区路径不存在或不是目录: ${destination.path}`);
  }
  const destProjectDir = projectDirName(destinationCwd);
  checkDestinationEncoding(destProjectDir);

  // Discover all descendants through parentSession links. A selected session
  // keeps its subagents unless --no-subagents is explicitly requested.
  const childrenByParent = new Map();
  for (const entry of index.entries) {
    if (!entry.header) continue;
    const parent = entry.header.parentSession;
    if (typeof parent !== 'string' || parent.length === 0) continue;
    if (!childrenByParent.has(parent)) childrenByParent.set(parent, []);
    childrenByParent.get(parent).push(entry);
  }
  const descendants = [];
  const visited = new Set([opts.session]);
  const queue = [opts.session];
  while (queue.length > 0) {
    const parentId = queue.shift();
    for (const entry of childrenByParent.get(parentId) ?? []) {
      if (visited.has(entry.id)) continue;
      visited.add(entry.id);
      const parentRecord = descendants.find((item) => item.id === parentId);
      const depth = parentId === opts.session ? 1 : (parentRecord?.depth ?? 0) + 1;
      const item = { id: entry.id, kind: 'subagent', depth };
      descendants.push(item);
      queue.push(entry.id);
    }
  }

  const selected = [{ id: opts.session, kind: 'main', depth: 0 }];
  if (!opts.noSubagents) selected.push(...descendants);

  const sessions = selected.map((item) => {
    const entry = item.kind === 'main' ? targetEntry : findUniqueEntry(index, item.id);
    const srcDir = entry.dir;
    const srcFile = entry.file;
    const destDir = path.join(SESSIONS_ROOT, destProjectDir, item.id);
    const destFile = path.join(destDir, SESSION_FILE);
    if (fs.existsSync(destDir)) fail(`目标会话目录已存在，拒绝覆盖: ${destDir}`);
    const rewritten = rewriteSessionFile(srcFile, item.id, destinationCwd);
    return {
      ...item,
      project: entry.project,
      srcDir,
      srcFile,
      destDir,
      destFile,
      rewritten,
    };
  });

  return {
    ...registryInfo,
    source: { id: source.id, title: source.title, path: source.path },
    destination: { id: destination.id, title: destination.title, path: destination.path },
    targetId: opts.session,
    destinationCwd,
    destProjectDir,
    sourceProjectDir: targetEntry.project,
    sessions,
    subagentCount: descendants.length,
    includeSubagents: !opts.noSubagents,
  };
}

function printPlan(plan, applying) {
  log('=== DSH 会话迁移 ===');
  log(`DSH 数据目录: ${DSH_HOME}`);
  log(`源工作区: ${plan.source.title ?? '(无标题)'} (${plan.source.id})`);
  log(`  路径: ${plan.source.path}`);
  log(`目标工作区: ${plan.destination.title ?? '(无标题)'} (${plan.destination.id})`);
  log(`  路径: ${plan.destination.path}`);
  log(`目标项目目录: ${plan.destProjectDir}`);
  log(`主会话: ${plan.targetId}`);
  if (plan.includeSubagents) {
    log(`子代理日志: ${plan.subagentCount} 个（递归包含）`);
  } else {
    log(`子代理日志: 未包含（发现 ${plan.subagentCount} 个，--no-subagents）`);
  }
  log('');
  for (const session of plan.sessions) {
    const detail = session.rewritten.changed
      ? `header.cwd → ${session.rewritten.header.cwd}；事件 ${session.rewritten.eventCount} 条校验通过`
      : 'header.cwd 已是目标路径；事件校验通过';
    log(`- ${session.kind === 'main' ? '主会话' : `子代理(depth=${session.depth})`}: ${session.srcFile}`);
    log(`  → ${session.destFile}`);
    log(`  ${detail}`);
  }
  log('');
  log('将执行:');
  log('  1. 备份 workspace.json 和上述会话目录');
  log('  2. 重写会话 header.cwd，并写入目标工作区的项目目录');
  log('  3. 从所有工作区 sessionIds 与归档列表移除主会话，再放到目标工作区 sessionIds 首位');
  log('  4. 删除原会话目录');
  log('  5. 逐项校验写入结果');
  log(applying ? '' : '\n当前为预演模式，未修改任何文件。加 --apply 才会执行。');
}

async function confirmApply(opts) {
  if (opts.yes) return;
  log('');
  log('即将修改 DSH 会话数据。请确认 DeepSeek Harness 已完全退出。');
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await rl.question('确认迁移请输入 MIGRATE（其他输入取消）: ');
    if (answer.trim() !== 'MIGRATE') {
      log('已取消，未修改任何文件。');
      process.exit(1);
    }
  } finally {
    rl.close();
  }
}

function createBackup(plan) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupDir = path.join(DSH_HOME, 'backup', `session-move-${stamp}`);
  const workspaceBackup = path.join(backupDir, 'workspace.json');
  fs.mkdirSync(backupDir, { recursive: true });
  fs.copyFileSync(plan.workspaceFile, workspaceBackup);
  if (sha256(fs.readFileSync(plan.workspaceFile)) !== sha256(fs.readFileSync(workspaceBackup))) {
    fail('workspace.json 备份校验失败');
  }
  const backups = [];
  for (const session of plan.sessions) {
    const relativeBackupDir = path.join('sessions', session.project, session.id);
    const backupSessionDir = path.join(backupDir, relativeBackupDir);
    fs.cpSync(session.srcDir, backupSessionDir, { recursive: true, errorOnExist: true, force: false });
    const backupFile = path.join(backupSessionDir, SESSION_FILE);
    if (!fs.existsSync(backupFile)) fail(`会话备份不完整: ${backupFile}`);
    if (sha256(fs.readFileSync(session.srcFile)) !== sha256(fs.readFileSync(backupFile))) {
      fail(`会话备份校验失败: ${session.id}`);
    }
    backups.push({
      id: session.id,
      kind: session.kind,
      backupDir: relativeBackupDir.split(path.sep).join('/'),
      sourceDir: session.srcDir,
      destDir: session.destDir,
    });
  }
  const manifest = {
    version: 1,
    createdAt: new Date().toISOString(),
    sessionId: plan.targetId,
    workspaceJsonFile: plan.workspaceFile,
    workspaceJsonBackup: 'workspace.json',
    sourceWorkspaceId: plan.source.id,
    destinationWorkspaceId: plan.destination.id,
    sourceProjectDir: plan.sourceProjectDir,
    destinationProjectDir: plan.destProjectDir,
    sessions: backups,
  };
  fs.writeFileSync(path.join(backupDir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  return { backupDir, manifest };
}

function updateRegistryForApply(plan) {
  const manager = loadRegistry();
  const workspaces = manager.registry.tables.workspaces;
  const source = workspaces[plan.source.id];
  const destination = workspaces[plan.destination.id];
  if (!source || !destination) fail('工作区注册表在计划后发生变化，请重新预演。');
  if (!samePath(source.path, plan.source.path) || !samePath(destination.path, plan.destination.path)) {
    fail('工作区路径在计划后发生变化，请重新预演。');
  }
  if (!source.sessionIds.includes(plan.targetId)) {
    fail('主会话已不在源工作区 sessionIds 中（可能已被迁移或 DSH 被打开过），请重新预演。');
  }
  if (destination.sessionIds.includes(plan.targetId)) {
    fail('目标工作区已包含该会话，请重新预演。');
  }

  for (const ws of Object.values(workspaces)) {
    if (Array.isArray(ws.sessionIds)) {
      ws.sessionIds = ws.sessionIds.filter((id) => id !== plan.targetId);
    }
  }
  if (Array.isArray(manager.registry.global.archivedSessionIds)) {
    manager.registry.global.archivedSessionIds = manager.registry.global.archivedSessionIds.filter(
      (id) => id !== plan.targetId,
    );
  }
  destination.sessionIds.unshift(plan.targetId);
  const now = new Date().toISOString();
  source.updatedAt = now;
  destination.updatedAt = now;

  const owners = Object.values(workspaces).filter((ws) => ws.sessionIds.includes(plan.targetId));
  if (owners.length !== 1 || owners[0] !== destination) fail('工作区成员关系校验失败');
  if (manager.registry.global.archivedSessionIds?.includes(plan.targetId)) fail('会话仍处于归档列表');
  return manager;
}

async function applyMigration(opts) {
  ensureDshClosed(opts);
  const registryInfo = loadRegistry();
  const plan = buildPlan(opts, registryInfo);
  printPlan(plan, true);
  await confirmApply(opts);

  log('\n[1/5] 创建备份...');
  const { backupDir, manifest } = createBackup(plan);
  log(`备份已创建并通过校验: ${backupDir}`);

  const createdDestDirs = [];
  let committed = false;
  try {
    log('[2/5] 写入新的会话文件...');
    for (const session of plan.sessions) {
      fs.mkdirSync(session.destDir);
      createdDestDirs.push(session.destDir);
      writeNewFile(session.destFile, session.rewritten.newBuffer);
      const check = readSessionHeader(session.destFile, session.id);
      if (check.header.cwd !== plan.destinationCwd) throw new Error(`写入后 header.cwd 校验失败: ${session.id}`);
      if (sha256(fs.readFileSync(session.destFile)) !== sha256(session.rewritten.newBuffer)) {
        throw new Error(`写入后文件哈希校验失败: ${session.id}`);
      }
      log(`  ✓ ${session.id}`);
    }

    log('[3/5] 更新 workspace.json...');
    const manager = updateRegistryForApply(plan);
    atomicWrite(manager.workspaceFile, JSON.stringify(manager.registry, null, 2) + '\n', 'utf8');
    const verify = JSON.parse(fs.readFileSync(manager.workspaceFile, 'utf8'));
    if (!verify.tables.workspaces[plan.destination.id].sessionIds.includes(plan.targetId)) {
      fail('workspace.json 写入后成员关系校验失败');
    }
    if (verify.tables.workspaces[plan.source.id].sessionIds.includes(plan.targetId)) {
      fail('workspace.json 写入后源工作区仍包含目标会话');
    }
    committed = true;
    log(`  ✓ 目标会话已归入 ${plan.destination.title ?? plan.destination.id}`);

    log('[4/5] 删除原会话目录...');
    const staleDirs = [];
    for (const session of plan.sessions) {
      try {
        if (fs.existsSync(session.srcDir)) {
          fs.rmSync(session.srcDir, { recursive: true, force: true });
          if (fs.existsSync(session.srcDir)) throw new Error('目录仍存在');
        }
        log(`  ✓ ${session.id}`);
      } catch (cleanupError) {
        staleDirs.push(session.srcDir);
        log(
          `  ! 未能删除原会话目录（不影响已迁移数据）: ${session.srcDir} ` +
            `(${cleanupError?.message ?? cleanupError})`,
        );
      }
    }

    log('[5/5] 最终校验...');
    for (const session of plan.sessions) {
      if (!fs.existsSync(session.destFile)) fail(`迁移后缺少目标会话文件: ${session.destFile}`);
    }
    log('');
    if (staleDirs.length > 0) {
      log('迁移已完成，但以下旧目录未删除，请手动删除以免重复:');
      for (const dir of staleDirs) log(`  ${dir}`);
    }
    log('迁移完成。请重新启动 DeepSeek Harness，在目标工作区查看会话。');
    log(`备份与撤销所需文件: ${backupDir}`);
    log('如需撤销，请先完全退出 DSH，再执行:');
    log(`  node "${THIS_SCRIPT}" --restore "${backupDir}"`);
  } catch (error) {
    if (!committed) {
      log(`\n迁移失败: ${error?.message ?? error}`);
      log('正在回滚本次改动...');
      try {
        if (fs.existsSync(plan.workspaceFile)) {
          atomicWrite(plan.workspaceFile, fs.readFileSync(path.join(backupDir, manifest.workspaceJsonBackup)));
        }
        for (const dir of createdDestDirs) fs.rmSync(dir, { recursive: true, force: true });
        log('已回滚到迁移前状态。');
      } catch (rollbackError) {
        log(`回滚未完全成功: ${rollbackError?.message ?? rollbackError}`);
        log(`请手动使用备份恢复: ${backupDir}`);
      }
      process.exit(1);
    }
    log(`\n迁移已提交，但后续步骤出错: ${error?.message ?? error}`);
    log(`已迁移数据位于目标工作区；备份在 ${backupDir}`);
    process.exit(1);
  }
}

function restoreFromBackup(backupDirArg, opts) {
  if (!backupDirArg) fail('--restore 需要一个备份目录参数');
  ensureDshClosed(opts);
  const backupDir = path.resolve(backupDirArg);
  const manifestFile = path.join(backupDir, 'manifest.json');
  if (!fs.existsSync(manifestFile)) fail(`找不到备份清单: ${manifestFile}`);
  const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
  if (manifest.version !== 1) fail(`不支持的备份清单版本: ${manifest.version}`);

  const resolveInsideBackup = (relative) => {
    const resolved = path.resolve(backupDir, relative);
    if (resolved !== backupDir && !resolved.startsWith(backupDir + path.sep)) {
      fail(`备份清单路径非法: ${relative}`);
    }
    return resolved;
  };
  const workspaceBackup = resolveInsideBackup(manifest.workspaceJsonBackup || 'workspace.json');
  if (!fs.existsSync(workspaceBackup)) fail('备份中缺少 workspace.json');
  for (const session of manifest.sessions) {
    const backupSessionDir = resolveInsideBackup(session.backupDir);
    if (!fs.existsSync(path.join(backupSessionDir, SESSION_FILE))) {
      fail(`备份会话不完整: ${session.id}`);
    }
  }

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  for (const session of manifest.sessions) {
    const backupSessionDir = resolveInsideBackup(session.backupDir);
    if (fs.existsSync(session.destDir)) fs.rmSync(session.destDir, { recursive: true, force: true });
    if (fs.existsSync(session.sourceDir)) {
      fs.renameSync(session.sourceDir, `${session.sourceDir}.pre-restore-${stamp}`);
    }
    fs.mkdirSync(path.dirname(session.sourceDir), { recursive: true });
    fs.cpSync(backupSessionDir, session.sourceDir, { recursive: true, errorOnExist: true, force: false });
    if (
      sha256(fs.readFileSync(path.join(session.sourceDir, SESSION_FILE))) !==
      sha256(fs.readFileSync(path.join(backupSessionDir, SESSION_FILE)))
    ) {
      fail(`恢复会话文件校验失败: ${session.id}`);
    }
  }
  const workspaceBytes = fs.readFileSync(workspaceBackup);
  atomicWrite(manifest.workspaceJsonFile, workspaceBytes);
  if (sha256(fs.readFileSync(manifest.workspaceJsonFile)) !== sha256(workspaceBytes)) {
    fail('恢复 workspace.json 后校验失败');
  }
  log(`已从备份恢复: ${backupDir}`);
  log('请重新启动 DeepSeek Harness 查看原工作区会话。');
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.restore) {
    restoreFromBackup(opts.restore, opts);
    return;
  }
  if (opts.command === 'list') {
    if (opts.session || opts.to || opts.apply) fail('list 不接受 --session/--to/--apply');
    cmdList(opts);
    return;
  }
  if (opts.command === 'find') {
    if (opts.session || opts.to || opts.apply) fail('find 不接受 --session/--to/--apply');
    cmdFind(opts);
    return;
  }
  if (opts.command) fail(`未知命令: ${opts.command}`);
  if (!opts.session || !opts.to) usageFail();
  if (opts.apply) {
    await applyMigration(opts);
  } else {
    const plan = buildPlan(opts, loadRegistry());
    printPlan(plan, false);
  }
}

main().catch((error) => {
  log(`错误: ${error?.message ?? error}`);
  process.exit(1);
});
