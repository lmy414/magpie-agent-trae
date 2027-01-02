import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { DEFAULT_PORT, LOCAL_TOKEN } from './bridge.mjs';
import { syncPaths } from './state-paths.mjs';

export const MANAGED_MODEL_START = '# >>> magpie-trae managed models';
export const MANAGED_MODEL_END = '# <<< magpie-trae managed models';
export const MANAGED_MCP_START = '# >>> magpie-trae managed mcp';
export const MANAGED_MCP_END = '# <<< magpie-trae managed mcp';
const WINDOWS_RENAME_RETRIES = 5;
const WINDOWS_RENAME_ERRORS = new Set(['EPERM', 'EBUSY', 'EACCES']);
const MCP_AGENT_IDS = ['trae-local', 'trae-cli'];
const MCP_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

/**
 * 判断路径是否为已存在的普通文件，并忽略访问错误。
 * 用于探测 Trae CLI 配置与安装标记，不触发异常。
 */
function isFile(file) {
  try { return fs.statSync(file).isFile(); } catch { return false; }
}

/**
 * 在 PATH 与常见安装位置查找 traecli 可执行文件。
 * 找到时返回可执行文件路径，否则返回 null。
 */
export function findTraeCliBinary({ env = process.env, platform = process.platform, home = os.homedir() } = {}) {
  const names = platform === 'win32'
    ? ['traecli.exe', 'traecli.cmd', 'traecli.bat', 'traecli']
    : ['traecli'];
  const searchPath = env.PATH ?? env.Path ?? env.path ?? '';
  const directories = String(searchPath).split(path.delimiter).filter(Boolean);
  directories.push(path.join(home, '.local', 'bin'));
  for (const directory of directories) {
    for (const name of names) {
      const candidate = path.join(directory, name);
      if (isFile(candidate)) return candidate;
    }
  }
  return null;
}

/**
 * 识别 Trae CLI 的配置目录和配置文件位置。
 * 支持 TRAE_HOME 覆盖；未显式指定时，仅在发现 CLI 配置、初始化标记或可执行文件时返回结果。
 */
export function detectTraeCli({ env = process.env, home = os.homedir(), platform = process.platform } = {}) {
  const explicitHome = typeof env.TRAE_HOME === 'string' && env.TRAE_HOME.trim()
    ? path.resolve(env.TRAE_HOME) : '';
  const directory = explicitHome || path.join(home, '.trae');
  const config = path.join(directory, 'traecli.toml');
  if (explicitHome) return { directory, config };
  const binary = findTraeCliBinary({ env, platform, home });
  const initialized = isFile(path.join(directory, 'version.json')) || isFile(path.join(directory, 'installation_id'));
  if (isFile(config) || initialized || binary) return { directory, config, ...(binary ? { binary } : {}) };
  return null;
}

/**
 * 定位 Magpie 资源库文件 library.json 的位置。
 * 遵循 Magpie 的配置目录规则：优先使用绝对路径的 XDG_CONFIG_HOME，否则使用 ~/.config/magpie。
 */
export function magpieLibraryPath({ env = process.env, home = os.homedir() } = {}) {
  const xdg = typeof env.XDG_CONFIG_HOME === 'string' ? env.XDG_CONFIG_HOME : '';
  const base = xdg && path.isAbsolute(xdg) ? xdg : path.join(home, '.config');
  return path.join(base, 'magpie', 'library.json');
}

/**
 * 从资源库条目中筛选需要下发给 Trae CLI 的 MCP 服务器。
 * 仅选择 agents 包含 trae-local 或 trae-cli、名称合法、未被暂停且可渲染为 stdio 或 HTTP 的条目。
 * 缺少可执行命令或地址、以及 Trae CLI 不支持的传输方式会被跳过，保证计数与实际写入一致。
 */
export function selectLibraryMcp(library) {
  const entries = Array.isArray(library?.mcp) ? library.mcp : [];
  return entries.filter(entry => {
    if (!entry || typeof entry.name !== 'string' || !MCP_NAME_PATTERN.test(entry.name)) return false;
    const agents = Array.isArray(entry.agents) ? entry.agents : [];
    if (!agents.some(id => MCP_AGENT_IDS.includes(id))) return false;
    const paused = Array.isArray(entry.paused) ? entry.paused : [];
    if (paused.some(id => MCP_AGENT_IDS.includes(id))) return false;
    const transport = typeof entry.transport === 'string' ? entry.transport : '';
    if (transport === 'stdio' || (!transport && typeof entry.command === 'string')) {
      return typeof entry.command === 'string' && entry.command.trim().length > 0;
    }
    if (transport === 'http' || (!transport && typeof entry.url === 'string')) {
      return typeof entry.url === 'string' && entry.url.trim().length > 0;
    }
    return false;
  });
}

/**
 * 按 TOML 键规则输出键名。
 * 仅对字母、数字、下划线和连字符组成的键使用裸键，其余键加引号转义。
 */
function tomlKey(key) {
  return /^[A-Za-z0-9_-]+$/.test(key) ? key : `"${escapeTomlString(key)}"`;
}

/**
 * 将单个资源库 MCP 服务器渲染为 Trae CLI 的 TOML 表。
 * 支持 stdio 与 streamable HTTP；Trae CLI 不支持 SSE，因此跳过该传输方式。
 */
function renderMcpServer(entry) {
  const lines = [`[mcp_servers.${entry.name}]`];
  const stdio = entry.transport === 'stdio' || (!entry.transport && entry.command);
  if (stdio) {
    const command = typeof entry.command === 'string' ? entry.command.trim() : '';
    if (!command) return '';
    lines.push(`command = "${escapeTomlString(command)}"`);
    const args = Array.isArray(entry.args) ? entry.args.filter(arg => typeof arg === 'string') : [];
    if (args.length) lines.push(`args = [${args.map(arg => `"${escapeTomlString(arg)}"`).join(', ')}]`);
    const env = entry.env && typeof entry.env === 'object'
      ? Object.entries(entry.env).filter(([key, value]) => key && typeof value === 'string') : [];
    if (env.length) {
      lines.push('', `[mcp_servers.${entry.name}.env]`);
      for (const [key, value] of env) lines.push(`${tomlKey(key)} = "${escapeTomlString(value)}"`);
    }
    return lines.join('\n');
  }
  const remote = entry.transport === 'http' || (!entry.transport && entry.url);
  if (remote) {
    const url = typeof entry.url === 'string' ? entry.url.trim() : '';
    if (!url) return '';
    lines.push(`url = "${escapeTomlString(url)}"`);
    const headers = entry.headers && typeof entry.headers === 'object'
      ? Object.entries(entry.headers).filter(([key, value]) => key && typeof value === 'string') : [];
    if (headers.length) {
      lines.push('', `[mcp_servers.${entry.name}.http_headers]`);
      for (const [key, value] of headers) lines.push(`${tomlKey(key)} = "${escapeTomlString(value)}"`);
    }
    return lines.join('\n');
  }
  return '';
}

/**
 * 生成当前资源库 MCP 列表对应的完整受管区块。
 * 空列表返回空字符串，以便调用方移除旧区块。
 */
export function renderManagedMcp(servers) {
  const entries = (Array.isArray(servers) ? servers : []).map(renderMcpServer).filter(Boolean);
  if (!entries.length) return '';
  return `${MANAGED_MCP_START}\n${entries.join('\n\n')}\n${MANAGED_MCP_END}\n`;
}

/**
 * 按 TOML 基本字符串规则转义内容。
 * 确保模型名称与模型 ID 中的引号、反斜杠与控制字符不会破坏配置文件。
 */
export function escapeTomlString(value) {
  return String(value).replace(/[\\"\u0000-\u001f\u007f]/g, character => {
    switch (character) {
      case '\\': return '\\\\';
      case '"': return '\\"';
      case '\b': return '\\b';
      case '\t': return '\\t';
      case '\n': return '\\n';
      case '\f': return '\\f';
      case '\r': return '\\r';
      default: return `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`;
    }
  });
}

/**
 * 提取模型支持的思考档位并去重。
 * 忽略非字符串、空值与 default，保留模型声明的档位顺序。
 */
function modelLevels(model) {
  const seen = new Set();
  const levels = [];
  for (const level of Array.isArray(model.efforts) ? model.efforts : []) {
    if (typeof level !== 'string' || !level || level === 'default' || seen.has(level)) continue;
    seen.add(level);
    levels.push(level);
  }
  return levels;
}

/**
 * 从支持的思考档位中选择默认值。
 * 优先 high，其次 medium、low，最后回退到最高档。
 */
function defaultEffort(levels) {
  return ['high', 'medium', 'low'].find(level => levels.includes(level)) ?? levels.at(-1);
}

/**
 * 将单个 Magpie 模型渲染为 Trae CLI 的 [[models]] 配置段。
 * 模型地址指向本地桥接，能力字段来自 Magpie 连接配置。
 */
function renderModel(model, { port = DEFAULT_PORT, token = LOCAL_TOKEN } = {}) {
  const id = String(model.id);
  const name = `${model.name || id} · Magpie`;
  const lines = ['[[models]]', `name = "${escapeTomlString(name)}"`];
  if (Number.isInteger(model.context) && model.context > 0) lines.push(`context_window = ${model.context}`);
  const output = Number.isInteger(model.output) && model.output > 0 ? model.output : 0;
  if (output > 0) lines.push(`output_tokens_hard_limit = ${output}`);
  const levels = modelLevels(model);
  if (levels.length) {
    lines.push(`default_reasoning_effort = "${escapeTomlString(defaultEffort(levels))}"`);
    lines.push(`reasoning_effort_options = [${levels.map(level => `"${escapeTomlString(level)}"`).join(', ')}]`);
  }
  lines.push('harness_mode = "codex"');
  if (model.images) lines.push('supported_mime_types = ["image/*"]');
  lines.push('[models.open_ai]');
  lines.push(`base_url = "http://127.0.0.1:${port}/v1"`);
  lines.push(`api_key = "${escapeTomlString(token)}"`);
  lines.push(`model = "${escapeTomlString(id)}"`);
  if (output > 0) lines.push(`max_tokens = ${output}`);
  return lines.join('\n');
}

/**
 * 生成当前 Magpie 模型列表对应的完整受管区块。
 * 空列表返回空字符串，以便调用方移除旧区块。
 */
export function renderManagedModels(models, options = {}) {
  const entries = (Array.isArray(models) ? models : [])
    .filter(model => model && typeof model.id === 'string' && model.id.trim())
    .map(model => renderModel(model, options));
  if (!entries.length) return '';
  return `${MANAGED_MODEL_START}\n${entries.join('\n\n')}\n${MANAGED_MODEL_END}\n`;
}

/**
 * 定位一个受管区块。
 * 标记缺失、顺序颠倒或出现多次都视为损坏，调用方据此拒绝写入。
 */
function blockRange(content, startMarker, endMarker) {
  const start = content.indexOf(startMarker);
  const end = content.indexOf(endMarker);
  if (start === -1 && end === -1) return null;
  if (start === -1 || end < start) throw new Error('trae_cli_block_malformed');
  if (content.indexOf(startMarker, start + startMarker.length) !== -1) throw new Error('trae_cli_block_malformed');
  if (content.indexOf(endMarker, end + endMarker.length) !== -1) throw new Error('trae_cli_block_malformed');
  let endIndex = end + endMarker.length;
  if (content[endIndex] === '\r') endIndex++;
  if (content[endIndex] === '\n') endIndex++;
  return { start, end: endIndex };
}

/**
 * 替换或追加受管区块，同时保留用户自有 TOML 内容。
 * 标记不完整或重复时抛出 trae_cli_block_malformed，避免破坏配置文件。
 */
function replaceManagedBlock(content, startMarker, endMarker, block) {
  const range = blockRange(content, startMarker, endMarker);
  if (!range) {
    if (!block) return content;
    if (!content) return block;
    const prefix = content.endsWith('\n') ? content : `${content}\n`;
    return `${prefix}${block}`;
  }
  return `${content.slice(0, range.start)}${block}${content.slice(range.end)}`;
}

/**
 * 替换或追加模型受管区块，同时保留用户自有 TOML 内容。
 * 标记不完整或重复时抛出 trae_cli_block_malformed，避免破坏配置文件。
 */
export function mergeManagedModels(content, block) {
  return replaceManagedBlock(content, MANAGED_MODEL_START, MANAGED_MODEL_END, block);
}

/**
 * 替换或追加 MCP 受管区块，同时保留用户自有 TOML 内容。
 * 标记不完整或重复时抛出 trae_cli_block_malformed，避免破坏配置文件。
 */
export function mergeManagedMcp(content, block) {
  return replaceManagedBlock(content, MANAGED_MCP_START, MANAGED_MCP_END, block);
}

/**
 * 移除文本中所有受管区块，得到用户自有配置。
 * 供冲突检测使用，不写回文件。
 */
function stripManagedBlocks(content) {
  let text = content;
  for (const [startMarker, endMarker] of [[MANAGED_MODEL_START, MANAGED_MODEL_END], [MANAGED_MCP_START, MANAGED_MCP_END]]) {
    for (;;) {
      const range = blockRange(text, startMarker, endMarker);
      if (!range) break;
      text = `${text.slice(0, range.start)}${text.slice(range.end)}`;
    }
  }
  return text;
}

const KEY_SEGMENT = '(?:[A-Za-z0-9_-]+|"(?:[^"\\\\]|\\\\.)*"|\'[^\']*\')';
const HEADER_PATTERN = new RegExp(`^\\[(\\[)?\\s*(${KEY_SEGMENT}(?:\\s*\\.\\s*${KEY_SEGMENT})*)\\s*\\]\\]?\\s*(?:#.*)?$`);
const ASSIGNMENT_PATTERN = new RegExp(`^(${KEY_SEGMENT}(?:\\s*\\.\\s*${KEY_SEGMENT})*)\\s*=(?!=)`);
const SEGMENT_PATTERN = new RegExp(`^${KEY_SEGMENT}`);

/**
 * 还原一个 TOML 键段的实际取值。
 */
function unquoteKey(segment) {
  if (segment.startsWith('"')) return segment.slice(1, -1).replace(/\\(.)/g, '$1');
  if (segment.startsWith("'")) return segment.slice(1, -1);
  return segment;
}

/**
 * 把点分键拆成键段数组，无法解析时返回 null。
 */
function parseKeyPath(text) {
  const source = text.trim();
  const segments = [];
  let index = 0;
  while (index < source.length) {
    const segment = SEGMENT_PATTERN.exec(source.slice(index));
    if (!segment) return null;
    segments.push(unquoteKey(segment[0]));
    index += segment[0].length;
    const dot = /^\s*\.\s*/.exec(source.slice(index));
    if (!dot) break;
    index += dot[0].length;
    if (index >= source.length) return null;
  }
  return segments.length ? segments : null;
}

/**
 * 扫描用户自有配置，得出用户已定义的 MCP 名称，以及本插件无法安全扩展的命名空间。
 * 内联表与数组表是封闭命名空间；[[models]] 之外的任何 models 定义都会与本插件写入的
 * 数组表冲突。追加的表头一旦与之冲突，整份配置就无法解析，因此调用方必须拒绝写入。
 */
function scanUserNamespaces(content) {
  const owned = new Set();
  const closed = { mcp: false, models: false };
  let table = [];
  let tableIsArray = false;
  for (const raw of stripManagedBlocks(content).split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const header = HEADER_PATTERN.exec(line);
    if (header) {
      const path = parseKeyPath(header[2]);
      if (!path) continue;
      table = path;
      tableIsArray = header[1] === '[';
      if (path[0] === 'mcp_servers') {
        if (tableIsArray && path.length === 1) closed.mcp = true;
        else if (path.length > 1) owned.add(path[1]);
      } else if (path[0] === 'models' && !(tableIsArray && path.length === 1)) closed.models = true;
      continue;
    }
    const assignment = ASSIGNMENT_PATTERN.exec(line);
    if (!assignment) continue;
    const path = parseKeyPath(assignment[1]);
    if (!path) continue;
    if (table.length === 0) {
      if (path[0] === 'mcp_servers') {
        if (path.length === 1) closed.mcp = true;
        else owned.add(path[1]);
      } else if (path[0] === 'models') closed.models = true;
    } else if (table[0] === 'mcp_servers') {
      // [[mcp_servers]] 内的键属于数组元素；[mcp_servers] 内的键是用户已定义的服务器名。
      if (!tableIsArray && table.length === 1) owned.add(path[0]);
    } else if (table[0] === 'models' && !(tableIsArray && table.length === 1)) closed.models = true;
  }
  return { owned, closed };
}

/**
 * 按名称去重，同名条目只保留第一条并给出提示。
 * 重复的表头会让整份配置无法解析，因此绝不写出第二个同名表。
 */
function dedupeByName(entries) {
  const seen = new Set();
  const kept = [];
  for (const entry of entries) {
    if (seen.has(entry.name)) {
      console.warn(`Trae CLI sync: ignoring the duplicate library MCP server ${entry.name}`);
      continue;
    }
    seen.add(entry.name);
    kept.push(entry);
  }
  return kept;
}

/**
 * 读取 UTF-8 文本文件，文件不存在时返回空字符串。
 * 其他读取失败统一转换为 trae_cli_config_unreadable。
 */
function readText(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return '';
    const failure = new Error('trae_cli_config_unreadable');
    failure.cause = error;
    throw failure;
  }
}

/**
 * 在 Windows 重命名遇到文件占用时短暂退避。
 * 以固定毫秒数等待，供原子替换重试使用。
 */
function pause(attempt) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.min(50, 5 * (attempt + 1)));
}

/**
 * 以临时文件加原子重命名写入文本文件。
 * 保留原文件权限，并在 Windows 上重试短暂的占用错误。
 */
function writeText(file, text, { platform = process.platform, renameSync = fs.renameSync } = {}) {
  let mode = 0o600;
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile()) throw new Error('trae_cli_config_unreadable');
    mode = stat.mode & 0o777;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporary, text, { mode, flag: 'wx' });
    for (let attempt = 0; ; attempt++) {
      try { renameSync(temporary, file); break; }
      catch (error) {
        if (platform !== 'win32' || !WINDOWS_RENAME_ERRORS.has(error.code) || attempt >= WINDOWS_RENAME_RETRIES) throw error;
        pause(attempt);
      }
    }
  } finally {
    try { fs.rmSync(temporary, { force: true }); } catch { /* 临时文件清理失败不覆盖原始错误。 */ }
  }
}

/**
 * 读取 Magpie 宿主写入的连接配置。
 * 文件缺失返回 null，非法 JSON 抛出 trae_cli_connection_invalid。
 */
function readControl(file) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); }
  catch (error) {
    if (error.code === 'ENOENT') return null;
    const failure = new Error('trae_cli_connection_unreadable');
    failure.cause = error;
    throw failure;
  }
  try { return JSON.parse(text); }
  catch { throw new Error('trae_cli_connection_invalid'); }
}

/**
 * 读取 Magpie 资源库文件。
 * 文件缺失时返回空资源库，非法 JSON 抛出 trae_cli_library_invalid。
 */
function readLibrary(file) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); }
  catch (error) {
    if (error.code === 'ENOENT') return { mcp: [] };
    const failure = new Error('trae_cli_library_unreadable');
    failure.cause = error;
    throw failure;
  }
  try { return JSON.parse(text); }
  catch { throw new Error('trae_cli_library_invalid'); }
}

/**
 * 读取当前同步状态；文件缺失或损坏时返回 null。
 * 该结果仅用于判断是否需要重写状态文件。
 */
function readStatus(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

/**
 * 写入桥接 /health 读取的同步状态文件。
 * 使用与原生同步相同的 JSON 结构，便于统一展示同步状态。
 */
function writeStatus(file, status) {
  writeText(file, JSON.stringify(status, null, 2));
}

/**
 * 将 Magpie 当前连接配置的模型与资源库 MCP 同步到 traecli.toml。
 * 连接有效时写入或更新受管区块；断开时仅移除受管区块并更新状态。
 * 未提供 library 路径时只同步模型，不触碰 MCP 受管区块。
 */
export function syncTraeCli({ config, control, status, library, port = DEFAULT_PORT, token = LOCAL_TOKEN } = {}) {
  if (!config) throw new Error('trae_cli_config_unavailable');
  if (!control) throw new Error('trae_cli_connection_unavailable');
  if (!status) throw new Error('trae_cli_status_unavailable');
  const connection = readControl(control);
  const connected = connection?.version === 2 && typeof connection.gatewayKey === 'string' &&
    !!connection.gatewayKey && Array.isArray(connection.models);
  const models = connected
    ? connection.models.filter(model => model && typeof model.id === 'string' && model.id.trim())
    : [];
  const managesMcp = typeof library === 'string' && library.length > 0;
  const current = readText(config);
  const scan = scanUserNamespaces(current);
  const mcpServers = connected && managesMcp
    ? dedupeByName(selectLibraryMcp(readLibrary(library))).filter(entry => !scan.owned.has(entry.name)) : [];
  const modelBlock = connected ? renderManagedModels(models, { port, token }) : '';
  const mcpBlock = managesMcp && connected ? renderManagedMcp(mcpServers) : '';
  // 先判定再写入：一旦表头与用户已有的定义冲突，整份配置就无法解析。
  if (modelBlock && scan.closed.models) {
    console.error('Trae CLI sync: the configuration defines models in a form this plugin cannot extend; nothing was written');
    throw new Error('trae_cli_models_namespace_closed');
  }
  if (mcpBlock && scan.closed.mcp) {
    console.error('Trae CLI sync: the configuration defines mcp_servers in a form this plugin cannot extend; nothing was written');
    throw new Error('trae_cli_mcp_namespace_closed');
  }
  let next = mergeManagedModels(current, modelBlock);
  if (managesMcp) next = mergeManagedMcp(next, mcpBlock);
  const configChanged = next !== current;
  if (configChanged) writeText(config, next);
  const updatedAt = new Date().toISOString();
  const nextStatus = { state: connected ? 'synced' : 'disconnected', models: models.length,
    ...(managesMcp ? { mcp: mcpServers.length } : {}), updatedAt };
  const previousStatus = readStatus(status);
  const statusChanged = !previousStatus || previousStatus.state !== nextStatus.state ||
    previousStatus.models !== nextStatus.models || previousStatus.mcp !== nextStatus.mcp ||
    previousStatus.code !== undefined;
  if (statusChanged) writeStatus(status, nextStatus);
  if (configChanged || statusChanged) {
    const summary = `synced ${models.length} model(s)${managesMcp ? ` and ${mcpServers.length} MCP server(s)` : ''}`;
    console.log(`Trae CLI sync: ${connected ? summary : 'disconnected'}`);
  }
  return { ...nextStatus, changed: configChanged || statusChanged };
}

/**
 * 将 Magpie 当前连接配置的模型同步到 traecli.toml。
 * 仅管理模型受管区块，供只需要模型同步的调用方使用。
 */
export function syncTraeCliModels({ config, control, status, port = DEFAULT_PORT, token = LOCAL_TOKEN } = {}) {
  return syncTraeCli({ config, control, status, port, token });
}

/**
 * 启动 Trae CLI 后台同步。
 * 周期性核对连接配置、资源库 MCP 和 traecli.toml 受管区块，失败时记录状态码并等待下次重试。
 */
export function startTraeCliSync({ paths = syncPaths(), config, port = DEFAULT_PORT, token = LOCAL_TOKEN,
  interval = 5000, bridgeListening, library = magpieLibraryPath() } = {}) {
  const location = config ? { config } : detectTraeCli();
  if (!location) return null;
  let busy = null;
  let stopped = false;
  let lastError = '';
  /**
   * 执行一次同步检查并合并并发请求。
   * 桥接未监听且仍处于连接状态时跳过发布，断开清理仍会执行。
   */
  const tick = () => {
    if (stopped || busy) return busy;
    if (bridgeListening && !bridgeListening()) {
      let connected = false;
      try {
        const control = JSON.parse(fs.readFileSync(paths.control, 'utf8'));
        connected = control?.version === 2 && typeof control.gatewayKey === 'string' &&
          !!control.gatewayKey && Array.isArray(control.models);
      } catch { /* 交给同步流程报告连接配置错误。 */ }
      if (connected) return undefined;
    }
    busy = Promise.resolve()
      .then(() => syncTraeCli({ config: location.config, control: paths.control, status: paths.status, library, port, token }))
      .then(() => { lastError = ''; })
      .catch(error => {
        const message = error?.message || '';
        const code = /^[a-z_0-9]+$/.test(message) ? message : 'trae_cli_sync_failed';
        if (code !== lastError) {
          const detail = code === message ? '' : ` (${message || 'unexpected_error'})`;
          console.error(`Trae CLI sync: ${code}${detail}`);
          lastError = code;
        }
        try {
          writeStatus(paths.status, { state: 'pending', code, updatedAt: new Date().toISOString() });
        } catch { /* 保留可恢复的配置，等待下一次同步重试。 */ }
      })
      .finally(() => { busy = null; });
    return busy;
  };
  const ready = tick();
  const timer = setInterval(tick, interval);
  timer.unref?.();
  return { ready, config: location.config, stop: async () => { stopped = true; clearInterval(timer); await busy; } };
}
