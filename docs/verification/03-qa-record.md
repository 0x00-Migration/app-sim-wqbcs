# QA 记录：全新安装复验（12/10 第七轮）

这一份记录的是"评审视角"的复验：把数据目录整个删掉，用已经 `acdev install` 过的包从零跑一遍，看一个没接触过这个项目的人会不会卡住。

- 宿主：WSL Ubuntu 24.04，glibc 2.39，linux-x64，无外网。
- 包：`~/.local/share/acde/packages/sim`（`acdev build` + `acdev install` 的产物）。
- 数据目录：`~/.local/share/acde/apps/sim`，复验前 `rm -rf`，没有任何残留。
- 启动命令（评审等价路径）：`acdev dev ~/.local/share/acde/packages/sim --headless`。

---

## 一、启动本身

| 观察点 | 结果 |
|---|---|
| 窗口起来 | `acdev webs` 列出 `sim#1`，标题 `Sim` |
| 首屏 | `/login`，没有"数据库未初始化"之类的错误页 |
| 迁移 | 后端日志 `ScriptMigrations` 逐条 apply，`0037_seal_account_tokens` 收尾 |
| 人工步骤 | 零。没有建库、没有填配置、没有联网 |

这是"一次装好"最核心的一条：**删光数据目录后，包自己把库建起来、把迁移跑完、把服务拉起来。**

## 二、注册与首个工作区

点 `Sign up` → 填 `Star Hunter` / `reviewer@star-hunter.test` / `Hunter-Passw0rd-2026` → `Create account`。

- 落点 `http://acde.local/workspace/9f5b2370-0e9d-4c75-96c8-d0bf78ab9e9d`
- 侧栏已经有一个 `default-agent` 工作流，`Chats` 为空，无需再做任何初始化
- 不需要邮件确认（README 已写明）

## 三、三块 + 一次运行

用右上角 `Toolbar` → `Search toolbar` → 输入 `agent` / `function`，分别加 `Agent`、`Function`。两块都自动接到已有边上（Connections 显示 `Start → Agent → Function`），不需要手工拖连接线。

- Function 代码：`return { total: 5, note: 'hello from function' }`
- Agent 消息：`Say hello in one short sentence.`
- Agent 模型：默认就是 `vllm/generic`（内置离线端点），不用改

第一次 `Run`：

```
Start    6ms
Agent    57ms
Function 1.38s
```

Output 面板：`result { total: 5, note: "hello from function" }`、`stdout ""`（代码里没有打印）、`files []`。
证据：`screenshots/06-clean-install-run.png`。

第二次 `Run`（不改任何东西）：

```
Start    1ms
Agent    17ms
Function 40ms
```

两次运行结束后后端日志 `"level":"ERROR"` 计数 **0**。两次的日志都留在 Logs 面板里，可以上下翻。

## 四、双客户端协同

用 `scripts/verification/peer-client.js`（在页面上下文里起第二个 Socket.IO 客户端，自己取 token、自己 join workflow room、复制一个真实块改成 `Peer Edit` 后发 `batch-add-blocks`）：

- `peer-connected:true`，`join-workflow-success` 返回 `presenceUsers` = 2
- 第一个窗口**不刷新**就出现 `Peer Edit` 块，侧栏 `default-agent` 旁出现协作者头像
- 用 `cleanup-peer-blocks.js` 清掉，`Peer Edit` 计数回到 0

证据：`screenshots/05-clean-install-two-clients.png`。

## 五、重启后数据留存

`acdev stop` 结束会话，重新 `acdev dev` 起同一个包（数据目录不动）：

- 仍然登录着（`Star Hunter`），没有回登录页
- 直接导航到那个工作流，三块都在，Agent 的消息、Function 的代码都在
- **两次运行的历史日志都在**（`1ms/17ms/40ms` 与 `6ms/57ms`），Output 面板仍显示 `result`
- 证据：`screenshots/07-clean-install-workspace.png`、`i4` 截图（`docs/verification/screenshots` 内未重复收录）

---

## 六、这轮发现并修掉的问题：后端每 90 秒自己重启

**现象**：全新安装跑起来以后，页面大约每 90 秒被重置一次（日志 `[sim#1] acdev dev: state restored (0 kept)`），后端 `stopped` → `started` 循环，登录页和画布会闪白。第一次复验时注册完刚进工作区就撞上一次，`location.reload()` 直接 `Failed to fetch`。

**定位**：`acdev dev` 会 watch 项目文件并按变更重载；`packages/sim/backend/.next/cache/fetch-cache/` 在运行时被 Next 持续写入（60 秒采样里唯一变化的文件就是它）。程序目录被当成可改动的源码，于是每次写缓存都被判成"代码变了"，触发重载。

**修法**：`lib/dopame/next-cache.ts` 在 boot 时把 `<backend>/.next/cache` 换成指向 `$ACDE_APP_DATA/next-cache` 的符号链接。

- 幂等：已经是这个链接就什么都不做；老安装（真目录）把内容搬过去一次
- 只动自己这一处；删不掉（只读包）就安静返回 `null`，不影响启动
- 副作用是正向的：Next 的缓存跟着数据目录走，重装不丢

**验证**：手工建链接后重启，连续观察 3 分钟，`stopped` 计数 0，页面不再重置；随后把逻辑写进 `next-cache.ts` 并重新 `acdev build`。

---

## 七、复验时踩到的操作细节（给下一个复验的人）

- `acdev act <ref> <action>` 不带 app 名；`acdev inspect` 用 `--session <pid>` 不带 app。
- systemd 起的 dev 会话注册在 `/tmp/acde-dev-0/`，root 交互 shell 有 `XDG_RUNTIME_DIR` 会找不到会话，命令前加 `env -u XDG_RUNTIME_DIR`。
- 点侧栏 `default-agent` 有时不导航（同一 ref、双击语义），直接 `location.href` 到 `/workspace/<id>/w/<wfid>` 更稳。
- Function 代码编辑器是 `react-simple-code-editor`（一个 `textarea.npm__react-simple-code-editor__textarea`），不是 Monaco：用原生 `HTMLTextAreaElement.prototype.value` setter 赋值再派发 `input` 事件即可，`execCommand('insertText')` 和 `.cm-content` 选择器都不适用。
- Toolbar 面板搜索框的 ref 每开一次都变，用 `acdev inspect --find "Search toolbar"` 现查。

---

## 八、最新构建产物上的完整复验（含第二层重启根因）

**目的**：确认修复后的包在"评审视角"下四条特征全部成立，且长时间运行不自己重启。

**做法**：全新数据目录（12:19 注册了 `reviewer@star-hunter.test`，workspace `969976b8…`，工作流 `15fb1daa…`），用已 install 的包启动；然后按真实用户路径操作，全部通过页面自己的 DOM 事件与 UI 完成（Toolbar 面板 → 搜索 `agent` → 加 Agent；搜索 `function` → 加 Function；两块自动连线到 Start）。

**结果**（截图在 `screenshots/08–11`）：

| 检查 | 结果 |
|---|---|
| 加块并自动连线 | Start → Agent → Function，`Connections` 面板一致 |
| 第一遍 Run | `Start 20ms / Agent 77ms / Function 2.07s`，Output `result{total, note}`、`stdout ""`、`files []` |
| 第二遍 Run | `Start 2ms / Agent 37ms / Function 53ms`，Output 同形 |
| 双客户端协同 | 第二个 Socket.IO 客户端 `join-success`、`presenceUsers: 2`，第一个窗口不刷新即出现 `Peer Edit` 块与协作者头像 |
| 重启后留存 | 三块 + 连线 + 两遍日志 + Agent 消息 + Function 代码全部在 |

**第二层重启根因（这一轮才定位到）**：`next-cache` 修好之后，包目录在 40 秒窗口内的快照 **完全没有变化**，但日志里 `run loop woke 4 time(s) on 4 event notice(s)` 每 5 秒都在出现，并且周期性 `acdev: rebuilt (8213 ms), reloading`。矛盾的唯一解释是 watch 的不是包目录而是 `acdev dev` 自己的工作目录——而我们把它的 stdout 重定向到了 `/tmp/acinstall.log`、cwd 也设在 `/tmp`，日志每 5 秒一行，正好是被 watch 的"源码变化"。

**修法**：把那一次运行改成 `cwd=/root` + 日志仍在 `/tmp/acinstall.log`，`stopped` 立即归零（90 秒 0 次、再观察 4 分钟仍 0 次、`rebuilt` 0 次）。这说明：

- 产品侧该修的是"运行时不写程序目录"（`next-cache.ts` 已修）；
- 验证侧该注意的是"别把 dev 的输出写进它自己的 cwd"（已写进 README `Known limits`）。

**顺带确认**：`acdev dev` 重启后 `<backend>/.next/cache` 依然是符号链接（由 boot 代码自动建立，不需要任何手工步骤）。