/**
 * 频道事实 → 世界条目。
 *
 * 这是唯一需要关心「频道字段怎么落到池子里」的地方，所以单独成模块、单独可测。
 * 三件事必须做对，每一件做错都会让模型看到一句不真实的话：
 *
 * 1. **`at` 用协议时刻，不是落盘时刻。**
 *    `pool.render()` 会写「（3 分钟前）」，它用的是条目的 `at`。若这里填 `recvAt`
 *    （落盘时刻），断线补收的一批旧消息会被渲染成「刚刚」——模型会以为有人在
 *    此刻说话，而实际上那是一个小时前的事。`world/entry.mjs` 的铁律是
 *    「`at` 是观测时刻，不是写入时刻」，这里必须照做。
 *
 * 2. **`kind` 恒为 `observe`，绝不编 `infer`。**
 *    频道只能看到「某人在某处说了这句话」。把「他是不是在问我」写成 `infer`
 *    就是替模型做了推断（违反 D1），而那正是 surfcore 的 `isDirectedAtAi` 被删掉的理由。
 *
 * 3. **`who` 必须标注来源（D6）。**
 *    池子渲染群聊条目的分支靠 `who.room` / `who.senderName` 判定。少了它们，
 *    一条群消息会退化成「【眼前】某人说：…」，模型分不清那是眼前看到的还是群里说的。
 *
 * @module dsh-heartflow/world/channel
 */

import { worldEntry } from './entry.mjs';

/** 频道名。世界池里据此区分来源，与 `surfchannel` 的 `SOURCE` 保持一致。 */
export const CHANNEL_SOURCE = 'surfchannel';

/**
 * 一条频道事实 → 一条世界条目。
 *
 * 正文为空、房间缺失等形状问题交给 `worldEntry` 抛错：**归一是有损的，拒绝是无损的**。
 * 调用方按「单条坏不拖垮整拍」处理（见 `index.js` 的 `run`）。
 *
 * @param {object} fact `surfchannel` 的 `rooms/*.jsonl` 记录。
 * @returns {object} 可直接交给 `pool.append` 的条目。
 * @throws {import('./entry.mjs').WorldEntryError} 形状不合法时。
 */
export function entryFromFact(fact) {
  const room = String(fact?.room ?? '');
  /* id 要稳定：同一条消息被召回两次（比如游标推进失败后重取）不该在池子里变成两条。 */
  const messageId = String(fact?.messageId ?? '');
  const id = `${CHANNEL_SOURCE}:${room}:${messageId !== '' ? messageId : String(fact?.recvAt ?? '')}`;

  const who = {
    platform: String(fact?.platform ?? 'qq'),
    kind: String(fact?.kind ?? ''),
    room,
    senderName: String(fact?.senderName ?? fact?.senderId ?? ''),
  };

  return worldEntry({
    id,
    source: CHANNEL_SOURCE,
    /* 协议时刻；缺失时退回落盘时刻——那是「不知道什么时候说的」，要好过当成现在。 */
    at: Number.isFinite(fact?.at) ? fact.at : fact?.recvAt,
    kind: 'observe',
    text: String(fact?.text ?? ''),
    who,
    atMe: fact?.atMe === true,
  });
}

/**
 * 把频道里 `since` 之后到了的事实搬进世界池，并算出新游标。
 *
 * 单独成函数的理由是它有三条容易写错、且写错就静默丢消息的规则：
 *
 * 1. **一条都没取到时不许推游标。** 推了就会在下一拍打开一个空洞——
 *    那段时间里到达的消息永远不会被任何人看到。
 * 2. **`more: true` 时游标只推到最后一条。** 推到 `until` 就是丢掉还没取完的部分。
 * 3. **游标只增不退。** 用一个乱序/异常的返回值把游标拉回去，会造成整段重放；
 *    而 append-only 的池子虽然按 id 幂等，白花的读盘与日志噪音仍然是错。
 *
 * 单条事实形状不合法（空正文之类）不拖垮整拍：记进 `skipped` 继续搬后面的，
 * 因为「一条坏消息」和「这一拍不能决策」是两件事。
 *
 * @param {object} options
 * @param {object|undefined} options.log `surfchannelLog` 服务；缺失时返回原游标。
 * @param {object} options.pool 世界池。
 * @param {number} options.since 当前游标。
 * @param {number} options.at 当前时刻。
 * @param {number} [options.limit] 单拍最多取多少条。
 * @returns {{cursor: number, added: number, skipped: number, more: boolean, facts: object[]}}
 */
export function recallIntoPool({ log, pool, since, at, limit = 200 } = {}) {
  const cursor = Number.isFinite(since) && since > 0 ? since : 0;
  const empty = { cursor, added: 0, skipped: 0, more: false, facts: [] };
  if (!log || typeof log.factsSince !== 'function') return empty;

  let window
  try {
    window = log.factsSince(cursor, { limit })
  } catch {
    /* 频道读不出来不是这一拍的错：照常决策（世界快照里没有新东西）。 */
    return empty
  }
  const facts = Array.isArray(window?.facts) ? window.facts : [];
  if (facts.length === 0) return empty

  let added = 0
  let skipped = 0
  for (const fact of facts) {
    try {
      pool.append(entryFromFact(fact))
      added += 1
    } catch {
      skipped += 1
    }
  }

  /* 只推到最后一条真实读到的记录；`Math.max` 保证只增不退。 */
  const lastRecvAt = Number(facts[facts.length - 1]?.recvAt)
  const next = Number.isFinite(lastRecvAt) ? Math.max(cursor, lastRecvAt) : cursor
  return { cursor: next, added, skipped, more: window?.more === true, facts };
}
