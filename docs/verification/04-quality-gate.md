# 质量门禁

三道闸，全部可在无网络、无数据库的机器上跑，任何一道红了就不该提交。

| 闸 | 命令 | 挡住什么 |
|---|---|---|
| 分层 | `node scripts/check-layering.mjs` | 适配层反过来依赖产品代码；写死某台机器的路径 |
| 类型 | `bun run type-check`（`tsc --noEmit`） | 类型错误，含 `next build` 不检查的那部分 |
| 回归 | `bun run test:dopame`（`vitest run lib/dopame`） | `next-cache.ts` 的幂等性与缓存搬迁被改坏 |

一起跑：`bun run gate`。

---

## 为什么是这三道

**分层**是这次迁移唯一真正的技术资产：`lib/dopame/` 是 Dopame 与上游之间唯一的那层膜，上游 `upstream` 钉在 v0.9.76，未来要跟版本就得靠这层膜薄且单向。规则只有两条，都能机器判定：

1. `lib/dopame/*.ts`（不含测试）只能 import Node 内建、`next/server`、`postgres`、`drizzle-orm`、`@sim/*` 和相对路径。出现 `@/lib/...`、`@/components/...` 就是平台层伸手进了产品代码。
2. 不许出现 `/root/`、`/mnt/<盘>/`、`/home/<某人>/`、`C:\` 这类路径字面量。迁移过程中为了排查写死过，留着就是下一次构建失败。

**类型**：`next build` 会检查它编译到的文件，但 `scripts/`、部分测试和只在 Node 侧跑的模块不一定被走到。单独跑 `tsc --noEmit` 是全量的。

**回归**：`lib/dopame/next-cache.test.ts` 四个用例覆盖缓存重定向的四种真实状态——真目录要搬迁、第二次启动不动、链接指向别处要接管、目录还不存在要直接建。这四种都在临时目录里跑，不需要 Postgres、不需要网络。

顺带修好的是**整个 `bun run test` 跑不起来**：`vitest.config.ts` 从 `../../vitest.shared` 导入共享配置，那是 monorepo 布局的路径，扁平化之后这里没有上两级。把上游那份 `vitest.shared.ts` 放到仓库根、连同 `@sim/db`、`@sim/logger` 两个别名一起改成本地路径之后，`vitest run` 恢复正常。

`lib/execution/isolated-vm.test.ts` 里的 `ALLOWED_WORKER_ENV_KEYS` 断言仍在（沙箱 worker 的环境变量是白名单，多放一个键就是安全事故，功能上却看不出来）；这轮加 `NODE_PATH` 时正是靠它确认只多了这一个键。

---

## 本轮实测

```
$ node scripts/check-layering.mjs
Layering gate passed (13 files in lib/dopame/).

$ /root/vendor/node/bin/node ./node_modules/typescript/bin/tsc --noEmit -p tsconfig.json
（无输出，退出码 0）

$ bunx vitest run lib/dopame/next-cache.test.ts
✓ lib/dopame/next-cache.test.ts (4 tests) 43ms
Test Files  1 passed (1) / Tests  4 passed (4)
```

`lint`：上游的 `bun run lint:check` 走 Biome，但 monorepo 扁平化后根目录没有 `biome.json`，跑起来会按默认规则扫全仓、报出大量上游既有格式问题。所以门禁里**没有**放 lint——把上游代码重新格式化会毁掉与 `upstream` 的 diff，得不偿失。新写的文件（`lib/dopame/next-cache.ts`、`scripts/check-layering.mjs`、`scripts/vendor-isolated-vm.mjs`）按仓库现有风格手写，缩进、引号、注释密度与相邻文件一致。

---

## 还没做的

- **`acdev test` 的 e2e 试过了，对这个项目不实用**。`acdev test` 每个测试都在自己的目录里重新 build 一遍项目（`~/.cache/acdev/dev/<hash>/test`），而这个项目的 production build 要 27 分钟，测试默认 60 秒、拉到 420 秒也还在 `Creating an optimized production build` 里，必然超时。写过一版 `e2e/first-run.e2e.ts`（断言首屏出现邮箱/密码输入），跑出来是 `1 failed`，随即删除，没有留在树里。能跑的等价物是 `docs/verification/05-reproduce.md` 加 `scripts/verification/*.js`：它们作用在已构建的包上，每一步都有截图和数字。
- `lib/dopame/` 里其余模块（`vendor.ts` 的解包、`isolated-vm.ts` 的版本戳、`services.ts` 的健康检查）还没有单元测试。`next-cache.ts` 先做了，因为它的分支最容易被"顺手简化"改坏。
- 依赖方向只查了 `lib/dopame/`。`app/api/realtime/`、`proxy.ts` 也是迁移新增的，同样值得纳入扫描，规则是"只能依赖 `lib/dopame/`，不能反向"。