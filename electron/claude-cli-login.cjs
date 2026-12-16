// Claude Code 独立多账号登录（借鉴 yetone/magpie claude_signin.go 与 stablyai/orca claude-accounts/sign-in）：
// - 不手写 Anthropic OAuth 协议，而是为本次登录创建临时隔离目录作为 CLAUDE_CONFIG_DIR，
//   运行官方 `claude auth login --claudeai`，登录完读出凭据与 oauthAccount 身份后清理临时目录，
//   完全不覆盖本机 ~/.claude 的当前账号，且独立登录会获得全新的 refresh token 链，与本机互不踢号。
// - Windows 链接拦截（对齐 Magpie TookOpenedURL）：Claude Code 调 BROWSER 时不经 shell，
//   打包版将 BROWSER 指向 QuotaDesk.exe + 环境变量 QD_OPENED_URL_FILE=<临时文件>，子进程早退写下
//   带 localhost 回调的授权链接，用户浏览器点完即可自动完成（无需复制粘贴）；开发态或无法自动回调时，
//   自动回落捕获 stdout 打印的授权链并支持粘贴回调链接 / code#state 写回 stdin。
// - 记录 refreshTokenExpiresAt（Claude Code 未写时按 Magpie 口径取登录起 30 天上限，
//   刷新 access token 不会顺延该期限），供界面提前 7 天预警即将过期。
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn, execFile, execFileSync } = require('node:child_process');
const {
  CLAUDE_PROFILE_KEY,
  claudeOauthKeyOf,
  claudeOauthOf,
  cliIdentity,
} = require('./cli-auth.cjs');

const CLAUDE_LOGIN_TMP_ROOT = 'quota-desk-claude-login';
const CLAUDE_AUTHORIZE_HOSTS = new Set(['claude.ai', 'claude.com']);
const CLAUDE_AUTHORIZE_PATHS = new Set(['/oauth/authorize', '/cai/oauth/authorize']);
const CLAUDE_CODE_CALLBACK_HOSTS = new Set(['platform.claude.com', 'console.anthropic.com']);
const DEFAULT_CLAUDE_REFRESH_TTL_MS = 30 * 86_400_000;
const LOGIN_START_MS = 30_000;
const LOGIN_GRACE_MS = 2_500;
const OPENED_URL_EXTRA_WAIT_MS = 600;
const LOGIN_WAIT_MS = 10 * 60_000;
const LOGIN_FINISH_MS = 60_000;
const STATUS_PROBE_TIMEOUT_MS = 10_000;
const MAX_CREDENTIAL_BYTES = 128 * 1024;
const MAX_OUTPUT_CHARS = 32 * 1024;

// 清洗可能干扰隔离登录的环境变量（对齐 Orca environment.ts 与 Magpie claude_signin.go）
const SCRUBBED_ENV_KEYS = new Set([
  'CLAUDE_CONFIG_DIR', 'CLAUDE_SECURESTORAGE_CONFIG_DIR', 'CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT',
  'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_CUSTOM_HEADERS',
  'CLAUDE_CODE_OAUTH_TOKEN', 'AWS_BEARER_TOKEN_BEDROCK', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX',
  'BROWSER', 'QD_OPENED_URL_FILE', 'ELECTRON_RUN_AS_NODE', 'CHROME_CRASHPAD_PIPE_NAME',
]);
const PROXY_ENV_KEYS = new Set(['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY']);

const activeLoginDirs = new Set();

const readEnvKey = (env, name, platform = process.platform) => {
  if (!env || typeof env !== 'object') return undefined;
  if (platform !== 'win32') return env[name];
  const target = name.toUpperCase();
  const key = Object.keys(env).find((item) => item.toUpperCase() === target);
  return key === undefined ? undefined : env[key];
};

const hasEnvKey = (env, name, platform = process.platform) => {
  if (!env || typeof env !== 'object') return false;
  if (platform !== 'win32') return Object.prototype.hasOwnProperty.call(env, name);
  const target = name.toUpperCase();
  return Object.keys(env).some((item) => item.toUpperCase() === target);
};

// 去除终端 ANSI 转义序列，避免截断或污染链接解析
const stripAnsi = (text) => String(text || '')
  .replace(/\x1B(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1B]*(?:\x07|\x1B\\)|[@-Z\\-_])/g, '');

const isLoopbackHost = (host) => {
  const normalized = String(host || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  return normalized === 'localhost' || normalized === '127.0.0.1' || normalized === '::1';
};

const isCodeLike = (value) => {
  const text = String(value || '');
  return text.length > 0 && text.length <= 4096 && /^[A-Za-z0-9._~-]+$/.test(text);
};

const normalizeExpiryMs = (value) => {
  if (value === undefined || value === null || value === '') return null;
  const num = Number(value);
  if (Number.isFinite(num) && num > 0) return num < 1e10 ? num * 1000 : num;
  const parsed = Date.parse(String(value));
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
};

// 查找本机 claude CLI 二进制；支持 CLAUDE_CLI_PATH 覆盖（设为 none/off/false/0 可显式禁用，便于测试）
function findClaudeBinary({ env = process.env, home = os.homedir(), platform = process.platform, exists = fs.existsSync } = {}) {
  if (hasEnvKey(env, 'CLAUDE_CLI_PATH', platform)) {
    const explicit = String(readEnvKey(env, 'CLAUDE_CLI_PATH', platform) || '').trim();
    if (!explicit || /^(?:none|off|false|0)$/i.test(explicit)) return null;
    return exists(explicit) ? explicit : null;
  }
  const win = platform === 'win32';
  const pathLib = win ? path.win32 : path.posix;
  const names = win ? ['claude.exe', 'claude.cmd', 'claude.bat'] : ['claude'];
  const candidates = [];
  const searchPath = String(readEnvKey(env, 'PATH', platform) || '');
  for (const dir of searchPath.split(win ? ';' : ':')) {
    const cleaned = dir.replace(/^"|"$/g, '').trim();
    if (cleaned) candidates.push(...names.map((name) => pathLib.join(cleaned, name)));
  }
  const localAppData = readEnvKey(env, 'LOCALAPPDATA', platform) || (win ? pathLib.join(home, 'AppData', 'Local') : '');
  const appData = readEnvKey(env, 'APPDATA', platform) || (win ? pathLib.join(home, 'AppData', 'Roaming') : '');
  const extraDirs = win
    ? [
      pathLib.join(home, '.local', 'bin'),
      pathLib.join(home, '.claude', 'local'),
      pathLib.join(localAppData, 'Programs', 'claude-code'),
      pathLib.join(localAppData, 'claude'),
      pathLib.join(appData, 'npm'),
    ]
    : [
      pathLib.join(home, '.local', 'bin'),
      pathLib.join(home, '.claude', 'local'),
      '/usr/local/bin',
      '/opt/homebrew/bin',
    ];
  for (const dir of extraDirs) candidates.push(...names.map((name) => pathLib.join(dir, name)));
  const seen = new Set();
  for (const candidate of candidates) {
    const norm = win ? candidate.toLowerCase() : candidate;
    if (seen.has(norm)) continue;
    seen.add(norm);
    try { if (exists(candidate)) return candidate; } catch {}
  }
  return null;
}

const proxyUrlFromConfig = (proxyConfig) => {
  if (!proxyConfig || typeof proxyConfig !== 'object') return null;
  if (proxyConfig.mode === 'direct') return { mode: 'direct', url: null };
  const raw = String(proxyConfig.proxyRules || '').trim();
  if (!raw) return { mode: 'system', url: null };
  const parts = raw.split(';').map((item) => item.trim()).filter(Boolean);
  const selected = parts.find((item) => /^https=/i.test(item)) || parts[0] || '';
  const prefixMatch = selected.match(/^([a-z0-9]+)=(.*)$/i);
  const ruleKey = prefixMatch ? prefixMatch[1].toLowerCase() : '';
  const target = (prefixMatch ? prefixMatch[2] : selected).trim();
  if (!target) return { mode: 'system', url: null };
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(target)) return { mode: 'manual', url: target };
  if (ruleKey === 'socks' || ruleKey === 'socks5') return { mode: 'manual', url: `socks5://${target}` };
  if (ruleKey === 'socks4') return { mode: 'manual', url: `socks4://${target}` };
  return { mode: 'manual', url: `http://${target}` };
};

// 构造隔离环境：强制 CLAUDE_CONFIG_DIR 指向临时目录；代理按 Bun 约束仅透传 HTTP(S) 代理
function buildIsolatedClaudeEnv(baseEnv = process.env, isolatedDir, { platform = process.platform, proxyConfig = null, browser = '', openedUrlFile = '' } = {}) {
  const proxy = proxyUrlFromConfig(proxyConfig);
  const env = {};
  for (const [key, value] of Object.entries(baseEnv || {})) {
    const upper = key.toUpperCase();
    if (SCRUBBED_ENV_KEYS.has(upper)) continue;
    if (proxy && (proxy.mode === 'direct' || proxy.mode === 'manual') && PROXY_ENV_KEYS.has(upper)) continue;
    env[key] = value;
  }
  env.CLAUDE_CONFIG_DIR = isolatedDir;
  if (browser) env.BROWSER = browser;
  if (openedUrlFile) env.QD_OPENED_URL_FILE = openedUrlFile;
  let socksProxySkipped = false;
  if (proxy?.mode === 'manual' && proxy.url) {
    if (/^https?:\/\//i.test(proxy.url)) {
      env.HTTPS_PROXY = proxy.url;
      env.HTTP_PROXY = proxy.url;
    } else {
      // Claude Code 运行时（Bun）仅支持 http/https 代理，不支持 socks5
      socksProxySkipped = true;
    }
  }
  return { env, socksProxySkipped };
}

const cmdMeta = /([()\][%!^"`<>&|;, *?])/g;
const escapeCmdArg = (value) => {
  const text = String(value);
  if (/[\0\r\n]/.test(text)) throw new Error('Windows 命令参数包含非法换行或空字节');
  return `"${text.replace(/(?=(\\+?)?)\1"/g, '$1$1\\"').replace(/(?=(\\+?)?)\1$/, '$1$1')}"`.replace(cmdMeta, '^$1');
};

const claudeSpawnSpec = (file, args, platform = process.platform, env = process.env) => {
  if (platform !== 'win32' || !/\.(?:cmd|bat)$/i.test(file)) return { file, args, options: {} };
  if (/[\0\r\n]/.test(String(file))) throw new Error('Windows 命令路径包含非法换行或空字节');
  const command = [path.win32.normalize(file).replace(cmdMeta, '^$1'), ...args.map(escapeCmdArg)].join(' ');
  return {
    file: readEnvKey(env, 'COMSPEC', platform) || 'cmd.exe',
    args: ['/d', '/v:off', '/s', '/c', `"${command}"`],
    options: { windowsVerbatimArguments: true, windowsHide: true },
  };
};

const killProcessTree = (child, platform = process.platform) => {
  if (!child?.pid) return Promise.resolve();
  if (platform === 'win32') {
    return new Promise((resolve) => {
      let settled = false;
      const done = () => { if (!settled) { settled = true; resolve(); } };
      try {
        const killer = spawn('taskkill', ['/T', '/F', '/PID', String(child.pid)], { stdio: 'ignore', windowsHide: true });
        killer.once('error', () => { try { child.kill('SIGKILL'); } catch {} done(); });
        killer.once('close', () => { try { child.kill('SIGKILL'); } catch {} done(); });
        const fallback = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} done(); }, 1_000);
        fallback.unref?.();
      } catch {
        try { child.kill('SIGKILL'); } catch {}
        done();
      }
    });
  }
  try { process.kill(-child.pid, 'SIGKILL'); } catch {
    try { child.kill('SIGKILL'); } catch {}
  }
  return Promise.resolve();
};

const loginTempRoot = (customRoot) => customRoot || path.join(os.tmpdir(), CLAUDE_LOGIN_TMP_ROOT);

async function sweepStaleClaudeLoginDirs(customRoot, { platform = process.platform, deleteKeychain = deleteMacKeychainCredentials } = {}) {
  const root = loginTempRoot(customRoot);
  const entries = await fsp.readdir(root).catch(() => []);
  await Promise.all(
    entries
      .filter((name) => !activeLoginDirs.has(name))
      .map(async (name) => {
        const dirPath = path.join(root, name);
        if (platform === 'darwin') await deleteKeychain(dirPath).catch(() => {});
        await fsp.rm(dirPath, { recursive: true, force: true }).catch(() => {});
      }),
  );
}

const removeDirWithRetry = async (dirPath) => {
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      await fsp.rm(dirPath, { recursive: true, force: true });
      return;
    } catch (error) {
      if (attempt === 3 || !['EBUSY', 'EPERM', 'ENOTEMPTY'].includes(error?.code)) return;
      await new Promise((resolve) => setTimeout(resolve, 60 * (attempt + 1)));
    }
  }
};

// macOS Keychain 辅助：Claude Code 在 macOS 上会按 CLAUDE_CONFIG_DIR 的 SHA-256 前 8 位写入 Keychain
const claudeKeychainService = (configDir) => {
  const suffix = crypto.createHash('sha256').update(String(configDir).normalize('NFC')).digest('hex').slice(0, 8);
  return `Claude Code-credentials-${suffix}`;
};

const getMacKeychainAccount = () => {
  try {
    const user = process.env.USER || process.env.USERNAME || os.userInfo().username;
    return /^[a-zA-Z0-9._-]+$/.test(user) ? user : 'claude-code-user';
  } catch { return 'claude-code-user'; }
};

const execSecurity = (args, timeoutMs = 8_000) => new Promise((resolve, reject) => {
  execFile('security', args, { timeout: timeoutMs, maxBuffer: MAX_CREDENTIAL_BYTES * 2 }, (error, stdout) => {
    if (error) reject(error);
    else resolve(String(stdout || '').trim());
  });
});

const decodeMacKeychainSecret = (raw) => {
  const text = String(raw || '').trim();
  if (!text) return '';
  if (text.startsWith('{')) return text;
  if (/^[0-9a-fA-F]+$/.test(text) && text.length % 2 === 0) {
    try {
      const decoded = Buffer.from(text, 'hex').toString('utf8').trim();
      if (decoded.startsWith('{')) return decoded;
    } catch {}
  }
  return text;
};

const readMacKeychainCredentials = async (configDir) => {
  if (process.platform !== 'darwin') return null;
  const service = claudeKeychainService(configDir);
  const account = getMacKeychainAccount();
  try {
    const raw = await execSecurity(['find-generic-password', '-s', service, '-a', account, '-w']);
    const decoded = decodeMacKeychainSecret(raw);
    return decoded ? JSON.parse(decoded) : null;
  } catch { return null; }
};

const deleteMacKeychainCredentials = async (configDir) => {
  if (process.platform !== 'darwin') return;
  const service = claudeKeychainService(configDir);
  const account = getMacKeychainAccount();
  try { await execSecurity(['delete-generic-password', '-s', service, '-a', account]); } catch {}
};

// 解析链接是否属于 Claude OAuth 授权链接，并提取回调端口 / state 信息
function inspectClaudeAuthorizeUrl(rawUrl) {
  let parsed;
  try { parsed = new URL(String(rawUrl || '').trim()); } catch { return null; }
  if (parsed.protocol !== 'https:' || !CLAUDE_AUTHORIZE_HOSTS.has(parsed.hostname.toLowerCase())) return null;
  if (!CLAUDE_AUTHORIZE_PATHS.has(parsed.pathname)) return null;
  const state = parsed.searchParams.get('state') || '';
  const redirectRaw = parsed.searchParams.get('redirect_uri') || '';
  let loopbackPort = '';
  let loopbackPath = '';
  if (redirectRaw) {
    try {
      const redirect = new URL(redirectRaw);
      if (redirect.protocol === 'http:' && isLoopbackHost(redirect.hostname) && redirect.port) {
        loopbackPort = redirect.port;
        loopbackPath = redirect.pathname || '/callback';
      }
    } catch {}
  }
  return {
    url: parsed.toString(),
    state,
    isLoopback: Boolean(loopbackPort),
    loopbackPort,
    loopbackPath,
  };
}

// 从 Claude CLI 输出中提取全部授权链接；流式读取默认要求末尾带空白符，避免跨 chunk 截断
function extractClaudeAuthorizeUrls(output, { requireTrailingSpace = true } = {}) {
  const plain = stripAnsi(output);
  const pattern = requireTrailingSpace ? /(https:\/\/[^\s"'<>]+)\s/g : /(https:\/\/[^\s"'<>]+)(?:\s|$)/g;
  const found = [];
  const seen = new Set();
  for (const match of plain.matchAll(pattern)) {
    const info = inspectClaudeAuthorizeUrl(match[1].replace(/[).,;\]}]+$/, ''));
    if (info && !seen.has(info.url)) {
      seen.add(info.url);
      found.push(info);
    }
  }
  return found;
}

const extractClaudeAuthorizeUrl = (output, options) => extractClaudeAuthorizeUrls(output, options)[0] || null;

// 识别用户粘贴的回调地址或 code#state（完整对齐 Magpie claude_signin.go claudePaste）
function parseClaudePastedInput(raw, { mode, loopbackPort = '', loopbackPath = '/callback', openedState = '', codeState = '' } = {}) {
  const trimmed = String(raw || '').trim();
  if (!trimmed || /[\r\n]/.test(trimmed)) {
    throw new Error('请粘贴 Claude 页面显示的授权码（code#state），或浏览器最终跳转的完整地址');
  }
  const notOurs = new Error('该授权码或链接来自其它 Claude 登录会话，请使用当前页面链接完成授权后再粘贴');
  const noHash = new Error('请粘贴 Claude 页面显示的完整授权码（包含 # 及后面的部分）');
  const candidate = /^(?:localhost|127\.0\.0\.1|\[::1\]):/i.test(trimmed) ? `http://${trimmed}` : trimmed;

  if (/^https?:\/\//i.test(candidate)) {
    let parsed;
    try { parsed = new URL(candidate); } catch {
      throw new Error('链接格式无效，请粘贴授权码或浏览器完整地址');
    }
    if (isLoopbackHost(parsed.hostname)) {
      const code = parsed.searchParams.get('code') || '';
      const state = parsed.searchParams.get('state') || '';
      if (!loopbackPort || parsed.port !== String(loopbackPort) || !code || (openedState && state !== openedState)) {
        throw notOurs;
      }
      return { kind: 'loopback', port: loopbackPort, path: loopbackPath || '/callback', query: parsed.searchParams.toString() };
    }
    if (CLAUDE_CODE_CALLBACK_HOSTS.has(parsed.hostname.toLowerCase()) && parsed.pathname === '/oauth/code/callback') {
      const code = parsed.searchParams.get('code') || '';
      const got = parsed.searchParams.get('state') || '';
      if (!isCodeLike(code)) throw new Error('该回调页面链接缺少有效的授权码，请直接复制页面显示的 code#state');
      if (!got && !codeState) throw noHash;
      if (got && codeState && got !== codeState) throw notOurs;
      return { kind: 'stdin', value: `${code}#${got || codeState}` };
    }
    throw new Error('该链接既不是 Claude 授权码页面，也不是本地回调地址，请粘贴页面显示的 code#state');
  }

  const hashIdx = trimmed.indexOf('#');
  const code = hashIdx >= 0 ? trimmed.slice(0, hashIdx) : trimmed;
  const got = hashIdx >= 0 ? trimmed.slice(hashIdx + 1) : '';
  if (!isCodeLike(code) || (hashIdx >= 0 && !isCodeLike(got))) {
    throw new Error('请粘贴页面显示的完整授权码（如 xxxx#yyyy）或完整回调地址');
  }
  if (hashIdx >= 0) {
    if (codeState && got !== codeState) throw notOurs;
    return { kind: 'stdin', value: trimmed };
  }
  if (mode === 'callback' && loopbackPort && openedState) {
    const query = new URLSearchParams({ code, state: openedState }).toString();
    return { kind: 'loopback', port: loopbackPort, path: loopbackPath || '/callback', query };
  }
  if (codeState) {
    return { kind: 'stdin', value: `${code}#${codeState}` };
  }
  throw noHash;
}

// 构造隔离登录后的 Claude 快照对象（附着 isolated 标记与 30 天 refreshTokenExpiresAt）
function buildIsolatedClaudeSnapshot(rawCredentials, oauthAccount = {}, statusInfo = {}, nowMs = Date.now()) {
  if (!rawCredentials || typeof rawCredentials !== 'object') {
    throw new Error('Claude Code 登录完成，但未在隔离目录中找到可读取的凭据文件');
  }
  const oauthKey = claudeOauthKeyOf(rawCredentials);
  const oauth = claudeOauthOf(rawCredentials);
  if (!oauthKey || !oauth) {
    throw new Error('Claude Code 凭据格式不可识别（缺少 OAuth 令牌），请重试');
  }
  const accessToken = String(oauth.accessToken || oauth.access_token || '').trim();
  const refreshToken = String(oauth.refreshToken || oauth.refresh_token || '').trim();
  if (!accessToken && !refreshToken) {
    throw new Error('Claude Code 凭据为空，请重新授权');
  }
  const existingRefreshExp = normalizeExpiryMs(oauth.refreshTokenExpiresAt ?? oauth.refresh_token_expires_at);
  const refreshTokenExpiresAt = existingRefreshExp || (nowMs + DEFAULT_CLAUDE_REFRESH_TTL_MS);

  const accountUuid = String(oauthAccount?.accountUuid || '').trim();
  const emailAddress = String(oauthAccount?.emailAddress || statusInfo?.email || '').trim().toLowerCase();
  const organizationUuid = String(oauthAccount?.organizationUuid || '').trim();
  const organizationName = String(oauthAccount?.organizationName || statusInfo?.orgName || '').trim();

  const nextOauth = {
    ...oauth,
    refreshTokenExpiresAt,
    ...(!oauth.subscriptionType && statusInfo?.subscriptionType ? { subscriptionType: statusInfo.subscriptionType } : {}),
  };
  const profile = {
    ...(accountUuid ? { accountUuid } : {}),
    ...(emailAddress ? { emailAddress } : {}),
    ...(organizationUuid ? { organizationUuid } : {}),
    ...(organizationName ? { organizationName } : {}),
    isolated: true,
    refreshTokenExpiresAt,
  };
  const auth = {
    ...rawCredentials,
    [oauthKey]: nextOauth,
    [CLAUDE_PROFILE_KEY]: profile,
  };
  const identity = cliIdentity('claude', auth);
  if (!identity) {
    throw new Error('未能从 Claude 登录结果中提取账号标识，请重新授权');
  }
  return {
    auth,
    display: identity.display || emailAddress || '',
    fingerprint: identity.fingerprint,
    expiresAt: new Date(refreshTokenExpiresAt).toISOString(),
  };
}

const readJsonBounded = async (filePath) => {
  try {
    const stat = await fsp.lstat(filePath);
    if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_CREDENTIAL_BYTES) return null;
    return JSON.parse(await fsp.readFile(filePath, 'utf8'));
  } catch { return null; }
};

// 读取隔离目录下的登录结果（必要时用 `claude auth status --json` 补齐邮箱 / 套餐）
async function readIsolatedClaudeResult({ binaryPath, isolatedDir, env, platform, spawnFn = spawn, nowMs = Date.now() }) {
  const credentials = (platform === 'darwin' ? await readMacKeychainCredentials(isolatedDir) : null)
    || await readJsonBounded(path.join(isolatedDir, '.credentials.json'));
  const claudeJson = await readJsonBounded(path.join(isolatedDir, '.claude.json'));
  const oauthAccount = (claudeJson && typeof claudeJson.oauthAccount === 'object' && claudeJson.oauthAccount) ? claudeJson.oauthAccount : {};
  let statusInfo = {};
  if (!oauthAccount.emailAddress || !oauthAccount.accountUuid) {
    statusInfo = await probeClaudeAuthStatus({ binaryPath, isolatedDir, env, platform, spawnFn });
  }
  return buildIsolatedClaudeSnapshot(credentials, oauthAccount, statusInfo, nowMs);
}

function probeClaudeAuthStatus({ binaryPath, isolatedDir, env, platform, spawnFn = spawn }) {
  return new Promise((resolve) => {
    let settled = false;
    let stdout = '';
    const done = (value) => { if (!settled) { settled = true; clearTimeout(timer); resolve(value); } };
    let child;
    try {
      const spec = claudeSpawnSpec(binaryPath, ['auth', 'status', '--json'], platform, env);
      child = spawnFn(spec.file, spec.args, {
        cwd: isolatedDir,
        env,
        detached: platform !== 'win32',
        ...spec.options,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
    } catch { done({}); return; }
    const timer = setTimeout(() => { killProcessTree(child, platform); done({}); }, STATUS_PROBE_TIMEOUT_MS);
    child.stdout?.on('data', (chunk) => {
      if (stdout.length < MAX_OUTPUT_CHARS) stdout += chunk.toString('utf8');
    });
    child.on('error', () => done({}));
    child.on('close', () => {
      try {
        const parsed = JSON.parse(stripAnsi(stdout).trim());
        done(parsed && typeof parsed === 'object' ? parsed : {});
      } catch { done({}); }
    });
  });
}

function classifyClaudeLoginError(output, code, { socksProxySkipped = false } = {}) {
  const plain = stripAnsi(output).trim();
  const lower = plain.toLowerCase();
  if (/unknown option.*--claudeai|unknown command.*auth/i.test(plain)) {
    return '本机 Claude Code CLI 版本过旧，不支持独立登录（claude auth login --claudeai），请先运行 `claude update` 或升级 @anthropic-ai/claude-code 后重试';
  }
  if (/access_denied|authorization.*denied|sign-?in.*denied|login.*denied/i.test(plain)) {
    return 'Claude 授权已在浏览器中被拒绝或取消，请重试';
  }
  if (/invalid_grant|invalid.*code|code.*expired/i.test(lower)) {
    return '授权码无效或已过期，请重新获取登录链接后再试';
  }
  if (socksProxySkipped && /connect|proxy|econn|timeout|failed|network/i.test(lower)) {
    return 'Claude Code CLI 运行时仅支持 HTTP/HTTPS 代理（不支持 SOCKS5），请在「设置 → 网络代理」改用 HTTP 代理地址后重试';
  }
  const lines = plain.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
    .filter((line) => !/^Paste code here if prompted/i.test(line));
  const last = (lines[lines.length - 1] || '').slice(0, 160);
  if (last) return `Claude 独立登录失败：${last}`;
  return `Claude 独立登录进程异常退出（code ${code ?? 'unknown'}）`;
}

const shQuote = (value) => `'${String(value).replace(/'/g, "'\\''")}'`;

// 准备 BROWSER 拦截器：
// - POSIX：shell 脚本写入 .opened-url 文件
// - Windows 打包态（传入 browserExePath）：QuotaDesk.exe + QD_OPENED_URL_FILE 早退钩子
// - Windows 开发态：指向不存在的 noop exe，迫使 Claude 打印授权链并走 code#state 粘贴
async function prepareClaudeBrowserInterceptor(isolatedDir, { platform = process.platform, browserExePath = '' } = {}) {
  const openedUrlFile = path.join(isolatedDir, '.opened-url');
  if (platform !== 'win32') {
    const helperPath = path.join(isolatedDir, '.qd-browser');
    const tmpFile = `${openedUrlFile}.tmp`;
    const script = `#!/bin/sh\nprintf '%s' "$1" > ${shQuote(tmpFile)} && mv ${shQuote(tmpFile)} ${shQuote(openedUrlFile)}\n`;
    await fsp.writeFile(helperPath, script, { mode: 0o700 });
    return { browser: helperPath, openedUrlFile, expectsOpenedUrl: true };
  }
  if (browserExePath && fs.existsSync(browserExePath)) {
    return { browser: browserExePath, openedUrlFile, expectsOpenedUrl: true };
  }
  return { browser: path.join(isolatedDir, 'qd-noop-browser.exe'), openedUrlFile, expectsOpenedUrl: false };
}

// 启动 Claude Code 独立登录会话（隔离 CLAUDE_CONFIG_DIR + `claude auth login --claudeai`）
async function startClaudeCliLogin(options = {}) {
  const env = options.env || process.env;
  const platform = options.platform || process.platform;
  const realHome = options.home || os.homedir();
  const spawnFn = options.spawn || spawn;
  const fetcher = options.fetcher || globalThis.fetch;
  const binaryPath = options.binaryPath !== undefined
    ? options.binaryPath
    : findClaudeBinary({ env, home: realHome, platform, exists: options.exists });

  if (!binaryPath) {
    throw new Error('未检测到本机 Claude Code CLI（claude 命令），请先安装 Claude Code 后再使用独立登录，或切换本机登录后使用「导入本机登录」');
  }

  const root = loginTempRoot(options.tempRoot);
  const dirName = `qd-claude-${crypto.randomBytes(6).toString('hex')}`;
  const isolatedDir = path.join(root, dirName);
  activeLoginDirs.add(dirName);

  let interceptor;
  let isolatedEnv;
  let socksProxySkipped = false;
  let spec;
  try {
    await fsp.mkdir(isolatedDir, { recursive: true, mode: 0o700 });
    interceptor = await prepareClaudeBrowserInterceptor(isolatedDir, {
      platform,
      browserExePath: options.browserExePath || '',
    });
    const built = buildIsolatedClaudeEnv(env, isolatedDir, {
      platform,
      proxyConfig: options.proxyConfig,
      browser: interceptor.browser,
      openedUrlFile: interceptor.expectsOpenedUrl ? interceptor.openedUrlFile : '',
    });
    isolatedEnv = built.env;
    socksProxySkipped = built.socksProxySkipped;
    spec = claudeSpawnSpec(binaryPath, ['auth', 'login', '--claudeai'], platform, isolatedEnv);
  } catch (setupError) {
    await removeDirWithRetry(isolatedDir);
    activeLoginDirs.delete(dirName);
    throw setupError;
  }

  return new Promise((resolve, reject) => {
    let child;
    let output = '';
    let settledStart = false;
    let status = 'waiting'; // waiting | success | failed | canceled
    let result = null;
    let errorMessage = '';
    let cleanupPromise = null;
    let openedInfo = null;
    let printedInfo = null;
    let openedUrlSettled = false;
    let activeMode = 'code';
    let submitting = false;
    const finishWaiters = [];

    const notifyFinish = () => {
      while (finishWaiters.length) finishWaiters.shift()();
    };

    const cleanup = () => {
      if (!cleanupPromise) {
        cleanupPromise = (async () => {
          clearTimeout(startTimer);
          clearTimeout(graceTimer);
          clearTimeout(waitTimer);
          clearInterval(openedPollTimer);
          try { child?.stdin?.end(); } catch {}
          await killProcessTree(child, platform);
          if (platform === 'darwin') await deleteMacKeychainCredentials(isolatedDir);
          await removeDirWithRetry(isolatedDir);
          activeLoginDirs.delete(dirName);
        })();
      }
      return cleanupPromise;
    };

    const cancelSync = () => {
      if (status === 'waiting') status = 'canceled';
      try { child?.stdin?.end(); } catch {}
      if (!child?.pid) return;
      if (platform === 'win32') {
        try {
          execFileSync('taskkill', ['/T', '/F', '/PID', String(child.pid)], { stdio: 'ignore', windowsHide: true, timeout: 1_500 });
          return;
        } catch {}
        try { child.kill('SIGKILL'); } catch {}
        return;
      }
      try { process.kill(-child.pid, 'SIGKILL'); } catch {
        try { child.kill('SIGKILL'); } catch {}
      }
    };

    let graceTimer = null;
    const publishStart = () => {
      if (settledStart) return;
      settledStart = true;
      clearTimeout(startTimer);
      clearTimeout(graceTimer);
      activeMode = openedInfo?.isLoopback ? 'callback' : 'code';
      const url = activeMode === 'callback' ? openedInfo.url : (printedInfo?.url || openedInfo?.url || '');
      const fallbackUrl = activeMode === 'callback' ? (printedInfo?.url || '') : '';
      resolve({
        mode: activeMode,
        url,
        fallbackUrl,
        poll,
        submitCode,
        getAuth: () => result,
        cancel: async () => {
          if (status === 'waiting') status = 'canceled';
          notifyFinish();
          await cleanup();
        },
        cancelSync,
      });
    };

    const tryPublish = () => {
      if (settledStart) return;
      if (openedInfo?.isLoopback && printedInfo) {
        publishStart();
        return;
      }
      if (openedInfo?.isLoopback && !graceTimer) {
        // 已拿到 BROWSER 拦截的本地回调链：稍等 printed 链到达（以捕获 codeState），超时立即发布
        graceTimer = setTimeout(() => publishStart(), options.openedExtraWaitMs ?? OPENED_URL_EXTRA_WAIT_MS);
        graceTimer.unref?.();
        return;
      }
      if (printedInfo && (!interceptor.expectsOpenedUrl || openedUrlSettled)) {
        publishStart();
        return;
      }
      if (printedInfo && !graceTimer) {
        // 先看到了 stdout 打印链：等待 BROWSER 拦截链几秒，若未到达则以粘贴码模式发布
        graceTimer = setTimeout(() => publishStart(), options.graceMs ?? LOGIN_GRACE_MS);
        graceTimer.unref?.();
      }
    };

    const poll = () => {
      if (status === 'success' && result) {
        return { status: 'success', display: result.display, fingerprint: result.fingerprint, expiresAt: result.expiresAt };
      }
      if (status === 'failed') return { status: 'failed', error: errorMessage || 'Claude 登录失败' };
      if (status === 'canceled') return { status: 'canceled' };
      return {
        status: 'waiting',
        mode: activeMode,
        url: activeMode === 'callback' ? (openedInfo?.url || '') : (printedInfo?.url || openedInfo?.url || ''),
        fallbackUrl: activeMode === 'callback' ? (printedInfo?.url || '') : '',
      };
    };

    const submitCode = async (raw) => {
      if (status === 'success' && result) {
        return { auth: result.auth, display: result.display, fingerprint: result.fingerprint, expiresAt: result.expiresAt };
      }
      if (status !== 'waiting') {
        throw new Error(errorMessage || '本次 Claude 登录会话已结束，请重新获取登录链接');
      }
      if (submitting) throw new Error('正在验证授权，请勿重复提交');
      const parsed = parseClaudePastedInput(raw, {
        mode: activeMode,
        loopbackPort: openedInfo?.loopbackPort || '',
        loopbackPath: openedInfo?.loopbackPath || '/callback',
        openedState: openedInfo?.state || '',
        codeState: printedInfo?.state || '',
      });
      submitting = true;
      let finishTimer;
      try {
        if (parsed.kind === 'loopback') {
          if (typeof fetcher !== 'function') throw new Error('当前环境缺少本地回调发送能力');
          const callbackUrl = `http://127.0.0.1:${parsed.port}${parsed.path}?${parsed.query}`;
          let cbRes;
          try {
            cbRes = await fetcher(callbackUrl, { method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(15_000) });
          } catch (cbError) {
            throw new Error(`向本机 Claude 登录监听器转发回调失败：${cbError?.message || cbError}`);
          }
          if (cbRes && Number(cbRes.status) >= 400) {
            throw new Error(`本机 Claude 登录监听器拒绝了回调（HTTP ${cbRes.status}），请确认粘贴了本次登录的完整链接`);
          }
        } else {
          if (!child?.stdin || child.stdin.destroyed) throw new Error('Claude 登录进程已结束，请重新获取登录链接');
          child.stdin.write(`${parsed.value}\n`);
        }
        const waitDone = new Promise((res) => {
          if (status !== 'waiting') { res('done'); return; }
          finishWaiters.push(() => res('done'));
        });
        const timeoutDone = new Promise((res) => {
          finishTimer = setTimeout(() => res('timeout'), options.finishMs || LOGIN_FINISH_MS);
        });
        const outcome = await Promise.race([waitDone, timeoutDone]);
        if (outcome === 'timeout') {
          status = 'failed';
          errorMessage = '等待 Claude Code 换取令牌超时，请检查网络代理后重新登录';
          await cleanup();
          throw new Error(errorMessage);
        }
        if (status === 'success' && result) {
          return { auth: result.auth, display: result.display, fingerprint: result.fingerprint, expiresAt: result.expiresAt };
        }
        throw new Error(errorMessage || 'Claude 授权验证失败，请重新获取登录链接后再试');
      } finally {
        clearTimeout(finishTimer);
        submitting = false;
      }
    };

    try {
      child = spawnFn(spec.file, spec.args, {
        cwd: isolatedDir,
        env: isolatedEnv,
        detached: platform !== 'win32',
        ...spec.options,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (error) {
      cleanup().finally(() => reject(new Error(`启动 Claude Code 登录进程失败：${error.message}`)));
      return;
    }

    child.stdin?.on('error', () => {});

    const startTimer = setTimeout(() => {
      if (settledStart) return;
      // 超时前再宽松扫一次（允许末尾无换行符的完整输出）
      if (!printedInfo || !openedInfo) {
        for (const info of extractClaudeAuthorizeUrls(output, { requireTrailingSpace: false })) {
          if (!info.isLoopback && !printedInfo) printedInfo = info;
          else if (info.isLoopback && !openedInfo) openedInfo = info;
        }
      }
      if (openedInfo || printedInfo) {
        publishStart();
        return;
      }
      settledStart = true;
      const errMsg = classifyClaudeLoginError(output, null, { socksProxySkipped });
      cleanup().finally(() => reject(new Error(output.trim() ? errMsg : 'Claude Code 未在 30 秒内输出登录链接，请检查本机 claude CLI 是否正常或网络代理设置')));
    }, options.startMs || LOGIN_START_MS);

    const waitTimer = setTimeout(() => {
      if (status === 'waiting') {
        status = 'failed';
        errorMessage = 'Claude 独立登录等待超时，请重新发起';
        notifyFinish();
        cleanup();
      }
    }, options.waitMs || LOGIN_WAIT_MS);
    waitTimer.unref?.();

    const openedPollTimer = interceptor.expectsOpenedUrl
      ? setInterval(async () => {
        if (openedInfo || openedUrlSettled || status !== 'waiting') return;
        try {
          const text = (await fsp.readFile(interceptor.openedUrlFile, 'utf8')).trim();
          if (!text) return;
          const info = inspectClaudeAuthorizeUrl(text);
          if (info) {
            if (info.isLoopback) {
              openedInfo = info;
            } else if (!printedInfo) {
              printedInfo = info;
            }
            openedUrlSettled = true;
            clearInterval(openedPollTimer);
            tryPublish();
          }
        } catch {}
      }, 80)
      : null;
    openedPollTimer?.unref?.();

    const onOutput = (chunk) => {
      output += chunk.toString('utf8');
      if (output.length > MAX_OUTPUT_CHARS) output = output.slice(-MAX_OUTPUT_CHARS);
      if (!printedInfo || !openedInfo) {
        for (const info of extractClaudeAuthorizeUrls(output, { requireTrailingSpace: true })) {
          if (!info.isLoopback && !printedInfo) {
            printedInfo = info;
            tryPublish();
          } else if (info.isLoopback && !openedInfo) {
            openedInfo = info;
            tryPublish();
          }
        }
      }
    };

    child.stdout?.on('data', onOutput);
    child.stderr?.on('data', onOutput);

    child.on('error', (error) => {
      const msg = `启动 Claude Code CLI 失败：${error.message}`;
      if (!settledStart) {
        settledStart = true;
        cleanup().finally(() => reject(new Error(msg)));
        return;
      }
      if (status === 'waiting') {
        status = 'failed';
        errorMessage = msg;
        notifyFinish();
        cleanup();
      }
    });

    child.on('close', async (code) => {
      clearInterval(openedPollTimer);
      if (status === 'canceled') {
        await cleanup();
        return;
      }
      if (code === 0) {
        try {
          const extracted = await readIsolatedClaudeResult({
            binaryPath,
            isolatedDir,
            env: isolatedEnv,
            platform,
            spawnFn,
          });
          if (status === 'waiting') {
            result = extracted;
            await cleanup();
            if (status === 'waiting') {
              status = 'success';
              if (!settledStart) {
                settledStart = true;
                clearTimeout(startTimer);
                clearTimeout(graceTimer);
                resolve({
                  mode: activeMode,
                  url: openedInfo?.url || printedInfo?.url || '',
                  fallbackUrl: '',
                  poll,
                  submitCode,
                  getAuth: () => result,
                  cancel: cleanup,
                  cancelSync,
                });
              }
            }
          }
        } catch (readError) {
          if (status === 'waiting') {
            status = 'failed';
            errorMessage = readError?.message || '读取 Claude 登录凭据失败';
          }
          if (!settledStart) {
            settledStart = true;
            await cleanup();
            reject(new Error(errorMessage));
            return;
          }
        }
        await cleanup();
        notifyFinish();
        return;
      }

      const msg = classifyClaudeLoginError(output, code, { socksProxySkipped });
      if (!settledStart) {
        settledStart = true;
        await cleanup();
        reject(new Error(msg));
        return;
      }
      if (status === 'waiting') {
        status = 'failed';
        errorMessage = msg;
      }
      await cleanup();
      notifyFinish();
    });
  });
}

module.exports = {
  DEFAULT_CLAUDE_REFRESH_TTL_MS,
  findClaudeBinary,
  buildIsolatedClaudeEnv,
  inspectClaudeAuthorizeUrl,
  extractClaudeAuthorizeUrl,
  parseClaudePastedInput,
  buildIsolatedClaudeSnapshot,
  classifyClaudeLoginError,
  sweepStaleClaudeLoginDirs,
  startClaudeCliLogin,
  __test: {
    claudeKeychainService,
    decodeMacKeychainSecret,
    stripAnsi,
    proxyUrlFromConfig,
    shQuote,
  },
};
