# dsh-heartflow（心流）

> 没有人给出下一条指令时，她仍有机会自己度过这一刻。

**当前状态：已可接线，默认关闭。** `index.js`（时钟 + 闸门 + 决策 + 分发）与
`cordis.patch.yml` 已就位，并已登记进 `componentPackages()`；跑过 `npm run setup` 才会进 profile。
`enabled: false` 时**连定时器都不建**——装上不等于会跳。

**它不是定时任务，是心跳。** 心跳就是它活着这件事本身（D14）：不借 `dsh-assistant` 的 30s 轮询、
不借 Superagent 的 2s 泵。别人的时钟（日程到期、外部事件）只能**从世界池进来**（D15），
等下拍她自己看到——这样全仓只有一个决定「该不该说话」的节拍源。
也**不走 Superagent Ticket**（D17）：Ticket 是 `worker-<id>` 一次性执行容器，而她是常驻的一个人。

设计正家在根仓的 [`docs/heartflow/design.md`](../../docs/heartflow/design.md)，
决策清单在同目录 `README.md`。本文件只说「这个包里现在有什么」。

## 现在有什么

| 模块 | 做什么 | 不做什么 |
| --- | --- | --- |
| [`src/world/entry.mjs`](src/world/entry.mjs) | 一条事实 → 一条合法世界条目（`kind` / `result` / `at` / `who` / `atMe`） | 不存、不渲染 |
| [`src/world/ledger.mjs`](src/world/ledger.mjs) | `acts.jsonl` 的尾部读、按 `id` 去重追加 | 不做「不重复执行」——那在调用方 |
| [`src/world/pool.mjs`](src/world/pool.mjs) | 世界池的追加 / TTL / 渲染（带预算） | 不做决策 |
| [`src/flow/prompt.mjs`](src/flow/prompt.mjs) | 题面措辞与预算：世界快照原样透传、候选表必含退路、超预算先砍历史 | 不注入人格（persona 走 `system`） |
| [`src/flow/decide.mjs`](src/flow/decide.mjs) | `parseDecisionReply`：一段文字 → 一个选择或一个明确的失败原因 | **不从自由文本猜动作** |
| [`src/flow/measure.mjs`](src/flow/measure.mjs) | 合法率分类、选择分布、阈值判定 | 不发请求（纯函数） |
| [`src/flow/gate.mjs`](src/flow/gate.mjs) | 免费闸门：安静时段 / 日上限 / 退避 / 忙闲 | **不读世界、不读人格、不猜意图** |
| [`src/flow/state.mjs`](src/flow/state.mjs) | 今日计数、连续 idle、失败分账 | 不碰定时器、不碰模型 |
| [`index.js`](index.js) | 装配：时钟 + 闸门 + 决策 + 分发 | 不写 systemPrompt（D4） |

九个模块都是零第三方依赖、零网络、`fs` 与时钟可注入。

## 三条不该被简化掉的规矩

1. **失败不伪装成 `idle`。** `idle` 是「我选择安静地过这一刻」，解析失败是「没有决定」。
   混成一种，统计上会看到「她很爱休息」，实际是她根本没被听到。
2. **`result: unknown` 必须保留。** 「发了不知道成不成」和「没发」是两件事。
3. **渠道名是开放字符串。** `source` / `channel` / `who.platform` 都不加枚举——
   加一个枚举就会把下一个渠道挡在门外。判例是 surfcore
   `kernel/conversation/index.js:11`「铁律：本文件不认识任何渠道名」。

## 测试

测试在**根仓**的 `tests/heartflow-*.test.mjs`（沿用 `dsh-daily` 的判例：插件自己没有
`tests/` 时，测试放根仓才能进 `npm test`）。

```sh
node --test tests/heartflow-*.test.mjs   # 155 个用例
npm test                                 # 全量
```

测量（需要真实模型，不进 `npm test`）：

```sh
node plugins/dsh-heartflow/scripts/measure-decision.mjs --reps 3 --out /tmp/runs.json
```

## 还没有的东西

- **真实跑起来** —— 代码就位，但 `npm run setup` 还没跑，profile 里看不到它
- §2.1 的参数表（60s 起、退避 3 拍进档、日上限 96）**全部是设计值，一条都没经过真实运行**
- `turn-guard` / `conversation` / `purpose` 的数据结构 —— 没有消费者之前不搬
- `free_turn` 的真机投递（逻辑有，未在真宿主里验过）
- 长会话压缩（D8 让 `idle` 不进会话已大幅降噪，但仍需专门策略）
- ~~真实模型的 JSON 合法率~~ —— **已测（2026-12-07）：45/45 合法、p95 3.1s**，见根仓
  [`docs/heartflow/measurement.md`](../../docs/heartflow/measurement.md)

## 许可

本仓代码 MIT（见 [`LICENSE`](LICENSE)）。上游来源与已核实的快照事实见
[`PROVENANCE.md`](PROVENANCE.md)——**本仓目前没有复制任何上游源码行**。
