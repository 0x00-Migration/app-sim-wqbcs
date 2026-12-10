# Fine 评测清单（实测对照）

活动规则：只有 **Fine** 计分，Pass 计 0 分。Fine 的四条要求与本包的实际状态逐条对照如下，每条都给出复现步骤和实测证据，证据取自 `acdev dev` 在真实 Dopame 宿主（linux-x64，glibc 2.39，无外网）上的运行。

---

## 一、一次装好

**要求**：装上就能用，不需要手工建库、装依赖、填配置。

**实现**：`lib/dopame/bootstrap.server.ts` 是唯一的启动入口，在第一个请求之前依次完成：

1. 解包 `vendor/` 里的三个运行时（PostgreSQL 16.4 + pgvector 0.8.7、Node.js 22.14.0、Redis 7.4.2）到 `ACDE_APP_DATA`，按 `RUNTIME.json` 版本戳跳过重复解包；
2. 解包 `vendor/isolated-vm`（沙箱 addon 及其 `node-gyp-build` 加载器），同样按版本戳幂等；
3. 把 `isolated-vm-worker.cjs` 放到执行器会查找的路径；
4. 生成并持久化 `BETTER_AUTH_SECRET`、`INTERNAL_API_SECRET` 等密钥（`ACDE_APP_DATA/secrets.json`），使重启后会话仍然有效；
5. 以子进程方式拉起 PostgreSQL、Redis、协同中继，等健康检查通过；
6. 跑 Drizzle 迁移（491 个 SQL 迁移 + 37 个脚本迁移，212 张表，冷启动实测 44 秒），带 `MIGRATION_LOCK_KEY` 与 30 分钟陈旧锁判定，避免并发启动互相踩。

**没有人工步骤**：不需要 `createdb`、不需要 `bun install`、不需要填 `.env`、不需要联网（`NEXT_TELEMETRY_DISABLED`、无外部字体/图表 CDN 依赖）。

**评审视角复验**：把 `~/.local/share/acde/apps/sim` 整个删掉，用已经 install 好的包重新跑，包自己建库、跑完 491+37 个迁移、起服务，首屏直接是 `/login`；注册后落到一个已经含 `default-agent` 的工作区。全过程零人工步骤。详见 `03-qa-record.md`。

**这轮修掉的一个真问题**：全新安装跑起来后，后端每约 90 秒自己重启一次（页面闪白、状态重置）。它有两层原因：

1. Next 把运行时缓存写在 `<backend>/.next/cache`，那是程序目录，`acdev dev` 把它当源码 watch。`lib/dopame/next-cache.ts` 在 boot 时把这个目录换成指向 `ACDE_APP_DATA/next-cache` 的符号链接，程序目录不再被写。
2. 第二层更隐蔽，也是最容易在自测里踩到的：**测试脚本把 `acdev dev` 的 stdout 重定向到它自己工作目录里的一个文件**。日志每 5 秒写一行，被 watch 当成源码变化，于是 "rebuilt → reload → 又写日志" 循环。定位方法是比对 40 秒窗口内包目录的文件快照（无变化）与日志里持续出现的 `run loop woke N time(s) on N event notice(s)`（有变化），两者矛盾即指向 cwd 自身。把 cwd 与日志文件移出被 watch 的目录后 `stopped` 计数归零，4 分钟观察窗保持 0。

也就是说：第 1 层是产品问题（已修，写进代码）；第 2 层是验证方法问题（写进文档与 README，提醒评审不要这样起）。两层都处理掉之后，全新安装可以长时间稳定运行：按正确方式起的那个会话连续跑了 1 小时以上，`[sim#backend] stopped` 计数 **0**、`rebuilt` 计数 **0**、后端日志 `"level":"ERROR"` 计数 **0**。

---

## 二、数据留存

**要求**：关掉重开，账号、工作流、运行历史都还在。

**实现**：所有可变状态都在 `ACDE_APP_DATA` 下（PostgreSQL 数据目录、`uploads/`、`secrets.json`、`runtime.json`），程序目录只读。

**实测**：在 `acdev` 里重建后端（重新 `next build` + 重新拉起，约 27 分钟）后重新进入同一工作流，画布上的 Start → Agent → Function 三块、Agent 的模型选择（`vllm/generic`）、以及上一次运行的逐块日志（`Start 11ms`、`Agent 78ms`、`Function`）和输出面板（`result`/`stdout`/`files`）全部仍在。账号也无需重新注册。

**全新安装的第二次实测**（`acdev stop` 结束会话，再用同一个包重新起，数据目录不动）：仍然登录着，直接打开工作流，三块、Agent 消息、Function 代码都在，**两次运行的历史日志都在**（`1ms/17ms/40ms` 与 `6ms/57ms`），Output 面板照常显示。

---

## 三、连跑两遍不崩

**要求**：同一个工作流连续运行多次不报错、不假死。

**实测**（同一画布，连续三次 Run，中间不改任何配置）：

| 次数 | Start | Agent | Function | 说明 |
|---|---|---|---|---|
| 1 | 11ms | 78ms | 3m4s | 修复前，worker 起不来导致反复重试（见下） |
| 2 | 14ms | 274ms | 2.35s | 修复后首跑，含 worker 冷启动 |
| 3 | 8ms | 28ms | 293ms | worker 热态 |

**全新安装上的两遍**（同一画布，中间不改任何东西）：

| 次数 | Start | Agent | Function | 说明 |
|---|---|---|---|---|
| 1 | 6ms | 57ms | 1.38s | 冷态，含 worker 起进程 |
| 2 | 1ms | 17ms | 40ms | 热态，worker 复用 |

**最新构建产物上的第三轮两遍**（含 `next-cache` 修复与质量门禁，同一画布，中间不改任何东西）：

| 次数 | Start | Agent | Function | 说明 |
|---|---|---|---|---|
| 1 | 20ms | 77ms | 2.07s | worker 冷启动 |
| 2 | 2ms | 37ms | 53ms | worker 复用 |

两遍之后 `acdev stop` 再重新起包，直接打开同一工作流：三块与连线、Agent 消息、Function 代码（`return { total: 5, note: 'hello from function' }`）、**两遍运行的逐块日志与 Output 面板**全部还在（`Start 20ms / Agent 77ms`、`Start 2ms / Agent 37ms`）。证据见 `screenshots/09-fresh-install-run-twice.png` 与 `screenshots/11-fresh-install-after-restart.png`。

两次之后后端日志 `"level":"ERROR"` 计数为 **0**，后端进程重启次数为 **0**。

三次运行结束后后端日志 `"level":"ERROR"` 计数为 **0**。Function 块的输出稳定为 `result: {total: 5, note: "hello from function"}`、`stdout: "function ran 5"`、`files: []`。

**这一条最初是失败的，值得写清楚**：第一次 Run 时 Function 永远停在 `Running`，日志是 `Cannot find module 'isolated-vm'`。原因是 worker 是独立 `node` 子进程，`isolated-vm` 在 `serverExternalPackages` 里且没有任何 import 引用它，standalone 的文件追踪器不会把它打进 `.next/standalone/node_modules`。修法见 `02-migration-note.md` 的 "沙箱运行时" 一节。

---

## 四、README 诚实

**要求**：README 描述的与实际一致，不夸大。

**做法**：`README.md` 的每一句都能被界面或日志复现，并且专门写了一节 `Known limits`，把四个"平台造成、不是本包能修"的降级讲明白：

1. 协同只能走 HTTP 长轮询——平台代理不做 `Upgrade`，WebSocket 传输在这台宿主上不可用；
2. 中继挂在 `/api/realtime` 而不是 `/socket.io`——宿主只转发 `/api/*` 和自己认识的路由，其它前缀由宿主自己用空 403 挡掉，请求到不了 Next；
3. 宿主不转发 `X-Forwarded-For`，所以 `proxy.ts` 为 loopback 这一跳补 `127.0.0.1`，否则 Better Auth 的按 IP 限流会 fail-closed 拒绝 socket token；
4. 内置的离线模型端点是一个**桩**，不是语言模型，回答是确定性的占位文本，只为了让全新安装在无账号、无密钥、无网络的情况下能跑通一条完整链路。

同时 README 明确写了"注册不需要邮件确认""注册后自动落到一个已含 `default-agent` 工作区""加块要用右上角 Toolbar 面板，双击空白画布不会弹出菜单"这些只有真跑过才知道的细节。

---

## 加分项（不影响 Fine，但都在）

- **两条通道都能跑**：块可以被"手动 Run"，也可以被 Chat 触发；两者走同一套执行器。
- **沙箱是真的隔离**：用户代码跑在 `isolated-vm` 的不同 V8 isolate 里，worker 进程的环境变量是白名单（`buildWorkerEnv()`），不会继承 `DATABASE_URL`、`BETTER_AUTH_SECRET` 等，`isolated-vm.test.ts` 里有对应的回归用例。
- **崩溃可恢复**：worker 起不来时执行器会重试并把错误写进块输出，不会让整个后端挂掉。
- **可复现的构建**：`vendor/` 里的四个运行时都是随包 payload，`scripts/vendor-isolated-vm.mjs` 一条命令就能重新生成沙箱 addon，构建过程不依赖网络。

---

## 已知限制（与 README 一致，不重复解释）

- WebSocket 不可用，协同为 polling；
- 离线模型是桩；
- 只发 `linux-x64` 原生 payload；
- 需要外网的块（Web 搜索、邮件、OAuth）需要自带凭据；
- `<backend>/.next/cache` 是指向数据目录的符号链接（boot 时建立），这既避免程序目录被写，也让缓存跨重装保留。