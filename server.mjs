#!/usr/bin/env node
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";

const PLUGIN_ROOT = dirname(fileURLToPath(import.meta.url));
const SKILL_ROOT = join(PLUGIN_ROOT, "skills", "fnos-cli");
const PLUGIN_VERSION = "1.0.0";
const DEFAULT_TIMEOUT_MS = 120_000;
const WRITE_TIMEOUT_MS = 180_000;
const LOGIN_TIMEOUT_MS = 60_000;
const MAX_OUTPUT_BYTES = 56_000;
const MAX_ARGS = 60;
const MAX_ARG_CHARS = 4096;

const SENSITIVE_KEY = /^(?:access_token|refresh_token|id_token|token|secret|password|passwd|code_verifier|verifier|authorization_code|x_access_code|session_secret|client_secret)$/i;
const GLOBAL_OPTIONS = new Set([
  "--host",
  "--port",
  "--profile",
  "--scheme",
  "--allow-insecure-http",
  "--tls-insecure",
  "--code",
  "--authorize-only",
  "--refresh",
  "--no-open",
]);

export class ConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = "ConfigError";
  }
}

export class CliError extends Error {
  constructor(message) {
    super(message);
    this.name = "CliError";
  }
}

function text(env, key) {
  const value = env[key];
  return typeof value === "string" ? value.trim() : "";
}

export function parseBoolean(value, fallback, label) {
  if (value === undefined || value === null || String(value).trim() === "") return fallback;
  const normalized = String(value).trim().toLowerCase();
  if (["true", "1", "yes", "on"].includes(normalized)) return true;
  if (["false", "0", "no", "off"].includes(normalized)) return false;
  throw new ConfigError(`${label} 只能是 true 或 false，收到 ${JSON.stringify(value)}。`);
}

function validateHost(value) {
  if (!value) throw new ConfigError("缺少 NAS 地址（HOST）。");
  if (value.length > 255) throw new ConfigError("NAS 地址太长（最多 255 个字符）。");
  if (/[\s\x00-\x1f\x7f]/.test(value)) throw new ConfigError("NAS 地址不能包含空白或控制字符。");
  if (/^[-/?#]/.test(value) || value.includes("://")) throw new ConfigError("NAS 地址只填主机名或 IP，不要带 http://、/ 或查询参数。");
  if (value.includes(":") && !/^\[[0-9a-fA-F:.]+\]$/.test(value) && !/^[0-9a-fA-F:]*:[0-9a-fA-F:]+$/.test(value)) {
    throw new ConfigError("NAS 地址里不要带端口；请把端口填到 PORT。");
  }
  return value;
}

function validatePort(value) {
  if (!value) return undefined;
  if (!/^\d+$/.test(value)) throw new ConfigError(`端口必须是 1-65535 的整数，收到 ${JSON.stringify(value)}。`);
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new ConfigError(`端口必须是 1-65535 的整数，收到 ${JSON.stringify(value)}。`);
  return port;
}

function validateProfile(value) {
  const profile = value || "default";
  if (!/^[A-Za-z0-9_.-]{1,64}$/.test(profile)) {
    throw new ConfigError("PROFILE 只能包含 ASCII 字母、数字、下划线、连字符和点，最多 64 个字符。");
  }
  return profile;
}

function validateAgentName(value) {
  const agent = value || "hob";
  if (!/^[A-Za-z0-9][A-Za-z0-9-]{0,31}$/.test(agent)) {
    throw new ConfigError("AGENT_NAME 必须是 1-32 位 ASCII 字母、数字或连字符，且首字符为字母或数字。");
  }
  return agent;
}

export function readConfig(env = process.env) {
  const dataRaw = text(env, "HOB_FNOS_DATA");
  if (!dataRaw) throw new ConfigError("缺少插件数据目录（HOB_FNOS_DATA）。请在 Hob 中停用再启用这个插件。");
  const dataRoot = resolve(dataRaw);
  const host = validateHost(text(env, "HOB_FNOS_HOST"));
  const port = validatePort(text(env, "HOB_FNOS_PORT"));
  const scheme = text(env, "HOB_FNOS_SCHEME") || "auto";
  if (!["auto", "http", "https"].includes(scheme)) {
    throw new ConfigError("SCHEME 只能是 auto、http 或 https。");
  }
  return {
    dataRoot,
    host,
    port,
    scheme,
    profile: validateProfile(text(env, "HOB_FNOS_PROFILE")),
    agentName: validateAgentName(text(env, "HOB_FNOS_AGENT_NAME")),
    allowInsecureHttp: parseBoolean(env.HOB_FNOS_ALLOW_INSECURE_HTTP, false, "ALLOW_INSECURE_HTTP"),
    tlsInsecure: parseBoolean(env.HOB_FNOS_TLS_INSECURE, false, "TLS_INSECURE"),
    readOnly: parseBoolean(env.HOB_FNOS_READ_ONLY, true, "READ_ONLY"),
  };
}

export function ensureDataDirs(dataRoot) {
  const dirs = {
    root: dataRoot,
    home: join(dataRoot, "home"),
    config: join(dataRoot, "config"),
    cache: join(dataRoot, "cache"),
    localAppData: join(dataRoot, "localappdata"),
  };
  for (const dir of Object.values(dirs)) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    try {
      chmodSync(dir, 0o700);
    } catch {
      // Windows 上 chmod 基本无效，忽略即可。
    }
  }
  return dirs;
}

const PASSTHROUGH_ENV = [
  "PATH",
  "TMPDIR",
  "TMP",
  "TEMP",
  "LANG",
  "LC_ALL",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "all_proxy",
  "no_proxy",
  "NODE_EXTRA_CA_CERTS",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "NPM_CONFIG_REGISTRY",
  "SystemRoot",
  "windir",
  "ComSpec",
  "PATHEXT",
  "APPDATA",
  "LOCALAPPDATA",
];

export function buildChildEnv(config, env = process.env, platform = process.platform) {
  const dirs = ensureDataDirs(config.dataRoot);
  const childEnv = {};
  for (const key of PASSTHROUGH_ENV) {
    const value = env[key];
    if (typeof value === "string" && value !== "") childEnv[key] = value;
  }
  childEnv.HOME = dirs.home;
  childEnv.XDG_CACHE_HOME = dirs.cache;
  childEnv.FNOS_CLI_CONFIG_DIR = dirs.config;
  childEnv.FNOS_CLI_SESSION_STORAGE = "file";
  childEnv.NO_COLOR = "1";
  if (platform === "win32") {
    childEnv.USERPROFILE = dirs.home;
    childEnv.LOCALAPPDATA = dirs.localAppData;
    childEnv.APPDATA = join(dirs.home, "AppData", "Roaming");
    mkdirSync(childEnv.APPDATA, { recursive: true, mode: 0o700 });
  }
  for (const key of Object.keys(childEnv)) {
    if (/^HOB_/i.test(key)) delete childEnv[key];
  }
  return childEnv;
}

export function connectionArgs(config) {
  const args = ["--profile", config.profile, "--host", config.host];
  if (config.port) args.push("--port", String(config.port));
  args.push("--scheme", config.scheme);
  if (config.allowInsecureHttp) args.push("--allow-insecure-http");
  if (config.tlsInsecure) args.push("--tls-insecure");
  return args;
}

export function buildSpawnSpec(args, config, env = process.env, platform = process.platform) {
  const childEnv = buildChildEnv(config, env, platform);
  const common = { env: childEnv, cwd: config.dataRoot };
  if (platform === "win32") {
    const ps1 = join(PLUGIN_ROOT, "skills", "fnos-cli", "scripts", "fnos-cli.ps1");
    const systemRoot = typeof env.SystemRoot === "string" && env.SystemRoot.trim() ? env.SystemRoot.trim() : "C:\\Windows";
    const bundled = join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    return {
      ...common,
      command: existsSync(bundled) ? bundled : "powershell.exe",
      args: ["-NoLogo", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", ps1, "--bootstrap-cmd", ...args],
      windowsHide: true,
    };
  }
  const launcher = join(PLUGIN_ROOT, "skills", "fnos-cli", "scripts", "fnos-cli");
  return {
    ...common,
    command: "sh",
    args: [launcher, ...args],
    windowsHide: true,
  };
}

const activeChildren = new Set();

export function runCli(commandArgs, config, options = {}) {
  const args = [...connectionArgs(config), ...commandArgs];
  const spec = buildSpawnSpec(args, config, options.env ?? process.env, options.platform ?? process.platform);
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  return new Promise((resolvePromise, rejectPromise) => {
    let child;
    try {
      child = spawn(spec.command, spec.args, {
        env: spec.env,
        cwd: spec.cwd,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch (error) {
      rejectPromise(error);
      return;
    }
    activeChildren.add(child);
    let stdout = "";
    let stderr = "";
    let stdoutTruncated = false;
    let stderrTruncated = false;
    let timedOut = false;
    let settled = false;
    const maxCapture = 2 * 1024 * 1024;
    const append = (current, chunk, setTruncated) => {
      if (current.length >= maxCapture) {
        setTruncated(true);
        return current;
      }
      const next = current + chunk;
      if (next.length > maxCapture) {
        setTruncated(true);
        return next.slice(0, maxCapture);
      }
      return next;
    };
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout = append(stdout, chunk, (value) => { stdoutTruncated = value; });
    });
    child.stderr.on("data", (chunk) => {
      stderr = append(stderr, chunk, (value) => { stderrTruncated = value; });
    });
    const killChild = () => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      child.kill("SIGTERM");
      setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      }, 2000).unref();
    };
    const timer = setTimeout(() => {
      timedOut = true;
      killChild();
    }, timeoutMs);
    timer.unref?.();
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      activeChildren.delete(child);
      resolvePromise(value);
    };
    child.on("error", (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      activeChildren.delete(child);
      rejectPromise(error);
    });
    child.on("close", (code, signal) => {
      finish({
        code: code ?? 1,
        signal: signal ?? null,
        stdout: stdoutTruncated ? `${stdout}\n[stdout truncated]` : stdout,
        stderr: stderrTruncated ? `${stderr}\n[stderr truncated]` : stderr,
        timedOut,
      });
    });
  });
}

export function stopActiveChildren() {
  for (const child of activeChildren) {
    try {
      child.kill("SIGTERM");
    } catch {
      // ignore
    }
  }
}

export function parseJsonOutput(value) {
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  try {
    return JSON.parse(trimmed);
  } catch {
    // Some commands print a trailing JSON line after progress text.
  }
  const lines = trimmed.split(/\r?\n/).filter((line) => line.trim());
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    try {
      return JSON.parse(lines[index]);
    } catch {
      // continue
    }
  }
  return undefined;
}

export function sanitize(value, seen = new WeakSet()) {
  if (typeof value === "string") {
    return value
      .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, "Bearer [redacted]")
      .replace(/([?&](?:access_token|refresh_token|token|code|secret)=)[^&\s]+/gi, "$1[redacted]");
  }
  if (!value || typeof value !== "object") return value;
  if (seen.has(value)) return "[circular]";
  seen.add(value);
  if (Array.isArray(value)) return value.map((item) => sanitize(item, seen));
  const output = {};
  for (const [key, item] of Object.entries(value)) {
    output[key] = SENSITIVE_KEY.test(key) ? "[redacted]" : sanitize(item, seen);
  }
  return output;
}

export function redactSecret(value, secret) {
  if (!secret) return value;
  return value.split(secret).join("[redacted]");
}

export function truncateUtf8(value, maxBytes = MAX_OUTPUT_BYTES) {
  if (Buffer.byteLength(value, "utf8") <= maxBytes) return value;
  const originalBytes = Buffer.byteLength(value, "utf8");
  let low = 0;
  let high = value.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (Buffer.byteLength(value.slice(0, mid), "utf8") <= maxBytes - 256) low = mid;
    else high = mid - 1;
  }
  let end = low;
  if (end > 0) {
    const code = value.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  }
  return `${value.slice(0, end)}\n\n…（输出已截断，原始 ${originalBytes} 字节。请缩小查询范围或分页获取。）`;
}

function explainError(message) {
  const parts = [message.trim()];
  if (/saved proxy session is required|run login first|not logged in|unauthori[sz]ed|login required/i.test(message)) {
    parts.push("请先调用 fnos_login_start 完成授权，再调用 fnos_login_complete 验证连接。");
  }
  if (/connection refused|timed out|timeout|dns error|error sending request|failed to connect|network is unreachable|no route to host|tcp connect error/i.test(message)) {
    parts.push("请确认 NAS 地址、端口和网络可达性。Hob 云服务或沙箱默认不能访问家庭内网地址，需要同局域网自托管、放行 NAS 网段或使用安全隧道。");
  }
  if (/--yes|confirm(?:ation)?|requires? .*yes/i.test(message)) {
    parts.push("非交互写入命令需要传入 --yes；关闭只读模式后可通过 fnos_run 执行，执行前会弹出确认卡片。");
  }
  return parts.join("\n\n");
}

export function formatCliResult(result, options = {}) {
  const secret = options.secret;
  if (result.timedOut) {
    throw new CliError(redactSecret(explainError("fnos-cli 执行超时。"), secret));
  }
  if (result.code !== 0) {
    const detail = [result.stderr, result.stdout].map((item) => item.trim()).filter(Boolean).join("\n");
    const message = detail || `fnos-cli 退出码 ${result.code}`;
    throw new CliError(redactSecret(explainError(message), secret));
  }
  const raw = result.stdout.trim() || result.stderr.trim();
  if (!raw) return "命令执行成功（无输出）。";
  const parsed = parseJsonOutput(raw);
  const rendered = parsed === undefined ? raw : JSON.stringify(sanitize(parsed), null, 2);
  return redactSecret(truncateUtf8(rendered), secret);
}

function assertArgList(args, label = "args") {
  if (!Array.isArray(args) || args.length === 0) throw new Error(`${label} 必须是非空字符串数组。`);
  if (args.length > MAX_ARGS) throw new Error(`${label} 最多 ${MAX_ARGS} 项。`);
  for (const arg of args) {
    if (typeof arg !== "string" || !arg) throw new Error(`${label} 里每一项都必须是非空字符串。`);
    if (arg.length > MAX_ARG_CHARS) throw new Error(`${label} 里有一项超过 ${MAX_ARG_CHARS} 个字符。`);
    if (/[\r\n\x00]/.test(arg)) throw new Error(`${label} 不能包含换行或空字符。`);
  }
  return args;
}

function assertNoGlobalOptions(args) {
  for (const arg of args) {
    if (GLOBAL_OPTIONS.has(arg)) throw new Error(`不要在 args 里传全局连接参数 ${arg}；连接参数由插件设置统一提供。`);
  }
}

function requireValue(value, label) {
  if (typeof value !== "string" || !value.trim()) throw new Error(`缺少 ${label}。`);
  const trimmed = value.trim();
  if (/[\r\n\x00]/.test(trimmed)) throw new Error(`${label} 不能包含换行或空字符。`);
  if (trimmed.startsWith("-")) throw new Error(`${label} 不能以 - 开头。`);
  return trimmed;
}

function optionalValue(value, label) {
  if (value === undefined || value === null || value === "") return undefined;
  return requireValue(value, label);
}

function validateDisk(value) {
  const disk = requireValue(value, "disk");
  if (!/^[A-Za-z0-9_.:-]+$/.test(disk)) throw new Error("disk 只能是设备名，例如 sda 或 nvme0n1。");
  return disk;
}

function validateId(value, label) {
  const id = requireValue(value, label);
  if (id.length > 512) throw new Error(`${label} 太长。`);
  return id;
}

const MONITOR_READ = new Set([
  "cpu",
  "memory",
  "gen",
  "net",
  "disk",
  "gpu",
  "npu",
  "proc-info",
  "proc-list",
  "proc-srv",
  "sys-warn",
  "battery",
  "sys-fan",
  "beep-supported",
  "beep-events",
  "beep-reasons",
]);

const STORAGE_READ = new Set(["overview", "pools", "disks", "free-disks", "removable", "disk-info", "space", "health", "smart"]);
const FILE_READ = new Set([
  "ls",
  "ls-dir",
  "search",
  "search-others",
  "calc",
  "access",
  "prop",
  "size",
  "download-url",
  "recent",
  "trimacl",
  "app-dir-list",
  "sys-part-info",
  "is-mount-point",
  "usage",
]);
const APP_READ = new Set(["list", "status", "base-data", "task-status"]);
const USER_READ = new Set(["list", "frozen-list", "info", "list-ug", "group-list", "group-info", "group-users", "list-login-device"]);

function hasPrefix(args, ...prefix) {
  return prefix.every((part, index) => args[index] === part);
}

export function isAllowedReadCommand(args) {
  if (!Array.isArray(args) || args.length === 0) return false;
  const [first, second, third] = args;
  if (first === "+status") return args.length === 1;
  if (first === "+ls" || first === "+search") return true;
  if (first === "system") return Boolean(second) && second !== "request" && second !== "help" && !second.startsWith("-");
  if (first === "monitor") return MONITOR_READ.has(second);
  if (first === "storage") return STORAGE_READ.has(second);
  if (first === "docker") {
    return (
      hasPrefix(args, "docker", "stats") ||
      hasPrefix(args, "docker", "container", "ls") ||
      hasPrefix(args, "docker", "container", "inspect") ||
      hasPrefix(args, "docker", "container", "top") ||
      hasPrefix(args, "docker", "container", "stats") ||
      hasPrefix(args, "docker", "image", "ls") ||
      hasPrefix(args, "docker", "image", "inspect") ||
      hasPrefix(args, "docker", "compose", "ls")
    );
  }
  if (first === "app") {
    if (APP_READ.has(second)) return true;
    if (second === "store") return ["list", "search", "detail", "latest-release"].includes(third);
    if (second === "guide") return third === "check-installed";
    if (second === "common") return third === "volume";
    if (second === "config") return ["sys", "list", "detail", "auth-paths", "wizard", "user-auth-paths"].includes(third);
    if (second === "service" || second === "entry" || second === "desktop") return third === "list";
    if (second === "sac") return third === "app-store-list";
    if (second === "openapi") return third === "app-detail" || third === "allow-user-auth-paths";
    return false;
  }
  if (first === "download") return ["ls", "info", "files", "stat"].includes(second);
  if (first === "file") {
    if (FILE_READ.has(second)) return true;
    if (second === "acl") return third === "get";
    if (second === "share") return ["info", "list", "list-others", "admin-list", "admin-list-others"].includes(third);
    if (second === "fav") return third === "list";
    if (second === "team") return ["list", "trash-list-trashbin", "trash-list"].includes(third);
    return false;
  }
  if (first === "photos") return ["folders", "search", "magic-search", "info", "preview"].includes(second);
  if (first === "logger") {
    return second === "list" || second === "modules" || (second === "archive" && third === "query");
  }
  if (first === "user") return USER_READ.has(second);
  if (first === "baidu-netdisk") {
    return (
      ["status", "quota", "ls", "search", "info"].includes(second) ||
      (second === "task" && (third === "list" || third === "info")) ||
      (second === "sync" && third === "list")
    );
  }
  return false;
}

export function validateReadArgs(args) {
  assertArgList(args);
  assertNoGlobalOptions(args);
  if (args.includes("--yes")) throw new Error("只读工具不接受 --yes；需要写入时请关闭只读模式并使用 fnos_run。");
  if (args.includes("--open")) throw new Error("只读工具不接受 --open，避免在运行 Hob 的机器上打开浏览器；请直接读取返回的预览地址。");
  if (!isAllowedReadCommand(args)) {
    throw new Error("这条命令不在只读白名单里。只读工具只允许查询类命令；写入或未知命令请关闭只读模式后用 fnos_run。");
  }
  return args;
}

export function validateWriteArgs(args) {
  assertArgList(args);
  assertNoGlobalOptions(args);
  const first = args[0];
  if (["login", "logout", "raw", "media", "help"].includes(first)) {
    throw new Error(`fnos_run 不允许执行 ${first}；登录请用 fnos_login_start / fnos_login_complete，原始 API 不开放。`);
  }
  if (args.includes("--help") || args.includes("-h")) throw new Error("fnos_run 不执行帮助命令；请直接调用工具或查看插件技能文档。");
  return args;
}

function isHighRiskCommand(args) {
  const line = args.join(" ").toLowerCase();
  return (
    /\b(?:system|monitor|storage|docker|download|photos|app|user)\s+request\b/.test(line) ||
    /\bpower\s+(reboot|poweroff)\b/.test(line) ||
    /\bstorage\s+(format|create|stop|add-disk|remove-disk|replace-disk|extend|resize|eject)\b/.test(line) ||
    /\bapp\s+(uninstall|install|install-fpk|update|start|stop|restart|openapi\s+add|config\s+set)\b/.test(line) ||
    /\bfile\s+(mkdir|rm|trash|chown|compress|extract|cp|mv|upload|check-upload|fav\s+(add|del)|acl\s+set|share\s+(add|del))\b/.test(line) ||
    /\bdownload\s+(add-uri|add-path|pause|resume|retry|rm)\b/.test(line) ||
    /\bdocker\s+(container\s+(rm|kill|stop|restart|start|create|update)|image\s+(rm|pull))\b/.test(line) ||
    /\bnetwork\s+ssh\s+switch\b/.test(line) ||
    /\blogger\s+(clear|export|archive\s+set)\b/.test(line) ||
    /\bdiagnostic-log\s+(export|stop)\b/.test(line) ||
    /\buser\s+(del|set-admin|unfreeze|change-password|frozen)\b/.test(line) ||
    /\bbaidu-netdisk\s+(rm|move|copy|upload|download|share-save)\b/.test(line) ||
    /\bbaidu-netdisk\s+(sync\s+(delete|pause|start|update|create)|task\s+(cancel|clear|pause|resume))\b/.test(line)
  );
}

function quoteForDisplay(arg) {
  if (/^[A-Za-z0-9_./:@%+=,-]+$/.test(arg)) return arg;
  return JSON.stringify(arg);
}

function displayCommand(args, config) {
  return ["fnos-cli", ...connectionArgs(config), ...args].map(quoteForDisplay).join(" ");
}

function formatLoginUrl(data) {
  const url = typeof data?.authorization_url === "string" ? data.authorization_url : "";
  if (!url) throw new Error("fnos-cli 没有返回 authorization_url；请检查 NAS 地址和 fnos-cli 版本。");
  return url;
}

function readGuide(file) {
  const requested = file === undefined || file === null || file === "" ? "SKILL.md" : String(file).trim();
  if (!requested || requested.includes("\0") || requested.includes("\\") || requested.startsWith("/")) {
    throw new Error("file 必须是技能目录里的相对路径，例如 SKILL.md 或 reference/stor.md。");
  }
  const root = realpathSync(SKILL_ROOT);
  const target = resolve(root, requested);
  const actual = realpathSync(target);
  const rel = relative(root, actual);
  if (!rel || rel === ".." || rel.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`)) {
    throw new Error("file 不能指向技能目录之外。");
  }
  if (!statSync(actual).isFile() || !actual.toLowerCase().endsWith(".md")) {
    throw new Error("只能读取技能目录里的 Markdown 文档。");
  }
  return readFileSync(actual, "utf8");
}

export function buildTools(config) {
  const tools = {
    status: {
      description: "查看 fnOS 连接状态和系统概况。未登录时先调用 login_start。",
      inputSchema: { type: "object", properties: {} },
      async run() {
        return formatCliResult(await runCli(["+status"], config));
      },
    },
    login_start: {
      description: "开始 fnOS OAuth 设备授权，返回浏览器授权链接。用户打开链接并授权后，再调用 login_complete；不要把一次性 code 直接发在聊天里。",
      inputSchema: { type: "object", properties: {} },
      async run() {
        const existing = await runCli(["system", "info"], config, { timeoutMs: 30_000 });
        if (existing.code === 0) {
          return `fnOS 已连接，无需重新授权。\n\n${formatCliResult(existing)}`;
        }
        const result = await runCli(["login", "--authorize-only", "--agent-name", config.agentName], config, { timeoutMs: 90_000 });
        if (result.code !== 0) formatCliResult(result);
        const data = parseJsonOutput(result.stdout);
        const url = formatLoginUrl(data);
        return [
          "已生成 fnOS 授权链接。请在浏览器中打开并完成登录/授权：",
          "",
          url,
          "",
          "授权完成后页面会显示一次性 code。请调用 fnos_login_complete；它会弹出安全输入卡片，把 code 粘贴到卡片里，不要直接发在聊天中。",
          "链接和 code 约 5 分钟内有效。若链接打不开，请检查 NAS 地址、端口和网络可达性。",
        ].join("\n");
      },
    },
    login_complete: {
      description: "弹出安全输入卡片，让用户粘贴浏览器显示的一次性授权 code，并用它完成 fnOS 登录。需先调用 login_start。code 不会进入模型上下文。",
      inputSchema: { type: "object", properties: {} },
      async run() {
        const content = await elicitForm(
          "请先在浏览器打开之前生成的 fnOS 授权链接并完成授权，然后把页面显示的一次性 code 粘贴到下面。code 只交给本机 fnos-cli，不会进入对话。",
          {
            type: "object",
            properties: {
              code: {
                type: "string",
                title: "一次性授权 code",
                description: "浏览器授权完成后页面显示的 code，约 5 分钟内有效。",
                minLength: 1,
                maxLength: 4096,
                format: "password",
                writeOnly: true,
              },
            },
            required: ["code"],
          },
        );
        if (!content) return "已取消登录，没有交换 code。";
        const code = String(content.code ?? "").trim();
        if (!code) throw new Error("没有收到授权 code。");
        if (/[\s\r\n\x00]/.test(code) || code.startsWith("-")) throw new Error("授权 code 格式无效，请重新复制粘贴。");
        const result = await runCli(["login", "--code", code], config, { timeoutMs: LOGIN_TIMEOUT_MS });
        if (result.code !== 0) formatCliResult(result, { secret: code });
        const data = parseJsonOutput(result.stdout);
        if (data && (data.token_persisted === false || data.refresh_token_persisted === false)) {
          throw new Error("fnOS 授权已返回，但 CLI 未能持久化登录状态；请检查插件数据目录权限后重试。");
        }
        const verify = await runCli(["system", "info"], config, { timeoutMs: 30_000 });
        if (verify.code !== 0) {
          try {
            formatCliResult(verify, { secret: code });
          } catch (error) {
            throw new Error(redactSecret(`授权已提交，但只读验证失败：${error.message}`, code));
          }
        }
        return `fnOS 授权成功并已验证连接。\n\n${formatCliResult(verify, { secret: code })}`;
      },
    },
    logout: {
      description: "清除当前 profile 保存的 fnOS 登录状态（不会远端撤销令牌）。",
      inputSchema: { type: "object", properties: {} },
      async run() {
        return formatCliResult(await runCli(["logout"], config));
      },
    },
    system: {
      description: "查看 fnOS 静态系统信息：info、hardware、volumes、uptime 或 power_plan。",
      inputSchema: {
        type: "object",
        properties: {
          section: {
            type: "string",
            enum: ["info", "hardware", "volumes", "uptime", "power_plan"],
            default: "info",
            description: "要查看的系统信息类别。",
          },
        },
      },
      async run(args) {
        const map = {
          info: ["system", "info"],
          hardware: ["system", "hardware"],
          volumes: ["system", "vols"],
          uptime: ["system", "uptime"],
          power_plan: ["system", "power-plan"],
        };
        const section = args.section || "info";
        const command = map[section];
        if (!command) throw new Error("section 只能是 info、hardware、volumes、uptime 或 power_plan。");
        return formatCliResult(await runCli(command, config));
      },
    },
    monitor: {
      description: "查看 fnOS 运行时指标：CPU、内存、磁盘、网络、进程、服务、告警、风扇或电池。",
      inputSchema: {
        type: "object",
        properties: {
          metric: {
            type: "string",
            enum: ["cpu", "memory", "disk", "net", "processes", "services", "warnings", "fans", "battery"],
            default: "cpu",
            description: "要查看的运行时指标。",
          },
        },
      },
      async run(args) {
        const map = {
          cpu: ["monitor", "cpu"],
          memory: ["monitor", "memory"],
          disk: ["monitor", "disk"],
          net: ["monitor", "net"],
          processes: ["monitor", "proc-list"],
          services: ["monitor", "proc-srv"],
          warnings: ["monitor", "sys-warn"],
          fans: ["monitor", "sys-fan"],
          battery: ["monitor", "battery"],
        };
        const metric = args.metric || "cpu";
        const command = map[metric];
        if (!command) throw new Error("metric 不支持。");
        return formatCliResult(await runCli(command, config));
      },
    },
    storage: {
      description: "查看 fnOS 存储池、磁盘、空间、SMART 或健康状态。",
      inputSchema: {
        type: "object",
        properties: {
          view: {
            type: "string",
            enum: ["overview", "pools", "disks", "free_disks", "disk_info", "smart", "health"],
            default: "overview",
            description: "要查看的存储视图。",
          },
          disk: {
            type: "string",
            description: "设备名，例如 sda 或 nvme0n1；disk_info、smart、health 需要。",
          },
        },
      },
      async run(args) {
        const view = args.view || "overview";
        const needsDisk = ["disk_info", "smart", "health"].includes(view);
        const disk = needsDisk ? validateDisk(args.disk) : undefined;
        const map = {
          overview: ["storage", "overview"],
          pools: ["storage", "pools"],
          disks: ["storage", "disks"],
          free_disks: ["storage", "free-disks"],
          disk_info: ["storage", "disk-info", disk],
          smart: ["storage", "smart", disk],
          health: ["storage", "health", disk],
        };
        const command = map[view];
        if (!command) throw new Error("view 不支持。");
        return formatCliResult(await runCli(command, config));
      },
    },
    docker: {
      description: "查看 fnOS Docker 状态、容器、镜像或 Compose 项目。",
      inputSchema: {
        type: "object",
        properties: {
          view: {
            type: "string",
            enum: ["stats", "containers", "images", "compose"],
            default: "stats",
            description: "要查看的 Docker 视图。",
          },
          all: {
            type: "boolean",
            default: false,
            description: "containers 视图是否包含已停止和已创建的容器。",
          },
        },
      },
      async run(args) {
        const view = args.view || "stats";
        let command;
        if (view === "stats") command = ["docker", "stats"];
        else if (view === "containers") command = ["docker", "container", "ls", ...(args.all === true ? ["--all"] : [])];
        else if (view === "images") command = ["docker", "image", "ls"];
        else if (view === "compose") command = ["docker", "compose", "ls"];
        else throw new Error("view 不支持。");
        return formatCliResult(await runCli(command, config));
      },
    },
    apps: {
      description: "列出 fnOS 已安装应用，或查看某个应用的状态。",
      inputSchema: {
        type: "object",
        properties: {
          action: {
            type: "string",
            enum: ["list", "status"],
            default: "list",
            description: "list 列出应用；status 查看指定应用状态。",
          },
          app_name: {
            type: "string",
            description: "应用名；action=status 时必填。",
          },
        },
      },
      async run(args) {
        const action = args.action || "list";
        if (action === "list") return formatCliResult(await runCli(["app", "list"], config));
        if (action === "status") return formatCliResult(await runCli(["app", "status", requireValue(args.app_name, "app_name")], config));
        throw new Error("action 只能是 list 或 status。");
      },
    },
    downloads: {
      description: "查看 fnOS 下载任务列表或汇总统计。",
      inputSchema: {
        type: "object",
        properties: {
          view: {
            type: "string",
            enum: ["list", "stat"],
            default: "list",
            description: "list 查看任务；stat 查看汇总统计。",
          },
          keyword: {
            type: "string",
            description: "list 视图可选的搜索关键词。",
          },
        },
      },
      async run(args) {
        const view = args.view || "list";
        if (view === "stat") return formatCliResult(await runCli(["download", "stat"], config));
        if (view === "list") {
          const keyword = optionalValue(args.keyword, "keyword");
          return formatCliResult(await runCli(["download", "ls", ...(keyword ? [keyword] : [])], config));
        }
        throw new Error("view 只能是 list 或 stat。");
      },
    },
    files: {
      description: "查看 fnOS 文件：列目录、搜索、属性或大小。",
      inputSchema: {
        type: "object",
        properties: {
          action: {
            type: "string",
            enum: ["list", "search", "prop", "size"],
            default: "list",
            description: "list 列目录；search 搜索；prop 查看属性；size 查看大小。",
          },
          path: {
            type: "string",
            description: "NAS 路径，例如 /vol1/downloads；list、prop、size 使用。",
          },
          keyword: {
            type: "string",
            description: "搜索关键词；action=search 时必填。",
          },
          paths: {
            type: "array",
            items: { type: "string" },
            description: "可选搜索范围路径列表。",
          },
        },
      },
      async run(args) {
        const action = args.action || "list";
        if (action === "list") {
          const path = optionalValue(args.path, "path");
          return formatCliResult(await runCli(["file", "ls", ...(path ? [path] : [])], config));
        }
        if (action === "search") {
          const keyword = requireValue(args.keyword, "keyword");
          const paths = Array.isArray(args.paths) ? args.paths.map((item, index) => requireValue(item, `paths[${index}]`)) : [];
          return formatCliResult(await runCli(["file", "search", keyword, ...paths], config));
        }
        if (action === "prop") return formatCliResult(await runCli(["file", "prop", requireValue(args.path, "path")], config));
        if (action === "size") return formatCliResult(await runCli(["file", "size", requireValue(args.path, "path")], config));
        throw new Error("action 只能是 list、search、prop 或 size。");
      },
    },
    photos: {
      description: "查看 fnOS 照片：相册目录、关键词/AI 搜索、详情或预览地址。",
      inputSchema: {
        type: "object",
        properties: {
          action: {
            type: "string",
            enum: ["folders", "search", "info", "preview"],
            default: "search",
            description: "folders 列出目录；search 搜索；info 查看详情；preview 获取预览地址。",
          },
          keyword: {
            type: "string",
            description: "搜索关键词；action=search 时必填。",
          },
          id: {
            type: "string",
            description: "照片 ID；action=info 或 preview 时必填。",
          },
          ai: {
            type: "boolean",
            default: false,
            description: "search 时使用 AI 语义搜索。",
          },
          limit: {
            type: "integer",
            minimum: 1,
            maximum: 100,
            default: 20,
            description: "search 返回条数，1-100。",
          },
          size: {
            type: "string",
            enum: ["xxs", "xs", "s", "m", "o"],
            default: "m",
            description: "preview 尺寸；o 是原图。",
          },
        },
      },
      async run(args) {
        const action = args.action || "search";
        if (action === "folders") return formatCliResult(await runCli(["photos", "folders"], config));
        if (action === "search") {
          const keyword = requireValue(args.keyword, "keyword");
          const limit = Number.isInteger(args.limit) ? Math.min(100, Math.max(1, args.limit)) : 20;
          const command = ["photos", "search", keyword, "--limit", String(limit)];
          if (args.ai === true) command.push("--ai");
          return formatCliResult(await runCli(command, config));
        }
        if (action === "info") return formatCliResult(await runCli(["photos", "info", validateId(args.id, "id")], config));
        if (action === "preview") {
          const size = ["xxs", "xs", "s", "m", "o"].includes(args.size) ? args.size : "m";
          return formatCliResult(await runCli(["photos", "preview", validateId(args.id, "id"), "--size", size], config));
        }
        throw new Error("action 只能是 folders、search、info 或 preview。");
      },
    },
    logs: {
      description: "查看 fnOS 日志列表或日志模块。",
      inputSchema: {
        type: "object",
        properties: {
          action: {
            type: "string",
            enum: ["list", "modules"],
            default: "list",
            description: "list 分页查看日志；modules 列出日志模块。",
          },
          page: { type: "integer", minimum: 1, description: "list 页码。" },
          page_size: { type: "integer", minimum: 1, maximum: 500, description: "list 每页条数。" },
          level: { type: "integer", minimum: 0, description: "list 日志级别。" },
          module: { type: "integer", minimum: 0, description: "list 日志模块编号。" },
          locale: { type: "string", description: "语言区域，例如 zh-CN。" },
        },
      },
      async run(args) {
        const action = args.action || "list";
        const command = ["logger", action === "modules" ? "modules" : "list"];
        if (action === "modules") {
          const locale = optionalValue(args.locale, "locale");
          if (locale) command.push("--locale", locale);
          return formatCliResult(await runCli(command, config));
        }
        if (action !== "list") throw new Error("action 只能是 list 或 modules。");
        if (Number.isInteger(args.page) && args.page >= 1) command.push("--page", String(args.page));
        if (Number.isInteger(args.page_size) && args.page_size >= 1) command.push("--page-size", String(Math.min(500, args.page_size)));
        if (Number.isInteger(args.level) && args.level >= 0) command.push("--level", String(args.level));
        if (Number.isInteger(args.module) && args.module >= 0) command.push("--module", String(args.module));
        const locale = optionalValue(args.locale, "locale");
        if (locale) command.push("--locale", locale);
        return formatCliResult(await runCli(command, config));
      },
    },
    users: {
      description: "查看 fnOS 用户列表或指定用户信息。",
      inputSchema: {
        type: "object",
        properties: {
          action: {
            type: "string",
            enum: ["list", "info"],
            default: "list",
            description: "list 列出用户；info 查看当前或指定用户。",
          },
          user: {
            type: "string",
            description: "用户名；action=info 时可选。",
          },
        },
      },
      async run(args) {
        const action = args.action || "list";
        if (action === "list") return formatCliResult(await runCli(["user", "list"], config));
        if (action === "info") {
          const user = optionalValue(args.user, "user");
          return formatCliResult(await runCli(["user", "info", ...(user ? [user] : [])], config));
        }
        throw new Error("action 只能是 list 或 info。");
      },
    },
    baidu: {
      description: "查看 fnOS 百度网盘授权、容量、文件列表或搜索。",
      inputSchema: {
        type: "object",
        properties: {
          action: {
            type: "string",
            enum: ["status", "quota", "list", "search"],
            default: "status",
            description: "status 授权状态；quota 容量；list 列目录；search 搜索。",
          },
          dir: {
            type: "string",
            description: "百度网盘目录，以 / 开头，默认 /。",
          },
          keyword: {
            type: "string",
            description: "搜索关键词；action=search 时必填。",
          },
          limit: {
            type: "integer",
            minimum: 1,
            maximum: 500,
            default: 80,
            description: "返回条数，1-500。",
          },
          recursive: {
            type: "boolean",
            default: false,
            description: "search 时递归搜索。",
          },
        },
      },
      async run(args) {
        const action = args.action || "status";
        if (action === "status") return formatCliResult(await runCli(["baidu-netdisk", "status"], config));
        if (action === "quota") return formatCliResult(await runCli(["baidu-netdisk", "quota"], config));
        const dir = args.dir === undefined || args.dir === "" ? "/" : requireValue(args.dir, "dir");
        if (!dir.startsWith("/")) throw new Error("dir 必须以 / 开头。");
        const limit = Number.isInteger(args.limit) ? Math.min(500, Math.max(1, args.limit)) : 80;
        if (action === "list") {
          return formatCliResult(await runCli(["baidu-netdisk", "ls", dir, "--limit", String(limit)], config));
        }
        if (action === "search") {
          const keyword = requireValue(args.keyword, "keyword");
          const command = ["baidu-netdisk", "search", keyword, "--dir", dir, "--limit", String(limit)];
          if (args.recursive === true) command.push("--recursive");
          return formatCliResult(await runCli(command, config));
        }
        throw new Error("action 只能是 status、quota、list 或 search。");
      },
    },
    read: {
      description: "运行 fnos-cli 的只读高级命令。args 是子命令参数数组，例如 [\"storage\",\"smart\",\"sda\"] 或 [\"file\",\"ls\",\"/vol1/downloads\"]。只允许查询类命令，拒绝 --yes、raw、login、logout 和全局连接参数。",
      inputSchema: {
        type: "object",
        properties: {
          args: {
            type: "array",
            items: { type: "string" },
            description: "fnos-cli 子命令参数，不含 --host/--port/--profile 等全局参数。",
          },
        },
        required: ["args"],
      },
      async run(args) {
        const command = validateReadArgs(args.args);
        return formatCliResult(await runCli(command, config));
      },
    },
    guide: {
      description: "读取内置 fnos-cli 技能文档。写高级 fnos_read / fnos_run 命令前可先查对应模块文档，例如 reference/stor.md、reference/file.md、reference/dockermgr.md、entries/trim-docker.md。",
      inputSchema: {
        type: "object",
        properties: {
          file: {
            type: "string",
            description: "技能目录里的 Markdown 相对路径，默认 SKILL.md。",
          },
        },
      },
      async run(args) {
        return truncateUtf8(readGuide(args.file));
      },
    },
  };

  if (!config.readOnly) {
    tools.run = {
      description: "运行 fnos-cli 的写入/管理命令。每次执行前会弹出确认卡片，用户批准后才执行。args 是子命令参数数组，例如 [\"docker\",\"container\",\"restart\",\"容器ID\",\"--yes\"]。不能传全局连接参数，也不能执行 login、logout、raw。",
      inputSchema: {
        type: "object",
        properties: {
          args: {
            type: "array",
            items: { type: "string" },
            description: "fnos-cli 子命令参数，不含全局连接参数。",
          },
          reason: {
            type: "string",
            description: "向用户说明这次操作为什么需要执行。",
          },
        },
        required: ["args", "reason"],
      },
      async run(args) {
        const command = validateWriteArgs(args.args);
        const reason = requireValue(args.reason, "reason");
        const highRisk = isHighRiskCommand(command);
        const message = [
          `即将对飞牛 NAS 执行${highRisk ? "高风险" : "写入"}操作。`,
          `目标：${config.host}${config.port ? `:${config.port}` : ""}（profile：${config.profile}）`,
          `原因：${reason}`,
          "",
          `命令：${displayCommand(command, config)}`,
          "",
          highRisk
            ? "⚠️ 这可能修改或删除数据、中断服务，甚至重启/关闭 NAS，部分操作不可恢复。请确认目标和备份后再批准。"
            : "这会修改 NAS 状态。请确认目标后再批准。",
        ].join("\n");
        const approved = await elicitForm(message, { type: "object", properties: {} });
        if (!approved) return "用户取消了这个操作，没有执行。";
        return formatCliResult(await runCli(command, config, { timeoutMs: WRITE_TIMEOUT_MS }));
      },
    };
  }
  return tools;
}

let clientCapabilities = {};
let nextServerRequestId = 1;
const pendingClientRequests = new Map();

function clientSupportsFormElicitation() {
  return Boolean(clientCapabilities?.elicitation?.form);
}

function sendClientRequest(method, params) {
  const id = `srv-${nextServerRequestId++}`;
  return new Promise((resolvePromise, rejectPromise) => {
    pendingClientRequests.set(id, { resolve: resolvePromise, reject: rejectPromise });
    process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
  });
}

async function elicitForm(message, requestedSchema) {
  if (!clientSupportsFormElicitation()) {
    throw new Error("当前 MCP 客户端不支持安全输入卡片（elicitation），无法收集授权 code 或确认写入操作。请在 Hob 中使用这个插件。");
  }
  const result = await sendClientRequest("elicitation/create", {
    mode: "form",
    message,
    requestedSchema,
  });
  if (!result || result.action !== "accept") return null;
  return result.content ?? {};
}

function resolveClientResponse(message) {
  const pending = pendingClientRequests.get(message.id);
  if (!pending) return;
  pendingClientRequests.delete(message.id);
  if (message.error) pending.reject(new Error(message.error.message || "客户端请求失败"));
  else pending.resolve(message.result);
}

export function makeAnswerer(config, tools) {
  return async function answer(method, params = {}) {
    if (method === "initialize") {
      clientCapabilities = params.capabilities ?? {};
      return {
        protocolVersion: params.protocolVersion ?? "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "hob-fnos", version: PLUGIN_VERSION },
      };
    }
    if (method === "ping") return {};
    if (method === "tools/list") {
      return {
        tools: Object.entries(tools).map(([name, definition]) => ({
          name,
          description: definition.description,
          inputSchema: definition.inputSchema,
        })),
      };
    }
    if (method === "tools/call") {
      const name = params.name;
      const definition = tools[name];
      if (!definition) {
        return {
          content: [{ type: "text", text: `未知工具：${name}` }],
          isError: true,
        };
      }
      try {
        const output = await definition.run(params.arguments ?? {});
        return { content: [{ type: "text", text: output }] };
      } catch (error) {
        return {
          content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }],
          isError: true,
        };
      }
    }
    throw Object.assign(new Error(`没有这个方法：${method}`), { code: -32601 });
  };
}

export function startServer(env = process.env) {
  let config;
  try {
    config = readConfig(env);
  } catch (error) {
    process.stderr.write(`[fnos] ${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  }
  const tools = buildTools(config);
  const answer = makeAnswerer(config, tools);
  const lines = createInterface({ input: process.stdin });
  lines.on("line", (line) => {
    if (!line.trim()) return;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } })}\n`);
      return;
    }
    if (message.id !== undefined && !message.method) {
      resolveClientResponse(message);
      return;
    }
    if (message.id === undefined) return;
    answer(message.method, message.params ?? {}).then(
      (result) => ({ result }),
      (error) => ({ error: { code: error.code ?? -32603, message: error.message } }),
    ).then((reply) => {
      process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: message.id, ...reply })}\n`);
    });
  });
  const shutdown = () => {
    stopActiveChildren();
    for (const pending of pendingClientRequests.values()) {
      pending.reject(new Error("连接已关闭"));
    }
    pendingClientRequests.clear();
  };
  lines.on("close", () => {
    shutdown();
    process.exit(0);
  });
  process.on("SIGINT", () => {
    shutdown();
    process.exit(0);
  });
  process.on("SIGTERM", () => {
    shutdown();
    process.exit(0);
  });
}

const isMain = process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;
if (isMain) startServer();
