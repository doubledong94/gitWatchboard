# Git Watchboard

轻量的本地多仓库 Git 监控与操作面板。

## 使用 Docker 运行（推荐）

复制环境变量示例并填写包含多个项目的父目录：

```bash
cp .env.example .env
```

例如：

```dotenv
GIT_REPOS_PATH=/Users/you/code
WATCHBOARD_PORT=4173
```

启动：

```bash
docker compose up -d --build
```

打开 <http://127.0.0.1:4173>，点击“添加仓库”会自动扫描挂载目录。也可以手动填写容器中的路径，例如宿主机项目
`/Users/you/code/project-a` 对应 `/repos/project-a`。

停止：

```bash
docker compose down
```

仓库列表保存在 Docker 卷 `watchboard-data` 中。`docker compose down` 不会删除它；只有显式添加
`-v` 才会删除配置。

> `compose.yaml` 默认配置了 macOS Docker Desktop SSH Agent 转发，私有 SSH 仓库可以使用宿主机
> 已加载的密钥执行 Fetch/Pull。Linux 等其他环境可在 `.env` 中通过 `SSH_AGENT_SOCKET` 指定
> 宿主机 SSH Agent 套接字的绝对路径。套接字中必须已经加载密钥，可用 `ssh-add -l` 检查。
> 宿主机 `known_hosts` 会只读挂载用于服务器指纹校验；私钥和完整 SSH 配置不会挂入容器。

## 不使用 Docker

需要 Node.js 20+ 和 Git：

```bash
npm start
```

然后打开 <http://127.0.0.1:4173>。此时添加仓库时直接填写宿主机绝对路径。

## 功能

- 一个响应式页面同时展示多个本地仓库
- 每 10 秒自动刷新分支、ahead/behind、工作区改动和最近提交；远端引用默认每 60 秒 fetch 一次，首次加载和手动刷新会立即 fetch
- 对选中的本地分支执行 fast-forward Pull 和 Push，以及 Stage all、Unstage all 和 Commit
- 仓库配置保存在本机 `.data/repos.json`

服务仅监听 `127.0.0.1`。所有 Git 命令都通过参数数组执行，不经过 Shell。
