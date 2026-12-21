# MinCal

面向小团队的 Windows 共享日历。在同一台自托管服务器上同步日程，用姓名和账号颜色区分成员。断网也能查看和编辑，恢复连接后自动同步。

**[下载 v0.4.1 · Windows x64 安装包](https://github.com/JasonWod/MinCal/releases/download/v0.4.1/MinCal_0.4.1_x64-setup.exe)** · [发布说明](https://github.com/JasonWod/MinCal/releases/tag/v0.4.1) · [更新记录](CHANGELOG.md) · [服务端更新命令](#服务端命令行)

## 快速开始

1. 下载 `MinCal_0.4.1_x64-setup.exe` 并安装。**从 v0.1.9 升级可直接安装 v0.4.1**，无需中间版本。请先保存编辑内容并从托盘退出旧客户端。
2. 团队成员在「设置 → 同步设置」填写同一台服务器的地址，注册或登录自己的账号。已有部署请先[更新服务端](#服务端命令行)，再更新各成员客户端。
3. 注册时可以选择账号颜色、填写显示名称。留空时显示用户名。以后可在「设置 → 个人信息」修改并保存，所有设备及同事可见的历史日程都会随下次同步更新。
4. 单击系统托盘图标查看三天日程。双击图标、小窗日期、日程或空白处打开完整日历，单击日程查看详情。可在「设置 → 外观」调整液态玻璃效果和深浅主题。

### 已有日程如何同步

- **在本机注册新账号**后，本机创建且未删除的日程会按最后一次编辑结果自动迁入新账号，保留原可见性。迁入后归该账号管理，断开连接后不再出现在独立的本机日历中。共用电脑上注册前，请核对本机日程。
- **已经有账号**的用户登录后，可在「同步设置」点击「将 … 项本机日程迁入 …」。仅在有本机日程时显示。普通登录、换账号不会自动上传未归属的日程。
- **公开**日程显示内容和署名，**忙碌**时段只展示时间、署名和账号颜色，**私有**日程只对本人可见。账号颜色标记创建者。主日历用小圆点标记与账号颜色不同的单条日程配色。
- 旧账号若仍使用「本地用户」「本地账户」等默认署名，服务端升级后会改用用户名，原有自定义姓名保留。

![MinCal v0.4.0 浅色液态玻璃周视图，使用示例日程](docs/screenshots/week-v0.4.0.png)

<details>
<summary>查看深色托盘和安装包校验信息</summary>

![MinCal v0.4.0 深色托盘窗口](docs/screenshots/tray-v0.4.0.png)

安装包的 SHA-256 见 [v0.4.1 发布说明](https://github.com/JasonWod/MinCal/releases/tag/v0.4.1)。在下载目录用 PowerShell 计算并核对。

```powershell
Get-FileHash -Algorithm SHA256 .\MinCal_0.4.1_x64-setup.exe
```

发布页上的 `.exe.sig` 和 `latest.json` 供应用内更新使用，手动安装只需下载 `.exe`。本版提供 Tauri 更新签名，未附加 Windows Authenticode 发布者签名。

</details>

## 升级已有安装

### Windows 客户端

从 v0.4.0 起支持应用内更新。此后主窗口启动约 5 秒后及每 24 小时通过 GitHub Releases 检查一次正式版。检查更新与日程同步相互独立。需要纯离线使用时，可在「设置 → 工作区」关闭自动检查。

- 点击「下载」后，客户端验证更新签名和签名覆盖的版本号。确认「退出并安装」后才会启动安装包。主窗口或托盘有表单时，请先保存或关闭表单。
- 点击「稍后」可在「设置 → 工作区」再次查看。已下载的安装包只留在本次进程中。便携版使用此功能会启动安装版安装程序。
- 初次升级请联网确认已有同步账号。旧版按服务器与账号保存的待上传队列会导入一次，原始副本保留。断开账号后回到本机日历，未上传完成的账号日程会保留在原账号的队列中。切换账号前请保存好草稿。

### 服务端命令行

适用于本仓库的单实例 Docker Compose 部署。主机需有 Python 3.10+、带 BuildKit 的 Docker、Compose v2，以及 GitHub 网络访问。从项目根目录执行，沿用当前 Compose 文件、项目名和 `.env`。更新前备份 PostgreSQL，避开正在编辑日程的时段。

**从 v0.1.9 首次升级**时，旧项目中还没有更新脚本。在原部署目录中先取得本版脚本，保留现有配置。旧版服务的接口可能把版本报告为 `0.1.0`。

```bash
mkdir -p scripts
curl -fL https://raw.githubusercontent.com/JasonWod/MinCal/v0.4.1/scripts/update_server.py -o scripts/update_server.py
```

已有更新脚本的部署可直接执行以下命令。第二条会安装最新正式版，第三条用于指定版本，两种升级方式任选一种。

```bash
python3 scripts/update_server.py --check
python3 scripts/update_server.py
# 如需指定已发布的正式版本
python3 scripts/update_server.py --version 0.4.1 --wait 120
```

默认查询 GitHub 最新正式版。相同或更低版本会跳过。更新命令从发布标签的 `backend` 目录构建镜像，保留旧镜像，仅重建 `mincal-server`。脚本通过容器内的健康接口和 OpenAPI 版本复核结果。启动失败、健康检查超时或版本不符时尝试恢复旧镜像，更新失败返回非零退出码。

- 可用系统定时任务周期执行更新命令，例如 Linux 下每周日凌晨运行 `0 3 * * 0 cd /opt/MinCal && python3 scripts/update_server.py`。请换成实际路径，并避免并发更新。
- 命令只更新应用镜像。数据库迁移、源码、脚本和 Compose 文件需独立管理。后续在旧源码目录执行 `docker compose up --build` 会重新构建旧版。应用回退不会撤销数据库变化。升级后请复核原账号登录、已有日程及跨设备同步。
- 直接使用 Uvicorn、手建容器或自定义编排的部署，请按原部署流程更新。命令不会自动改动这些服务。

## 部署后端（任意 Docker 环境）

后端镜像基于 `python:3.12-slim`，**容器内固定监听 8000**，不绑定任何面板或发行版——Docker Engine、Podman、Portainer、任意云主机/VPS 都一样跑。唯一的额外依赖是一个可访问的 **PostgreSQL**（已建好库和账号）。

### 方式一：docker compose（推荐）

```bash
cp .env.example .env            # 填 DATABASE_URL / JWT_SECRET / CORS_ORIGINS
docker compose up -d --build
docker compose ps
curl http://127.0.0.1:28091/health
```

### 方式二：纯 docker run（没装 compose 也能跑）

```bash
docker build -t mincal-server ./backend
docker run -d --name mincal-server \
  -p 28091:8000 \
  -e DATABASE_URL="postgresql+asyncpg://mincal:<强密码>@<PG主机>:5432/mincal" \
  -e JWT_SECRET="<随机串>" \
  -e CORS_ORIGINS="http://localhost,http://127.0.0.1,http://<客户端IP>" \
  --restart unless-stopped \
  mincal-server
```

宿主机端口可换成任意空闲端口（`-p <宿主端口>:8000`）；客户端填的就是这个**宿主端口**。

### 方式三：完全不用 Docker

```bash
cd backend
python3 -m venv .venv && . .venv/bin/activate
pip install -r requirements.txt
uvicorn app.main:app --host 0.0.0.0 --port 28091
```

### 用 1Panel / 宝塔 / Portainer 之类的面板？

面板只是"帮你执行同一个 compose 文件"的入口，**不用换镜像、不用改端口映射逻辑**。在面板里选「Compose / 容器编排 → 新建项目」，把仓库里的 `docker-compose.yml` 原样贴进去，并保证同目录有 `.env` 即可。面板把项目放在哪个目录由它自己决定，**与能否运行无关**——不要为了迁就面板去改 compose 内容。

### 环境变量

| 变量 | 必填 | 说明 |
| --- | --- | --- |
| `DATABASE_URL` | 是 | PostgreSQL 连接串，**必须**是 `postgresql+asyncpg://` 前缀 |
| `JWT_SECRET` | 是 | JWT 签名密钥，用 `openssl rand -hex 32` 生成；改了会使已登录会话失效 |
| `CORS_ORIGINS` | 否 | 允许访问的客户端来源，逗号分隔，默认 `http://localhost,http://127.0.0.1` |

缺 `DATABASE_URL` / `JWT_SECRET` 时 `docker compose up` 会**直接报错退出**，不会拿默认口令悄悄启动（已实测：`required variable DATABASE_URL is missing a value`）。

### 网络与端口

- 服务端口 **28091**（映射到容器内 8000）。部署前确认没被占用：`ss -tlnp | grep 28091`
- 走反向代理（Nginx / Caddy / Traefik）时必须转发 WebSocket：保留 `Upgrade` 与 `Connection: upgrade` 头，并放宽长连接超时，否则实时同步会断
- 健康检查：`GET /health` → `{"status":"ok|degraded","database":"up|down"}`

## 从源码构建客户端（开发者）

### 本机 Windows 构建

```powershell
# Windows 10/11 x64，使用 Rust stable 和 Node.js 24
.\scripts\build-windows.ps1
# 产出：client\src-tauri\target\release\bundle\nsis\MinCal_<版本>_x64-setup.exe
```

### CI 构建与发布

主分支与 PR 运行前端测试、带 PostgreSQL 的后端测试以及 Windows 构建。测试安装包保存在 Actions Artifacts 中。维护者可选用本机签名发布或 GitHub Actions 自动签名发布。两种方式都要对最终安装包签名，发布安装包、同名 `.sig` 和 `latest.json` 三个文件。

1. 若需自动发布，在仓库 Actions Secrets 中配置 `TAURI_SIGNING_PRIVATE_KEY`，内容为与 `tauri.conf.json` 内置公钥配对的私钥文件全文。密钥有口令时另设 `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`。请离线备份私钥，禁止提交到版本库。更换公钥前需考虑已经安装的客户端仍信任原公钥。
2. 核对 package.json、两个锁文件、Cargo.toml、tauri.conf.json 和 FastAPI 版本一致。更新 CHANGELOG，先通过测试。正式标签采用 `vX.Y.Z`。没有配置更新密钥时流水线只生成构建产物，由维护者在本机签名、验签后发布。自动发布时版本不匹配或验签失败会阻止发布。
3. 如需本机生成清单，先构建并完成可选的 Windows 代码签名，再设置 `TAURI_SIGNING_PRIVATE_KEY_PATH` 指向私钥。执行 `python scripts/sign_update.py client/src-tauri/target/release/bundle/nsis/MinCal_0.4.1_x64-setup.exe --tag v0.4.1`。安装了 minisign 命令时可加 `--verify`。签名后不可再修改安装包。

客户端使用 [Tauri 更新插件](https://v2.tauri.app/plugin/updater/)，服务端使用 [Docker Git 构建上下文](https://docs.docker.com/build/concepts/context/)。正式更新源固定为 JasonWod/MinCal 的 GitHub Releases。

#### 可选的 Windows Authenticode 代码签名

如需 Windows 发布者签名，在 Actions Secrets 中另外配置以下两项。未配置时仍可生成安装包。

| Secret 名 | 值怎么来 |
| --- | --- |
| `MINCAL_CODESIGN_PFX_BASE64` | `base64 -w0 signing/mincal-cs.pfx` 的完整输出 |
| `MINCAL_CODESIGN_PASSWORD` | `cat signing/password.txt` 的口令原文 |

> ⚠️ `.pfx` 与口令文件本身**不要**提交（`.gitignore` 已屏蔽 `signing/*.pfx`、`signing/password.txt`）。流水线里 base64 解码后会清洗空白，所以带不换行/多行格式的 base64 都能用。
>
> 关于 SmartScreen：这是**自签名**证书，用户机器需要先信任那枚根证书（导入"受信任的根证书颁发机构" + "受信任的发布者"）才不弹窗。签名流程本身无法绕过这一点——要彻底消除警告只能购买公共可信的代码签名证书。

## 本地开发

> 在项目根目录执行，不依赖固定安装路径；把 `<...>` 换成你自己的值。

```bash
# 1. 配置
cp .env.example .env      # 填三项，见上面「环境变量」表

# 2. 起后端
docker compose up -d --build
curl http://127.0.0.1:28091/health

# 3. 前端热更新（Vite 开发服务器：127.0.0.1:25173）
cd client && npm install && npm run dev

# 4. 桌面壳调试（需 Rust）
npx tauri dev
```

裸跑后端（不经过 Docker）：`cd backend && pip install -r requirements.txt && uvicorn app.main:app --reload --port 28091`

## 项目结构

```
mincal/
├── backend/           # FastAPI 后端
│   ├── app/
│   │   ├── auth/      # JWT 认证
│   │   ├── events/    # 事件 CRUD
│   │   ├── sync/      # 同步引擎 + WebSocket
│   │   ├── users/     # 用户管理
│   │   └── db/        # SQLAlchemy 模型
│   ├── Dockerfile     # python:3.12-slim，容器内监听 8000
│   └── requirements.txt
├── client/            # Tauri + React 前端
│   ├── src-tauri/     # Rust 壳（托盘、窗口管理）
│   └── src/
│       ├── components/
│       │   ├── TrayPopup/   # 托盘弹出层
│       │   ├── Calendar/    # 完整日历
│       │   ├── DesktopUpdate.tsx
│       │   └── Settings.tsx
│       ├── stores/          # Zustand 状态
│       └── lib/             # API client + types
├── .github/workflows/ # CI（Artifacts；打 tag 时发布 Release）
├── scripts/           # 构建、更新签名与服务端升级
├── docker-compose.yml # 28091:8000，配置从 .env 读
├── .env.example       # 配置样例（.env 不入库）
└── docs/              # PRD.md、部署及使用说明.md、测试用例.md
```
