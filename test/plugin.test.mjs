import test, { after } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import {
  ConfigError,
  buildChildEnv,
  isAllowedReadCommand,
  parseBoolean,
  readConfig,
  sanitize,
  truncateUtf8,
  validateReadArgs,
  validateWriteArgs,
} from "../server.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const tempRoot = mkdtempSync(join(realpathSync(tmpdir()), "fnos-hob-test-"));

after(() => {
  rmSync(tempRoot, { recursive: true, force: true });
});

function walk(dir) {
  const files = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    const stat = lstatSync(full);
    if (stat.isSymbolicLink()) {
      files.push({ path: full, symlink: true, size: 0 });
    } else if (stat.isDirectory()) {
      files.push(...walk(full));
    } else {
      files.push({ path: full, symlink: false, size: stat.size });
    }
  }
  return files;
}

class McpTestClient {
  constructor(env) {
    this.nextId = 1;
    this.pending = new Map();
    this.elicitationRequests = [];
    this.onElicitation = async () => ({ action: "decline" });
    this.stderr = "";
    this.child = spawn(process.execPath, [join(ROOT, "server.mjs")], {
      cwd: ROOT,
      env: { ...process.env, ...env },
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child.stderr.setEncoding("utf8");
    this.child.stderr.on("data", (chunk) => {
      this.stderr += chunk;
    });
    const lines = createInterface({ input: this.child.stdout });
    lines.on("line", (line) => {
      if (!line.trim()) return;
      const message = JSON.parse(line);
      if (message.id !== undefined && !message.method) {
        const pending = this.pending.get(message.id);
        if (!pending) return;
        this.pending.delete(message.id);
        if (message.error) pending.reject(new Error(message.error.message || "MCP error"));
        else pending.resolve(message.result);
        return;
      }
      if (message.method === "elicitation/create") {
        this.elicitationRequests.push(message.params);
        Promise.resolve(this.onElicitation(message.params)).then((result) => {
          this.write({ jsonrpc: "2.0", id: message.id, result });
        });
      }
    });
  }

  write(message) {
    this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  request(method, params = {}, timeoutMs = 120_000) {
    const id = this.nextId++;
    return new Promise((resolvePromise, rejectPromise) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        rejectPromise(new Error(`MCP request timed out: ${method}\n${this.stderr}`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolvePromise(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          rejectPromise(error);
        },
      });
      this.write({ jsonrpc: "2.0", id, method, params });
    });
  }

  async initialize() {
    const result = await this.request("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: { elicitation: { form: {}, url: {} } },
      clientInfo: { name: "fnos-hob-test", version: "1.0.0" },
    });
    this.write({ jsonrpc: "2.0", method: "notifications/initialized", params: {} });
    return result;
  }

  async listTools() {
    const result = await this.request("tools/list", {});
    return result.tools;
  }

  async callTool(name, args = {}, timeoutMs = 120_000) {
    return this.request("tools/call", { name, arguments: args }, timeoutMs);
  }

  close() {
    this.child.kill("SIGTERM");
  }
}

function textOf(result) {
  return (result?.content ?? []).map((item) => item.text ?? "").join("\n");
}

test("manifest, mcp config, icon and vendored skill are complete", () => {
  const manifest = JSON.parse(readFileSync(join(ROOT, "plugin.json"), "utf8"));
  const mcp = JSON.parse(readFileSync(join(ROOT, "mcp.json"), "utf8"));
  assert.equal(manifest.name, "fnos");
  assert.match(manifest.version, /^\d+\.\d+\.\d+$/);
  assert.ok(manifest.displayName);
  assert.ok(manifest.userConfig.HOST.required);
  assert.equal(manifest.userConfig.READ_ONLY.default, true);
  const hob = manifest.extensions["com.hob.plugins"];
  assert.deepEqual(hob.permissions.sort(), ["network", "subprocess"]);
  assert.equal(hob.unofficial, true);
  assert.equal(hob.icon, "icon.png");
  assert.ok(existsSync(join(ROOT, hob.icon)));
  assert.deepEqual(readFileSync(join(ROOT, hob.icon)).subarray(0, 8), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));

  const server = mcp.mcpServers.fnos;
  assert.equal(server.command, "node");
  assert.deepEqual(server.args, ["${hob.plugin_root}/server.mjs"]);
  for (const value of Object.values(server.env)) {
    const match = /^\$\{user_config\.([A-Za-z_][A-Za-z0-9_]*)\}$/.exec(value);
    if (match) assert.ok(Object.hasOwn(manifest.userConfig, match[1]), `undeclared config ${match[1]}`);
  }
  const skill = readFileSync(join(ROOT, "skills", "fnos-cli", "SKILL.md"), "utf8");
  assert.match(skill, /在 Hob 中使用/);
  assert.match(skill, /fnos_login_start/);
  assert.match(skill, /fnos_run/);

  const files = walk(ROOT).filter((file) => !relative(ROOT, file.path).startsWith("test"));
  assert.equal(files.filter((file) => file.symlink).length, 0, "plugin must not contain symlinks");
  for (const file of files) assert.ok(file.size <= 1024 * 1024, `${file.path} exceeds 1 MB`);
  const total = files.reduce((sum, file) => sum + file.size, 0);
  assert.ok(total <= 20 * 1024 * 1024, "plugin package exceeds 20 MB");
});

test("config validation and helper guards", () => {
  const dataRoot = join(tempRoot, "config-unit");
  const base = {
    HOB_FNOS_DATA: dataRoot,
    HOB_FNOS_HOST: "192.168.1.10",
    HOB_FNOS_PORT: "5667",
    HOB_FNOS_SCHEME: "https",
    HOB_FNOS_PROFILE: "home",
    HOB_FNOS_AGENT_NAME: "hob-test",
    HOB_FNOS_ALLOW_INSECURE_HTTP: "false",
    HOB_FNOS_TLS_INSECURE: "true",
    HOB_FNOS_READ_ONLY: "true",
  };
  const config = readConfig(base);
  assert.equal(config.host, "192.168.1.10");
  assert.equal(config.port, 5667);
  assert.equal(config.profile, "home");
  assert.equal(config.agentName, "hob-test");
  assert.equal(config.tlsInsecure, true);
  assert.equal(config.readOnly, true);

  assert.throws(() => readConfig({ ...base, HOB_FNOS_HOST: "http://192.168.1.10" }), ConfigError);
  assert.throws(() => readConfig({ ...base, HOB_FNOS_HOST: "nas:5666" }), ConfigError);
  assert.throws(() => readConfig({ ...base, HOB_FNOS_PORT: "70000" }), ConfigError);
  assert.throws(() => readConfig({ ...base, HOB_FNOS_PROFILE: "bad profile" }), ConfigError);
  assert.throws(() => readConfig({ ...base, HOB_FNOS_AGENT_NAME: "-hob" }), ConfigError);
  assert.throws(() => parseBoolean("maybe", true, "READ_ONLY"), ConfigError);

  const childEnv = buildChildEnv(config);
  assert.equal(childEnv.FNOS_CLI_CONFIG_DIR, join(dataRoot, "config"));
  assert.equal(childEnv.FNOS_CLI_SESSION_STORAGE, "file");
  assert.equal(childEnv.HOME, join(dataRoot, "home"));
  assert.equal(childEnv.HOB_FNOS_HOST, undefined);

  assert.equal(isAllowedReadCommand(["system", "info"]), true);
  assert.equal(isAllowedReadCommand(["storage", "smart", "sda"]), true);
  assert.equal(isAllowedReadCommand(["docker", "container", "ls", "--all"]), true);
  assert.equal(isAllowedReadCommand(["app", "store", "list"]), true);
  assert.equal(isAllowedReadCommand(["baidu-netdisk", "task", "list"]), true);
  assert.equal(isAllowedReadCommand(["power", "reboot"]), false);
  assert.equal(isAllowedReadCommand(["system", "request", "appcgi.sysinfo.getTrimVersion"]), false);
  assert.equal(isAllowedReadCommand(["file", "rm", "/vol1/a"]), false);
  assert.equal(isAllowedReadCommand(["docker", "container", "stop", "abc"]), false);
  assert.equal(isAllowedReadCommand(["app", "download", "cancel"]), false);
  assert.equal(isAllowedReadCommand(["app", "check-update", "--post"]), false);
  assert.equal(isAllowedReadCommand(["file", "share", "add", "/vol1/a"]), false);

  assert.deepEqual(validateReadArgs(["system", "info"]), ["system", "info"]);
  assert.throws(() => validateReadArgs(["system", "info", "--yes"]));
  assert.throws(() => validateReadArgs(["photos", "preview", "id", "--open"]));
  assert.throws(() => validateReadArgs(["file", "ls", "--profile", "x"]));
  assert.throws(() => validateReadArgs(["power", "reboot", "--yes"]));
  assert.deepEqual(validateWriteArgs(["power", "reboot", "--yes"]), ["power", "reboot", "--yes"]);
  assert.throws(() => validateWriteArgs(["raw", "appcgi.system.getInfo"]));
  assert.throws(() => validateWriteArgs(["login", "--authorize-only"]));
  assert.throws(() => validateWriteArgs(["power", "reboot", "--host", "other"]));

  const cleaned = sanitize({
    access_token: "secret-token",
    token_persisted: true,
    nested: { password: "pw", note: "Bearer abcdefghijklmnop" },
  });
  assert.equal(cleaned.access_token, "[redacted]");
  assert.equal(cleaned.token_persisted, true);
  assert.equal(cleaned.nested.password, "[redacted]");
  assert.match(cleaned.nested.note, /Bearer \[redacted\]/);

  const huge = "飞".repeat(50_000);
  const cut = truncateUtf8(huge);
  assert.ok(Buffer.byteLength(cut, "utf8") <= 56_000);
  assert.match(cut, /输出已截断/);
});

test("MCP read-only server: tools, OAuth start, secure code entry, allowlist", async () => {
  const dataRoot = join(tempRoot, "mcp-data");
  const client = new McpTestClient({
    HOB_FNOS_DATA: dataRoot,
    HOB_FNOS_HOST: "127.0.0.1",
    HOB_FNOS_PORT: "5666",
    HOB_FNOS_SCHEME: "http",
    HOB_FNOS_PROFILE: "test",
    HOB_FNOS_AGENT_NAME: "hob",
    HOB_FNOS_READ_ONLY: "true",
  });
  try {
    const init = await client.initialize();
    assert.equal(init.serverInfo.name, "hob-fnos");
    const tools = await client.listTools();
    const names = tools.map((tool) => tool.name);
    for (const expected of ["status", "login_start", "login_complete", "logout", "system", "monitor", "storage", "docker", "apps", "downloads", "files", "photos", "logs", "users", "baidu", "read", "guide"]) {
      assert.ok(names.includes(expected), `missing tool ${expected}`);
    }
    assert.ok(!names.includes("run"), "write tool must be hidden in read-only mode");

    const loginStart = await client.callTool("login_start", {}, 180_000);
    assert.equal(loginStart.isError, undefined);
    const startText = textOf(loginStart);
    assert.match(startText, /http:\/\/127\.0\.0\.1:5666\/signin\?/);
    assert.match(startText, /fnos_login_complete/);

    let elicitationPayload;
    client.onElicitation = async (params) => {
      elicitationPayload = params;
      return { action: "accept", content: { code: "FAKE_CODE_123" } };
    };
    const loginComplete = await client.callTool("login_complete", {});
    assert.equal(loginComplete.isError, true);
    assert.match(elicitationPayload.message, /一次性 code/);
    assert.equal(elicitationPayload.requestedSchema.properties.code.format, "password");
    assert.ok(!textOf(loginComplete).includes("FAKE_CODE_123"), "one-time code must not leak into tool result");

    const blocked = await client.callTool("read", { args: ["power", "reboot", "--yes"] });
    assert.equal(blocked.isError, true);
    assert.match(textOf(blocked), /只读|不允许/);

    const read = await client.callTool("read", { args: ["system", "info"] });
    assert.equal(read.isError, true);
    assert.match(textOf(read), /fnos_login_start|登录|连接/);

    const guide = await client.callTool("guide", {});
    assert.equal(guide.isError, undefined);
    assert.match(textOf(guide), /在 Hob 中使用/);
    const escaped = await client.callTool("guide", { file: "../../plugin.json" });
    assert.equal(escaped.isError, true);
    assert.match(textOf(escaped), /技能目录之外/);
  } finally {
    client.close();
  }
});

test("MCP write mode: fnos_run requires approval and blocks raw", async () => {
  const dataRoot = join(tempRoot, "mcp-data");
  const client = new McpTestClient({
    HOB_FNOS_DATA: dataRoot,
    HOB_FNOS_HOST: "127.0.0.1",
    HOB_FNOS_PORT: "5666",
    HOB_FNOS_SCHEME: "http",
    HOB_FNOS_PROFILE: "test",
    HOB_FNOS_AGENT_NAME: "hob",
    HOB_FNOS_READ_ONLY: "false",
  });
  try {
    await client.initialize();
    const names = (await client.listTools()).map((tool) => tool.name);
    assert.ok(names.includes("run"));

    client.onElicitation = async () => ({ action: "decline" });
    const declined = await client.callTool("run", { args: ["system", "info"], reason: "测试确认卡片" });
    assert.equal(declined.isError, undefined);
    assert.match(textOf(declined), /用户取消/);
    assert.equal(client.elicitationRequests.length, 1);
    assert.match(client.elicitationRequests[0].message, /测试确认卡片/);

    const highRisk = await client.callTool("run", { args: ["power", "reboot", "--yes"], reason: "测试高风险警告" });
    assert.match(textOf(highRisk), /用户取消/);
    assert.match(client.elicitationRequests.at(-1).message, /高风险/);
    assert.match(client.elicitationRequests.at(-1).message, /power reboot/);

    client.onElicitation = async () => ({ action: "accept", content: {} });
    const accepted = await client.callTool("run", { args: ["system", "info"], reason: "测试执行" });
    assert.equal(accepted.isError, true);
    assert.match(textOf(accepted), /fnos_login_start|登录|连接/);
    assert.equal(client.elicitationRequests.length, 3);

    const before = client.elicitationRequests.length;
    const raw = await client.callTool("run", { args: ["raw", "appcgi.system.getInfo"], reason: "不应执行" });
    assert.equal(raw.isError, true);
    assert.match(textOf(raw), /不允许执行 raw/);
    assert.equal(client.elicitationRequests.length, before, "blocked raw command must not show approval card");
  } finally {
    client.close();
  }
});

test("package script builds a Hob-installable zip", () => {
  const result = spawnSync(process.execPath, [join(ROOT, "scripts", "package.mjs")], {
    cwd: ROOT,
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const zipPath = join(ROOT, "dist", "fnos-1.0.0.zip");
  assert.ok(existsSync(zipPath));
  assert.ok(statSync(zipPath).size > 1000);
  const listing = spawnSync("python3", ["-m", "zipfile", "-l", zipPath], { encoding: "utf8" });
  assert.equal(listing.status, 0, listing.stderr);
  assert.match(listing.stdout, /plugin\.json/);
  assert.match(listing.stdout, /mcp\.json/);
  assert.match(listing.stdout, /server\.mjs/);
  assert.match(listing.stdout, /skills\/fnos-cli\/SKILL\.md/);
  assert.doesNotMatch(listing.stdout, /\ntest\//);
  assert.doesNotMatch(listing.stdout, /\nscripts\//);
});
