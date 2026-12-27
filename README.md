# 飞牛 fnOS Hob 插件

把 [fnnas-labs/fnos-cli-skill](https://github.com/fnnas-labs/fnos-cli-skill) 的 `fnos-cli` 和 Skill 封装成 Hob 插件，让助手通过 MCP 工具管理飞牛 NAS。

## 安装

1. 运行 `node scripts/package.mjs` 生成 `dist/fnos-1.0.0.zip`。
2. 在 Hob 打开「插件 → 市场 → 从 zip 安装插件或应用」，选择生成的 zip。
3. 在插件配置里填写 NAS 地址，保存后启用。

也可以把本目录作为自定义插件源使用。

## 配置

| 配置项 | 默认值 | 说明 |
| --- | --- | --- |
| `HOST` | 必填 | NAS 主机名或 IP，例如 `192.168.1.10`；不要带 `http://` 或端口 |
| `PORT` | 自动 | 留空时由 CLI 自动选择；也可显式填 `5666` / `5667` / `443` |
| `SCHEME` | `auto` | `auto`、`http` 或 `https` |
| `PROFILE` | `default` | 登录状态档案名；多个 NAS 可用不同档案 |
| `AGENT_NAME` | `hob` | 显示在 fnOS 授权管理里的设备名后缀 |
| `ALLOW_INSECURE_HTTP` | `false` | 仅可信网络下允许远端明文 HTTP |
| `TLS_INSECURE` | `false` | 仅自签证书/测试环境忽略 HTTPS 证书错误 |
| `READ_ONLY` | `true` | 默认只读；关闭后出现 `fnos_run`，每次写入前弹确认卡片 |

## 授权流程

1. 调用 `fnos_login_start`，把返回的 fnOS 授权链接发给用户。
2. 用户在浏览器打开链接、登录并授权，页面显示一次性 code。
3. 调用 `fnos_login_complete`，Hob 弹出安全输入卡片；用户把 code 粘贴到卡片里。
4. 插件用 code 调 `fnos-cli login --code`，再用 `system info` 做只读验证。

code 不会出现在模型上下文和工具结果里；登录状态保存在插件数据目录的 `config/` 下。

## 工具

- `fnos_status`：连接状态与系统概况
- `fnos_login_start` / `fnos_login_complete` / `fnos_logout`
- `fnos_system`：系统信息、硬件、卷、运行时间、电源计划
- `fnos_monitor`：CPU、内存、磁盘、网络、进程、服务、告警、风扇、电池
- `fnos_storage`：存储池、磁盘、空间、SMART、健康
- `fnos_docker`：Docker 状态、容器、镜像、Compose
- `fnos_apps`：已安装应用与状态
- `fnos_downloads`：下载任务与统计
- `fnos_files`：目录、搜索、属性、大小
- `fnos_photos`：相册目录、关键词/AI 搜索、详情、预览
- `fnos_logs`：日志列表与模块
- `fnos_users`：用户列表与详情
- `fnos_baidu`：百度网盘状态、容量、列表、搜索
- `fnos_read`：只读高级命令，参数为 `fnos-cli` 只读命令参数数组
- `fnos_guide`：读取内置 fnos-cli 技能文档，查高级命令参数
- `fnos_run`：仅关闭只读模式后出现；执行写入/管理命令前必须通过确认卡片

## 网络与安全

- fnOS 通常位于家庭/办公局域网。Hob 官方云服务或沙箱默认不能访问内网地址；请让 Hob 与 NAS 在同一局域网，或配置安全隧道/放行 NAS 网段。
- 首次运行会从 GitHub 或 npmmirror 下载固定版本的 `fnos-cli` 到插件数据目录，并校验 SHA-256；需要系统提供 `sh`、`curl`、`gzip`、`sha256sum`（或 `shasum`）等基础工具。
- `fnos_read` 只允许查询类命令，拒绝 `--yes`、`raw`、`login`、`logout` 和全局连接参数。
- `fnos_run` 不能执行 `login`、`logout`、`raw`；每次执行前都会弹出确认卡片，高风险操作会额外警告。
- 写入、删除、Docker/应用变更、SSH 开关、存储操作、重启/关机都可能影响 NAS 服务或数据，请在确认卡片里核对目标和备份。

## 开发与测试

```bash
node --test test/*.test.mjs
node scripts/package.mjs
```

插件内 vendored 的 Skill/CLI 来自 `fnnas-labs/fnos-cli-skill` 0.9.0（commit `dbbc73197013057c44f1a7e332f0b25f1e057c6a`），遵循上游 MIT 许可，详见 `skills/fnos-cli/LICENSE`。

插件图标使用飞牛官网（fnnas.com）的 fnOS 图标资源。
