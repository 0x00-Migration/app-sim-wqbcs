# 复跑清单（给评审，也给下一次自测）

这份清单只做一件事：把 Fine 的四条在**已安装的包**上重跑一遍，每一步都写清"点什么、看到什么、什么算过"。
详细的过程记录在 `03-qa-record.md`，截图在 `screenshots/`，这里只留最短路径。

前置：Dopame OS 1.2.3 稳定版 + `acdev` 可用（`acdev doctor` 无 error）。

---

## 0. 起包

两种方式，效果一样，都是"package 作只读输入，数据在 `ACDE_APP_DATA`"：

```sh
# 方式一：交给桌面（推荐，评审路径）
acdev dev --desktop dopame

# 方式二：直接跑这个包
acdev dev ~/.local/share/acde/packages/sim
```

**一个坑，务必避开**：`acdev dev` 会 watch 它自己的工作目录。如果你把它的 stdout 重定向到**该目录里**的日志文件（用 `nohup`/`systemd-run` 时很容易这样写），日志每几秒写一行会被当成源码变更，后端就会进入"rebuild → reload → 再写日志"的循环，页面每 40 秒左右闪白一次。

两种安全的起法：

```sh
# cwd 与日志分开
cd /root && systemd-run --unit=sim-check --working-directory=/root \
  --property=StandardOutput=append:/tmp/sim-check.log \
  acdev dev ~/.local/share/acde/packages/sim

# 前台起，自己看输出
acdev dev ~/.local/share/acde/packages/sim
```

判断是否踩到：`grep -c "\[sim#backend\] stopped" 日志` 在几分钟内不应增长，日志里不该反复出现 `acdev: rebuilt …, reloading`。

首次启动约 1 分钟（解包 PostgreSQL/Node/Redis + 491 个 schema 迁移 + 37 个数据迁移，共 212 张表），之后几秒。窗口出现登录页即就绪。

---

## 1. 注册并登录

| 步骤 | 预期 |
|---|---|
| 首屏打开 | `/login`，注册表单可填 |
| 填任意邮箱 + 密码，提交 | 不发确认邮件，直接登录 |
| 落地页 | `/workspace/<uuid>/home`，左侧 Workflows 下已有 `default-agent` |
| 退出再登录 | 仍能登录（签名密钥持久在 `ACDE_APP_DATA/secrets.json`） |

证据：`screenshots/01-workspace-after-signup.png`、`07-clean-install-workspace.png`。

---

## 2. 连接 trigger + agent + function

| 步骤 | 预期 |
|---|---|
| 点左侧 `default-agent` | 打开画布，画布上有 `Start`（trigger）块 |
| 右上角点 **Toolbar** → 放大镜 → 输入 `agent` | 面板列出 `Agent` |
| 点 `Agent` | 新块出现并**自动连到 Start**，右侧 Editor 打开，模型默认 `vllm/generic` |
| 同样方式加 `Function` | 新块自动接在上一个块后面；`Connections` 显示 `Start → Agent → Function` |
| Function 的 Code 填 `return { total: 5, note: 'hello from function' }` | 块内摘要同步显示 |

注意：**双击空白画布不会弹出块菜单**，加块只能走右上角 Toolbar 面板。

证据：`screenshots/08-fresh-install-canvas-blocks.png`、`08-fresh-install-function-code.png`。

---

## 3. 运行，看到每一步输出

点右上角 **Run**，看下方 Logs 与 Output：

| 次数 | Logs（逐块） | Output |
|---|---|---|
| 第一遍（冷） | `Start 20ms` / `Agent 77ms` / `Function 2.07s` | `result {total: 5, note: "hello from function"}`、`stdout ""`、`files []` |
| 第二遍（热） | `Start 2ms` / `Agent 37ms` / `Function 53ms` | 同上 |

两遍都不应出现错误行；后端日志里 `"level":"ERROR"` 计数应为 0。

证据：`screenshots/09-fresh-install-run-twice.png`。

> 模型说明：没配外部模型时用的是内置离线端点（`lib/dopame/mock-llm.ts`），回答是确定性占位文本。想换成真模型，见 README 的 `Models` 一节（`ACDE_APP_DATA/llm.json` 或 `VLLM_BASE_URL`）。

---

## 4. 两个窗口协同编辑同一画布

手工版：把同一个 `/workspace/…/w/…` URL 在第二个窗口打开，在一个窗口里加块/拖动，另一个窗口不刷新就应看到变化，侧栏工作流名旁出现协作者头像。

脚本版（无第二台设备时用这个，等价于第二个客户端）：

```sh
acdev eval sim - --session <pid> < scripts/verification/peer-client.js
# → presenceUsers: 2，第一个窗口出现 "Peer Edit" 块
acdev eval sim - --session <pid> < scripts/verification/cleanup-peer-blocks.js
```

脚本做的事：在页面上下文里注入 socket.io 客户端 → 自取 `POST /api/auth/socket-token` → 以第二个 tab 身份 `join-workflow` → 发一条真实的 `batch-add-blocks` 操作。

证据：`screenshots/10-fresh-install-peer-edit.png`。

---

## 5. 关掉重开，数据还在

```sh
acdev stop            # 结束会话
# 用同样的方式重新起包（数据目录不要删）
```

直接打开同一工作流：三块与连线、Agent 消息、Function 代码、**两遍运行的逐块日志与 Output** 全部还在，账号也不需要重新注册。

证据：`screenshots/11-fresh-install-after-restart.png`。

---

## 6. 已知会看到的现象（不是故障）

- 协同走 HTTP 长轮询，不是 WebSocket（宿主代理不做 `Upgrade`）；编辑同步仍在 1 秒内。
- 实时通道挂在 `/api/realtime`，不是 `/socket.io`（宿主只转发 `/api/*`）。
- 需要外网的块（搜索、邮件、OAuth 连接器）没有凭据时不会成功，这是预期。
- 只发了 `linux-x64` 原生 payload。
- `<backend>/.next/cache` 是指向数据目录的符号链接，由 boot 代码自动建立；看到它是链接属正常。