# 你的项目：sim（Claim id `sim`）

来源：https://0x00.community/events/star-hunter/projects/ （列表第 8 项）

| 项 | 值 |
|---|---|
| 名称 | Sim（AI agent workflows） |
| 上游 | https://github.com/simstudioai/sim |
| 许可证 | **Apache-2.0**（*勘误：此前口述为 MIT，以官网卡片为准*） |
| Star | 30,249 |
| 档位 | **A · 30 分** |
| 难度评分 | shape 1 + data 0 + programs 2 + processes 2 + page 0 + interface 0 + rework 0 + size 3 = **8** |

## 后端包含什么

工作流画布、执行器、实时协同编辑、把工作流发布成 API。

## 随包发布

- PostgreSQL（带 **pgvector** 扩展）
- Redis

## 评审需要联网

- agent 需要模型 API；离线时要用"说 OpenAI 协议"的本地 mock。

## 核心功能（4 条，必须全部可用）

1. 注册并登录。
2. 连接一个 trigger（触发器）+ 一个 agent + 一个 function 块。
3. 运行它，并看到每一步的输出。
4. 两个窗口同时协作编辑同一张画布。

## 官方迁移要点

- 把 **Next.js 应用与 socket server 合并成一个 App**启动（一个进程组）。
- 随包发布 PostgreSQL（含 pgvector）与 Redis，由后端拉起，走 AF_UNIX socket 通信。
- 注意 `size 3`（代码量 600k 行以上）与 `processes 2`（多进程 + 多窗口协同编辑 CRDT/OT）：这两项是分数的主要来源，也是工作量的主要来源。

## 与别人并列的风险

同一项目最多 3 人认领；迁移奖在多人达 Fine 时只给分最高者，同分给先完成者 → **交付速度本身是竞争力**。

## 实施取舍（在剩余时间内）

1. 先保"四条核心功能全通 + 一次装好 + 数据留存 + 连跑两遍不崩 + README 诚实"——这四项决定有没有分。
2. 加分项（+10 操作 / +15 调用 / +5×N 新功能）全部延后，除非基础四项已稳。
3. Apache-2.0 要求标注修改（保留 LICENSE、NOTICE，注明 changed files）→ README 的 Changes 段正好满足。