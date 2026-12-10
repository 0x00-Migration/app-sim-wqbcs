# 迁移说明：simstudioai/sim → Dopame OS 应用

上游：`simstudioai/sim` @ `v0.9.76`（`c3e86e2fc0410c5bc90c755cbad3b4cc2012047a`），Apache-2.0。
本包只做一件事：**让一个假设"有 Docker、有外网、有 Postgres 主机"的 SaaS 服务端，变成一台离线 Dopame 桌面上双击就能用的单体应用**。

下面按"Dopame 提供什么、上游假设什么、中间怎么补"来写，凡是能改配置就不改代码，凡是必须改代码的都写清原因。

---

## 一、平台契约（实测得出，非文档推论）

| 事实 | 后果 |
|---|---|
| 宿主只转发 `/api/*` 与自己认识的页面路由，其它前缀返回**空 403** | `/socket.io` 这类前缀永远到不了 Next；中继必须挂在 `/api` 下 |
| 请求 `origin` 呈现为 `http://localhost` | Better Auth 的 `trustedOrigins` 要包含它，否则注册 403 |
| 不注入 `X-Forwarded-For` | 任何按 IP 限流都得自己补 loopback 地址，否则 fail-closed |
| 代理不支持 `Upgrade` | WebSocket 传输不可用，Socket.IO 只能用 polling |
| 后端进程监听 unix socket，由宿主 `acde-listen.js` 接 TCP | 后端不能假设自己独占端口；子服务端口随机分配 |
| 后端工作目录是**数据目录**，不是程序目录 | 所有"相对 cwd 找文件"的上游逻辑都要有兜底 |
| 程序目录只读 | 运行期产物一律写 `ACDE_APP_DATA` |
| 内存盒 = 4 × `heapMb` | `heapMb: 1024` 让 Node 堆与子进程共享 4 GiB |

---

## 二、四个随包运行时

Dopame 的评测镜像是纯净 linux-x64，不能假设系统里有 Postgres/Redis/Node。因此：

| 运行时 | 版本 | 为什么必须是它 |
|---|---|---|
| PostgreSQL + pgvector | 16.4 + 0.8.7 | 上游用 `halfvec` 等 pgvector 0.7+ 才有的类型，**0.6.0 编不过**；二进制按 glibc 2.31 构建，兼容老评测镜像 |
| Node.js | 22.14.0 | `isolated-vm@6.2.0` 需要 ABI 127（= Node 22）；同时是中继的宿主 |
| Redis | 7.4.2 | Better Auth 的限流桶与协同房间状态；不落盘（`--save ''`），数据都在 Postgres |
| `isolated-vm` | 6.2.0（prebuilt） | 函数块沙箱；只用自带 prebuild，不需要 node-gyp/编译工具链/网络 |

`lib/dopame/vendor.ts` 按 `RUNTIME.json` 版本戳解包，重启不重复写盘；`lib/dopame/services.ts` 负责拉起、健康检查、退出时收尸。

---

## 三、改动清单（按"改了什么、为什么"）

### 1. 单仓扁平化

上游是 `apps/sim` + `packages/*` + `apps/realtime` 的 monorepo。Dopame 的后端入口是 `server.js`，所以把 `apps/sim` 提到仓库根，`packages/*` 保持 workspace（`@sim/*` 别名继续可用），`apps/realtime` 落到 `realtime/` 并用 `bun build` 打成单文件 `realtime/dist/index.js`。

**没换的东西**：Next 版本、React 版本、UI 组件、blocks 定义、执行器，全部保持上游原样。

### 2. 启动引导（`instrumentation-node.ts` → `lib/dopame/bootstrap.server.ts`）

唯一入口，顺序：解包运行时 → 准备沙箱 worker 与 addon → 写环境变量与密钥 → 起 Postgres/Redis/中继 → 跑迁移 → 交还控制权给 Next。

幂等性是硬要求：第二次启动不重复解包、不重启已健康的服务、不重复跑迁移。

### 3. 网络层

- `lib/dopame/socket-proxy.ts` + `app/api/realtime/[[...path]]/route.ts`：把 `/api/realtime/*` 重写成 `/socket.io/*` 转发给中继子进程；裸路径补尾斜杠（Next 会 308 去掉它，而 engine.io 只认带斜杠的路径）；改写 `Origin`，过滤 hop-by-hop 头。
- `proxy.ts`：Next 16 的 middleware。请求没有 `X-Forwarded-For` 时补 `127.0.0.1`，8 处 `NextResponse.next()` 统一走 `nextWithClientIp(request)`。这不是绕过限流——进程只经由不对外暴露端口的宿主可达，页面与服务端同机。
- `lib/auth/auth.ts`：`trustedOrigins` 增加 `http://localhost`、`http://localhost:*`、`http://127.0.0.1:*`。

### 4. 沙箱运行时（本轮新增）

问题：函数块永远 `Running`，日志 `Cannot find module 'isolated-vm'`。worker 是独立 `node` 子进程，`isolated-vm` 又是 `serverExternalPackages`（webpack 不打包），而**没有任何 import 引用它**——standalone 的文件追踪器看不到，`.next/standalone/node_modules` 里就没有它。

做法（四步，全部可复现）：

1. `scripts/vendor-isolated-vm.mjs`（`bun run vendor:isolated-vm`）：把 addon 的运行时文件与 `node-gyp-build` 复制成 `vendor/isolated-vm/node_modules/{isolated-vm,node-gyp-build}`，写 `RUNTIME.json` 记录版本与 12 个预编译 ABI。复制用 `dereference: true`——bun 装出来的是指向 `.bun/…` 的软链，复制软链进包就是死链。
2. `vendor/**` 本来就在 `outputFileTracingIncludes` 里（三个运行时都靠它），新目录自动进包，`next.config.ts` 不用加一行。
3. `lib/dopame/isolated-vm.ts`：启动时解包到 `<数据目录>/vendor/isolated-vm/`，`RUNTIME.json` 当版本戳，只删自己那两个目录。
4. `lib/execution/isolated-vm.ts` 的 `buildWorkerEnv()` 把 `DOPAME_IVM_NODE_PATH` 作为 `NODE_PATH` 转发给 worker；`isolated-vm.test.ts` 的 env 白名单用例同步。

上游执行器的路径解析逻辑一行没动；没有这套解包的 `next dev` 里该变量为空，行为与上游完全一致。

### 5. 离线模型

`providers/default-model.ts` 的默认模型改为读 `NEXT_PUBLIC_DEFAULT_BLOCK_MODEL`，构建期设为 `vllm/generic`。`blocks/utils.ts` 的 `shouldRequireApiKeyForModel` 对 `vllm/`、`ollama/`、`litellm/` 前缀返回 false，于是 Agent 块既不显示也不校验 API Key。

`lib/dopame/mock-llm.ts` 是一个 OpenAI 兼容的本地端点（实现了 `/v1/models`），在没有 `ACDE_APP_DATA/llm.json` 时启用。它**不是语言模型**。

### 6. 上传目录

`lib/uploads/core/setup.server.ts` 的 `UPLOAD_ROOT` 改为 `ACDE_APP_DATA/uploads`，否则只读程序目录下建目录会 EROFS。

### 7. 数据层

`packages/db` 的迁移在启动时由 `lib/dopame/migrate.ts` 驱动：
- `MIGRATION_LOCK_KEY='4961002270'`、`DDL_LOCK_TIMEOUT='5s'`、重试预算 20 分钟、`LOCK_NOT_AVAILABLE='55P03'`；
- 陈旧锁判定用"owner 进程是否活着 + 最大年龄 30 分钟"，而不是固定的 120 秒——否则长迁移会被第二个窗口抢锁；
- 491 个 drizzle 迁移 + 37 个脚本迁移，冷启动 44 秒，212 张表。

---

## 四、没改的部分（也很重要）

- blocks 目录、执行器语义、Agent/Chat 的提示词与工具循环；
- Better Auth 的认证流程本身（只补了 origin 与 IP）；
- 前端 UI、路由结构、工作流状态机；
- 许可证与上游版权声明。

这样上游发新版时，改动面收敛在 `lib/dopame/`、`app/api/realtime/`、`proxy.ts`、`providers/default-model.ts`、`lib/auth/auth.ts`、`lib/uploads/core/setup.server.ts`、`next.config.ts`、`acde.config.jsonc` 这几处。