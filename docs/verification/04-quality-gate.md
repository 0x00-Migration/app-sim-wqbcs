# 质量门禁

三道闸，全部可在无网络、无数据库的机器上跑，任何一道红了就不该提交。

| 闸 | 命令 | 挡住什么 |
|---|---|---|
| 分层 | `node scripts/check-layering.mjs` | 适配层反过来依赖产品代码；写死某台机器的路径 |
| 类型 | `bun run type-check`（`tsc --noEmit`） | 类型错误，含 `next build` 不检查的那部分 |
| 回归 | `bunx vitest run lib/execution/isolated-vm.test.ts` | 沙箱 worker 的环境变量白名单被放宽 |

一起跑：`bun run gate`。

---

## 为什么是这三道

**分层**是这次迁移唯一真正的技术资产：`lib/dopame/` 是 Dopame 与上游之间唯一的那层膜，上游 `upstream` 钉在 v0.9.76，未来要跟版本就得靠这层膜薄且单向。规则只有两条，都能机器判定：

1. `lib/dopame/*.ts`（不含测试）只能 import Node 内建、`next/server`、`postgres`、`drizzle-orm`、`@sim/*` 和相对路径。出现 `@/lib/...`、`@/components/...` 就是平台层伸手进了产品代码。
2. 不许出现 `/root/`、`/mnt/<盘>/`、`/home/<某人>/`、`C:\` 这类路径字面量。迁移过程中为了排查写死过，留着就是下一次构建失败。

**类型**：`next build` 会检查它编译到的文件，但 `scripts/`、部分测试和只在 Node 侧跑的模块不一定被走到。单独跑 `tsc --noEmit` 是全量的。

**回归**：`lib/execution/isolated-vm.test.ts` 里有一个 `ALLOWED_WORKER_ENV_KEYS` 断言。沙箱 worker 的环境变量是白名单机制，多放一个键（比如顺手把 `DATABASE_URL` 透进去）就是安全事故，但功能上完全看不出来。这轮加 `NODE_PATH` 时正是靠这个用例确认只多了这一个键。

---

## 本轮实测

```
$ node scripts/check-layering.mjs
Layering gate passed (13 files in lib/dopame/).

$ /root/vendor/node/bin/node ./node_modules/typescript/bin/tsc --noEmit -p tsconfig.json
（无输出，退出码 0）
```

`lint`：上游的 `bun run lint:check` 走 Biome，但 monorepo 扁平化后根目录没有 `biome.json`，跑起来会按默认规则扫全仓、报出大量上游既有格式问题。所以门禁里**没有**放 lint——把上游代码重新格式化会毁掉与 `upstream` 的 diff，得不偿失。新写的文件（`lib/dopame/next-cache.ts`、`scripts/check-layering.mjs`、`scripts/vendor-isolated-vm.mjs`）按仓库现有风格手写，缩进、引号、注释密度与相邻文件一致。

---

## 还没做的

- `lib/dopame/` 目前只有类型和静态约束，没有单元测试。值得补的是 `next-cache.ts` 的幂等性（真目录 → 链接 → 再跑一次不动）和 `isolated-vm.ts` 的版本戳失效逻辑，两者都能在临时目录里跑，不需要 Postgres。
- 依赖方向只查了 `lib/dopame/`。`app/api/realtime/`、`proxy.ts` 也是迁移新增的，同样值得纳入扫描，规则是"只能依赖 `lib/dopame/`，不能反向"。