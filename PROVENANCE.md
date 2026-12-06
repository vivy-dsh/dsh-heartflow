# 上游来源与许可记录

> 这个文件的存在理由是：**将来有人问「这些代码是哪来的」，答案必须在这里，而不是在聊天记录里。**
>
> 当前状态：**本仓没有复制任何上游源码行。** 下面的表格是「如果将来要 vendor，来源是什么」
> 的档案，不是「已经搬了这些文件」。每一节都写明是哪种情况。

## 1. 本仓代码的来源

`src/world/entry.mjs`、`src/world/ledger.mjs`、`src/world/pool.mjs`、`src/flow/decide.mjs`
全部为本仓新写，**零上游源码行**。

从 surfcore 借的只有**一个思想**：动作结果要区分「明确未执行」与「结果未知」
（`result: ok | failed | unknown`）。这条思想来自 `kernel/nexus/ring/index.js` 的
result / receipt 语义；我们采用了它的结论，没有搬它的实现——上游那套是长期目标状态机
（约 1,700 行），心流的契约是「一拍一次选择」，复杂目标交给普通 Agent 回合。
完整取舍见 `docs/heartflow/design.md` §8。

## 2. 上游快照（已核实的档案）

- 仓库：`https://github.com/vivy-dsh/surfcore`（本地子模块 `plugins/surfcore/`，**只读**）
- MIT 快照：`e0c591e9787d13a3d1d91a06fbfeac33f8839806`，提交时间 `2026-12-01T05:44:48+08:00`，
  标题 `Add clean SurfCore 0.8.10-pre-release.1 source`
- 换证提交：`6a1e87ef6743a899c3163f53be6a8100826a3b83`，`2026-12-01T06:27:15+08:00`，
  标题 `Clarify noncommercial license, DSH installation and release channels`

MIT 快照**早于**换证提交，这一点用 `git merge-base --is-ancestor e0c591e 6a1e87e` 验证过
（退出码 0）。MIT 不可撤销。

### 2.1 目标文件在两个快照之间逐字节相同

复核命令（在 `plugins/surfcore/` 下执行）：

```sh
for f in kernel/purpose/index.js kernel/attention/turn-guard.js kernel/closure/index.js \
         kernel/conversation/index.js kernel/conversation/summary.js kernel/senses/schema.js; do
  printf '%s  %s  %s\n' "$(git show e0c591e:$f | shasum -a 256 | cut -d' ' -f1)" \
                       "$(git show e0c591e:$f | wc -l | tr -d ' ')" "$f"
done
```

2026-12-07 实测结果（sha256 前 16 位 / 行数为准；下表是完整 sha256）：

| 文件 | 行数 | sha256 |
| --- | --- | --- |
| `kernel/purpose/index.js` | 221 | `3377aa3a91607475fb4be3faa6466c19be510a27b6235a681a8e1d4fe79e6d9d` |
| `kernel/attention/turn-guard.js` | 64 | `ab983432b4707957f6398c88876d423d850dc4e79fface1a988ef135b5341b95` |
| `kernel/closure/index.js` | 100 | `52cb17a5016a53efd0c113eb3872fcfdea6dc3076865aaafc89766b07990c867` |
| `kernel/conversation/index.js` | 200 | `d4ad149bdabc6c0897648abdb4e5bc08eb6edba0a1f1445aaab667cf60e034d8` |
| `kernel/conversation/summary.js` | 93 | `61fd5a8c47d9ba94a4d2701621fb41d04a6b6e282f12ece2c29361bcf82432ce` |
| `kernel/senses/schema.js` | 47 | `045469d0c1c48ada2338e12e3c49e5cb473f9d2d962c8e65e90a0402b106fe88` |

合计 **725 行**。（`docs/heartflow/design.md` v0.2 及其之前写的「约 800 行」是估计值；
以本表的 725 为准。同文件里 `kernel/purpose/index.js` 的「305 行」也是估计值，实测 **221 行**。）

### 2.2 LICENSE 的比较（一处需要更正的历史说法）

- 上游 `e0c591e:LICENSE` 的 sha256：`8a1bf35a46adba79049ab26d69b6b0f1e02c358e0a043f4aa7be533a2d82beef`（**13,085 字节，CRLF 换行**）
- 本仓 `plugins/memory/LICENSE` 的 sha256：`4f6e6af70a3c1cfc06ad3c9fe09abfb142d02d99abae28b0b22128b7a2d90e39`（**12,934 字节，LF 换行**）

两者**不是逐字节相同**。去掉换行符（`\r`）之后，151 行正文完全一致：

```sh
cd plugins/surfcore && git show e0c591e:LICENSE | tr -d '\r' > /tmp/a.txt
tr -d '\r' < plugins/memory/LICENSE > /tmp/b.txt   # 相对仓根
diff /tmp/a.txt /tmp/b.txt && echo identical        # → identical
```

结论：**同一份 MIT 正文（含同一段第三方组件说明），只有行尾风格不同。**
此前 `docs/heartflow/README.md` 与 `TODOLIST.md` 里「LICENSE 正文逐字相同」的说法
应理解为「正文文字相同、行尾不同」；本文件是这条事实的权威记录。

## 3. 将来若 vendor，要在这里追加什么

真要搬某段上游代码时，本文件必须增加一张表，每行一个文件：

| 字段 | 要求 |
| --- | --- |
| 上游路径 + 快照 sha | 精确到文件 |
| 落点路径 | 本仓里的路径 |
| 改动摘要 | 删掉了什么、为什么（尤其「删掉渠道相关内容」这类） |
| 是否要求保留版权声明 | MIT 要求保留 |

**并且**：所 vendor 的文件头部要保留原始版权声明，`LICENSE` 里追加对应归属。
在那之前，本仓的 `LICENSE` 只覆盖本仓自己写的代码。
