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
- 私有 SSH 仓库需要宿主机可用的 SSH Agent 和已经加载的密钥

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

`SSH_AGENT_SOCKET` 用于非 macOS Docker Desktop 环境。macOS 默认使用
`/run/host-services/ssh-auth.sock`，通常无需配置。Linux 部署时应把宿主机 `$SSH_AUTH_SOCK`
的真实绝对路径写入 `.env`，例如：

```dotenv
SSH_AGENT_SOCKET=/run/user/1000/ssh-agent.socket
```

`SSH_KNOWN_HOSTS_PATH` 默认取部署机器的 `$HOME/.ssh/known_hosts`，并只读挂载到容器中。
如果部署进程的 `HOME` 不是实际用户目录，必须在 `.env` 中显式填写：

```dotenv
SSH_KNOWN_HOSTS_PATH=/Users/your-name/.ssh/known_hosts
```

不要挂载整个 `~/.ssh`，也不要把私钥复制到容器。新设备应由部署 Agent 找出宿主机实际使用的
密钥，使用 `ssh-add` 加载到宿主机 Agent，再通过套接字转发给容器。

镜像中的 `/etc/ssh/ssh_config.d/99-git-watchboard.conf` 设置了 `UpdateHostKeys no`，避免 OpenSSH
尝试改写只读的 `known_hosts`。这不会关闭主机指纹校验；`StrictHostKeyChecking` 仍保持系统
默认行为。新增或变更服务器指纹时，应先在宿主机完成可信确认，再重新使用容器。

路径映射示例：

```text
宿主机：/Users/ydd/github/example
容器内：/repos/github/example
```

前端添加仓库时必须填写容器路径，不能填写宿主机路径。

### 2. 准备并验证 SSH Agent

如果被监控仓库全部使用 HTTPS 或不需要认证，可以跳过本节。私有 SSH 仓库必须在启动容器前
完成以下检查。容器只通过 SSH Agent 使用私钥，不读取宿主机私钥文件。

先确认宿主机能够无交互访问实际 Git 服务器，并确认 Agent 中确实有密钥：

```bash
ssh-add -l
ssh -o BatchMode=yes -T git@git.example.com
```

第一次连接新服务器时，宿主机可能要求确认主机指纹。用户确认指纹可信后，该记录会写入
`~/.ssh/known_hosts`，随后由容器只读复用。不要在文档或代码中全局设置
`StrictHostKeyChecking=no`，也不要为了绕过验证而删除 `known_hosts`。

如果宿主机 Git 可用，但 `ssh-add -l` 显示 `The agent has no identities.`，说明宿主机可能直接
读取了 `~/.ssh` 中的私钥，而容器无法获得该身份。部署 Agent 必须先确认实际使用的密钥：

```bash
ssh -vv -o BatchMode=yes -T git@git.example.com 2>&1 | \
  grep -E 'Offering public key|Server accepts key|Authenticated to'
```

macOS 示例：

```bash
ssh-add --apple-use-keychain ~/.ssh/id_rsa
```

Linux 或不支持 Apple 参数的 OpenSSH：

```bash
ssh-add ~/.ssh/id_rsa
```

密钥文件名必须以详细日志中服务器接受的密钥为准，不能假设所有机器都使用 `id_rsa`。随后按
当前操作系统使用 `ssh-add` 加载。若命令要求输入口令，自动化 Agent 必须暂停并请用户在本机
完成，不能索取、记录或自动保存口令。

### 3. 准备持久化卷

`compose.yaml` 使用外部卷 `agent_use_watchboard-data` 保存仓库列表配置。首次部署前检查并创建：

```bash
docker volume inspect agent_use_watchboard-data >/dev/null 2>&1 || \
  docker volume create agent_use_watchboard-data
```

不要删除该卷，否则用户已经添加的仓库列表会丢失。

### 4. 构建并启动

```bash
docker compose up -d --build
```

### 5. 验证部署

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

私有 SSH 仓库还必须完成容器侧验证：

```bash
docker exec git-watchboard ssh-add -l
docker exec git-watchboard \
  ssh -o BatchMode=yes -T git@git.example.com
docker exec -w /repos/path/to/repository git-watchboard \
  git ls-remote origin HEAD
```

部署 Agent 只有在真实仓库的 `git ls-remote origin HEAD` 成功后，才能报告 SSH 拉取能力可用。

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

### Fetch、Pull 或 Push 的 SSH 错误

macOS Docker Desktop 通过以下套接字转发 SSH Agent：

```text
/run/host-services/ssh-auth.sock
```

`compose.yaml` 将该套接字挂载到容器 `/ssh-agent`，并设置 `SSH_AUTH_SOCK=/ssh-agent`。
它只转发 SSH Agent 中已经加载的身份，不会把宿主机私钥或完整 `~/.ssh/config` 暴露给容器。
宿主机 `known_hosts` 单独只读挂载，用于服务器指纹校验。

特别注意：**套接字存在不代表 Agent 中有密钥**。宿主机执行 Git 成功时，可能是直接读取了
`~/.ssh` 中的私钥；容器仍会因为空 Agent 而要求密码。此时必须使用 `ssh-add` 加载密钥。

按以下顺序诊断：

```bash
# 1. 宿主机 Agent 中是否有身份
ssh-add -l

# 2. 容器是否能看到相同身份
docker exec git-watchboard ssh-add -l

# 3. Agent 套接字是否正确挂载
docker exec git-watchboard sh -lc \
  'ls -l "$SSH_AUTH_SOCK"; test -S "$SSH_AUTH_SOCK" && echo socket-ok'

# 4. 对比无交互认证结果；替换成实际 Git SSH 域名
ssh -o BatchMode=yes -T git@git.example.com
docker exec git-watchboard \
  ssh -o BatchMode=yes -T git@git.example.com
```

典型故障特征：

```text
宿主机：认证成功
容器：Permission denied (publickey,password)
ssh-add -l：The agent has no identities.
```

这表示宿主机直接使用了磁盘上的私钥，但转发给容器的 Agent 是空的。先用详细日志确认宿主机
实际使用了哪一个密钥文件：

```bash
ssh -vv -o BatchMode=yes -T git@git.example.com 2>&1 | \
  grep -E 'Offering public key|Server accepts key|Authenticated to'
```

在 macOS 上将该密钥加入钥匙串和 Agent，例如：

```bash
ssh-add --apple-use-keychain ~/.ssh/id_rsa
```

旧版 OpenSSH 不支持 `--apple-use-keychain` 时使用：

```bash
ssh-add ~/.ssh/id_rsa
```

随后确认宿主机和容器的 `ssh-add -l` 能看到同一个密钥，再测试容器内 SSH 和真实 Git 远端：

```bash
docker exec git-watchboard ssh-add -l
docker exec git-watchboard \
  ssh -o BatchMode=yes -T git@git.example.com
docker exec -w /repos/path/to/repository git-watchboard \
  git ls-remote origin HEAD
```

只有以下项目全部成功，才能认为容器 SSH 问题已经解决：

1. 容器 `ssh-add -l` 能看到预期密钥。
2. 容器的 `ssh -o BatchMode=yes -T` 不再回退到密码认证。
3. 真实仓库执行 `git ls-remote origin HEAD` 能读取远端引用。

不要只因套接字存在、文档已更新或宿主机 Git 可用就宣称问题已经解决。`git ls-remote` 可以验证
真实仓库的远端地址和认证，同时不会修改工作区、分支或远端状态。若交互终端仍停留在此前的
密码提示，先按 `Ctrl+C` 取消旧命令，再重新执行 `git pull`。

若需要在 macOS 登录后自动加载，可在宿主机 `~/.ssh/config` 为对应域名配置：

```sshconfig
Host git.example.com
  AddKeysToAgent yes
  UseKeychain yes
  IdentityFile ~/.ssh/id_rsa
```

`UseKeychain` 是 macOS 扩展，不能原样用于所有 Linux 主机。

不要把整个 `~/.ssh` 或私钥挂载进容器。这里所说的“复用 SSH”是复用部署机器已经加载好的
SSH Agent 身份：部署 Agent 自动识别服务器接受的密钥，执行该平台对应的 `ssh-add`，再验证
容器获得同一身份。若仓库依赖 `ProxyCommand`、Host 别名或特殊端口等完整 SSH 配置，应作为
单独能力设计，不能为了认证方便直接暴露私钥目录。

容器重建后出现 `Host key verification failed`，但密钥已在 Agent 中时，应检查：

```bash
docker inspect git-watchboard --format '{{json .Mounts}}'
docker exec git-watchboard ls -l /root/.ssh/known_hosts
ssh-keygen -F git.example.com -f ~/.ssh/known_hosts
```

这通常表示宿主机尚未确认该服务器指纹，或 `SSH_KNOWN_HOSTS_PATH` 指向了错误文件。不要把它
误判为私钥或 Agent 问题。

Push 必须单独检查，不能因为 Fetch、Pull 或 `git ls-remote` 成功就认定 Push 链路可用。Git
允许同一个 remote 分别配置 Fetch URL 和 Push URL，二者可能使用不同协议或不同主机。先在
宿主机和容器内核对实际 Push URL：

```bash
git remote -v
git remote get-url --all origin
git remote get-url --push --all origin
docker exec -w /repos/path/to/repository git-watchboard \
  git remote get-url --push --all origin
```

对 Push URL 中的 SSH 主机重复执行 `ssh-keygen -F`、容器内 `ssh -o BatchMode=yes -T` 检查。
最后使用明确 refspec 的 dry-run 验证认证、主机指纹和推送权限；该命令不会更新远端引用：

```bash
docker exec -w /repos/path/to/repository git-watchboard \
  git push --dry-run origin refs/heads/main:refs/heads/main
```

分支名必须替换为实际待推送分支。只有 dry-run 成功，才能确认页面 Push 所需的 SSH 链路可用。
若错误重试后消失但期间没有修改配置、密钥或 `known_hosts`，应如实记录为“当前无法复现”，
不能把只读诊断命令描述成修复操作。

本项目曾实际遇到的案例：宿主机和容器都能看到 Agent 套接字，但两边 `ssh-add -l` 均显示
没有身份；宿主机仍能连接，是因为它直接读取了 `~/.ssh/id_rsa`。实际解决方式是把服务器接受
的密钥加入 Agent：

```bash
ssh-add --apple-use-keychain ~/.ssh/id_rsa
```

新设备上的部署 Agent 必须重新运行详细 SSH 诊断，以服务器实际接受的密钥路径替换示例中的
`~/.ssh/id_rsa`，执行 `ssh-add`，然后完成上述三项容器验收。不能把当前机器的密钥路径或 SSH
内容写死到项目中。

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

### 分支删除语义

- 本地分支删除按钮已有明确的二次确认，确认后使用 `git branch -D`，因此未合并分支也会被删除。
- 当前检出的本地分支仍必须拒绝删除。
- 远程分支删除使用 `git push <remote> --delete <branch>`，会影响其他协作者。
- 不要在真实用户仓库中自动测试删除功能；必须创建临时仓库验证。

### Ahead / Behind 与远端刷新

- `ahead/behind` 是本地分支与本地保存的 upstream 引用（例如 `origin/main`）之间的比较结果，单纯重新读取仓库不会联系远端。
- `/api/repos?fetch=force` 用于首次加载和用户手动刷新，必须先执行非交互式 `git fetch --prune --quiet` 再计算数字。
- `/api/repos?fetch=auto` 用于 10 秒自动刷新；服务端通过 `GIT_FETCH_INTERVAL_MS` 控制真正 fetch 的间隔，默认 60 秒且最低 10 秒，避免对多个仓库持续发起网络请求。
- 自动 fetch 必须设置 `GIT_TERMINAL_PROMPT=0`，认证失败时保留已有远端引用和 Git 状态，不能让后台刷新等待密码输入。

### 分支切换后的视图刷新

- 分支切换成功后必须清理分支、提交搜索、提交详情、Diff 和工程文件缓存，再重新请求仓库与分支数据。
- 提交拓扑根据分支面板中选中的本地或远程分支，沿其头提交的 first-parent 链标记轨道；轨道线段与节点使用 `selected-branch-track` 光晕样式。没有显式选择时默认当前本地分支。

### 选中分支的 Pull / Push

- 分支面板中的 Pull、Push 始终作用于用户点击选中的本地分支，不得隐式改为当前检出的分支。
- 两个操作只允许用于配置了 upstream 的本地分支；远程分支和没有 upstream 的本地分支必须禁用按钮。
- Pull 先 Fetch。若选中分支是当前分支，使用 `git merge --ff-only <upstream>`；若不是当前分支，先验证可 fast-forward，再使用 `git branch -f` 移动该分支，不切换工作区。
- Push 使用明确的 `<local-ref>:<upstream-remote-ref>` refspec，禁止 force push，并必须在 UI 中二次确认其远程影响。
- 自动化验证不得对真实用户远端执行 Push；Push 后端行为必须使用临时 bare remote 测试。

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
