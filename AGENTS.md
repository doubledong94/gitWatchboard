# Git Watchboard Agent Guide

本文档供自动化开发 Agent 使用，说明如何在本机部署、验证和维护 Git Watchboard。

## 项目定位

Git Watchboard 是一个本地多仓库 Git 监控面板：

- Node.js 后端执行本地 Git 命令。
- 原生 HTML、CSS、JavaScript 前端。
- xterm.js 通过 WebSocket 连接后端 `node-pty` 持久 Shell 会话。
- 使用 Docker Compose 部署。
- Web 服务只暴露到宿主机 `127.0.0.1`。
- 被监控的宿主机目录映射为容器内的 `/repos`。

## 部署前提

本机需要：

- Docker Desktop
- Docker Compose v2
- 可供监控的 Git 项目父目录

项目根目录为：

```text
/Users/ydd/agent_use/git-watchboard
```

所有部署命令都应在该目录执行。

## 首次部署

### 1. 创建环境配置

如果 `.env` 不存在：

```bash
cp .env.example .env
```

编辑 `.env`：

```dotenv
GIT_REPOS_PATH=/Users/ydd
WATCHBOARD_PORT=4173
DEBIAN_MIRROR=http://mirrors.aliyun.com/debian
DEBIAN_SECURITY_MIRROR=http://mirrors.aliyun.com/debian-security
```

`GIT_REPOS_PATH` 是宿主机上包含 Git 项目的父目录。该目录会以读写方式挂载到容器的 `/repos`。

`DEBIAN_MIRROR` 和 `DEBIAN_SECURITY_MIRROR` 仅影响 Docker 构建。默认使用国内镜像；若部署环境访问 Debian 官方源更快，可分别改为 `http://deb.debian.org/debian` 和 `http://deb.debian.org/debian-security`。

路径映射示例：

```text
宿主机：/Users/ydd/github/example
容器内：/repos/github/example
```

前端添加仓库时必须填写容器路径，不能填写宿主机路径。

### 2. 准备持久化卷

`compose.yaml` 使用外部卷 `agent_use_watchboard-data` 保存仓库列表配置。首次部署前检查并创建：

```bash
docker volume inspect agent_use_watchboard-data >/dev/null 2>&1 || \
  docker volume create agent_use_watchboard-data
```

不要删除该卷，否则用户已经添加的仓库列表会丢失。

### 3. 构建并启动

```bash
docker compose up -d --build
```

### 4. 验证部署

```bash
docker compose ps
curl --retry 10 --retry-all-errors --retry-delay 1 \
  http://127.0.0.1:4173/api/health
```

预期健康接口响应：

```json
{"ok":true}
```

页面地址：

```text
http://127.0.0.1:4173
```

容器最终状态应变为 `healthy`。刚启动时短暂显示 `health: starting` 属于正常现象。

终端会话保存在服务进程内：刷新网页或临时断开 WebSocket 会重连原会话，并保留输出、工作目录、环境变量和运行中的进程；重启容器会结束终端会话。无人连接且四小时无活动的会话会自动清理。

## 更新部署

修改代码后执行：

```bash
node --check server.js
node --check public/app.js
docker compose up -d --build
```

随后再次检查健康接口和容器状态：

```bash
curl --retry 10 --retry-all-errors --retry-delay 1 \
  http://127.0.0.1:4173/api/health
docker compose ps
```

## 终端依赖与 Docker 构建经验

本节记录引入 xterm.js 和 `node-pty` 时已经实际遇到的问题。后续 Agent 修改构建时应优先保留这些约束。

### `node-pty` 不是纯 JavaScript 依赖

- `node-pty` 在 Linux 上需要编译原生模块，构建阶段必须有 Python、`make` 和 C++ 编译器。
- 不要在最终运行镜像中保留编译器。当前 Dockerfile 使用多阶段构建：`dependencies` 阶段编译依赖，运行阶段只复制 `node_modules`。
- 项目已从 Alpine 切换为 `node:22-bookworm-slim`。不要随意切回 Alpine；否则需重新验证 musl 环境下的原生模块编译和 PTY 行为。
- `package-lock.json` 是可重复构建的必要文件，Docker 中使用 `npm ci --omit=dev`；不要删除 lockfile 或改回不确定的 `npm install`。
- `node_modules/` 必须同时保持在 `.gitignore` 和 `.dockerignore` 中，防止宿主机原生模块被误复制到 Linux 镜像。

### Debian 镜像源和 CA 证书

- Debian slim 的初始层可能没有系统 CA 证书。在安装 `ca-certificates` 之前直接把 APT 源改为 HTTPS，会出现 `Certificate verification failed` 和 `No system certificates available`。
- 因此构建用 APT 镜像默认使用 HTTP，APT 仍会校验 Debian Release 文件签名。不要只把地址机械改成 HTTPS。
- 运行镜像仍必须安装 `ca-certificates`，否则监控的 HTTPS Git 远程可能在 Fetch/Pull 时无法验证证书。
- 软件源通过 `DEBIAN_MIRROR` 和 `DEBIAN_SECURITY_MIRROR` 构建参数配置。换源后应先用一个 InRelease 地址检查响应速度和 HTTP 状态，再重新构建。

### 健康检查不能依赖镜像中不存在的命令

- Alpine 中的 BusyBox 默认提供 `wget`，Debian slim 不一定提供。切换基础镜像后，旧的 `wget` 健康检查会让正常服务被误判为 `unhealthy`。
- 当前健康检查使用已存在的 Node.js `fetch()` 请求 `/api/health`。更换基础镜像时，必须同时检查 healthcheck 依赖的可执行文件。
- `curl /api/health` 成功但容器显示 `unhealthy` 时，应优先检查 `docker inspect git-watchboard --format '{{json .State.Health}}'`，不要立即怀疑 Web 服务本身。

### 构建验证和缓存

- 首次构建需下载 Debian 包并编译 `node-pty`，明显慢于普通纯 JavaScript 项目；后续未修改 Dockerfile、`package.json` 或 lockfile 时应命中 Docker 缓存。
- 构建时将 `package.json` 和 `package-lock.json` 在应用源码之前单独 `COPY`，避免只修改 `server.js` 或前端文件就重新编译 `node-pty`。
- 构建成功不等于功能完成。至少需验证容器为 `healthy`，并实测 PTY 命令执行、`clear`、工作目录/环境变量保留、WebSocket 断开重连以及页面刷新后输出恢复。

## 日志与排障

查看日志：

```bash
docker compose logs --tail=100 git-watchboard
```

持续查看：

```bash
docker compose logs -f git-watchboard
```

### `Directory does not exist`

确认：

1. `.env` 中 `GIT_REPOS_PATH` 是有效的宿主机绝对路径。
2. Compose 已在修改 `.env` 后重新创建容器。
3. 页面中使用 `/repos/...` 路径。

检查挂载：

```bash
docker inspect git-watchboard --format '{{json .Mounts}}'
docker exec git-watchboard find /repos -maxdepth 3 -name .git -type d | head
```

### Fetch 或 Pull 的 SSH 错误

macOS Docker Desktop 通过以下套接字转发 SSH Agent：

```text
/run/host-services/ssh-auth.sock
```

确认宿主机密钥已加入 Agent：

```bash
ssh-add -l
```

### 端口被占用

修改 `.env`：

```dotenv
WATCHBOARD_PORT=4174
```

然后重新运行：

```bash
docker compose up -d --force-recreate
```

## 停止与恢复

停止服务但保留配置：

```bash
docker compose down
```

恢复服务：

```bash
docker compose up -d
```

## Agent 安全规则

- 不要提交 `.env`、`.data/`、`.DS_Store` 或用户仓库数据。
- 不要执行 `docker compose down -v`。
- 不要删除 `agent_use_watchboard-data` 卷。
- 不要把服务端口绑定到 `0.0.0.0`；宿主机端口必须保持 `127.0.0.1`。
- 不要将 `GIT_REPOS_PATH` 改成 `/`。
- 不要在验证过程中切换、删除或提交用户真实仓库的分支。
- Git 操作必须继续使用参数数组调用，禁止通过 Shell 拼接用户输入。
- 测试破坏性 Git 操作时必须使用临时仓库。

## 提交前检查

```bash
git status --short
git diff --check
node --check server.js
node --check public/app.js
```

确认 Git 不会提交运行数据：

```bash
git status --short --ignored
git ls-files
```

`.env` 和 `.data/` 应显示为 ignored，不能出现在 `git ls-files` 中。
