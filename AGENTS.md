# Git Watchboard Agent Guide

本文档供自动化开发 Agent 使用，说明如何在本机部署、验证和维护 Git Watchboard。

## 项目定位

Git Watchboard 是一个本地多仓库 Git 监控面板：

- Node.js 后端执行本地 Git 命令。
- 原生 HTML、CSS、JavaScript 前端。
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
```

`GIT_REPOS_PATH` 是宿主机上包含 Git 项目的父目录。该目录会以读写方式挂载到容器的 `/repos`。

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
