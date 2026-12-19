import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * 主人身份解析与「主人私聊」判定。
 *
 * 只做两件事：
 *   1. 从 B站 配置的 `owner.mid` + surfchannel 的 `alignments.json` 映射出主人的
 *      QQ 号与 B站 mid（对齐表只存映射，不存对话）；
 *   2. 判断一条频道事实是不是「主人在私聊里说的」。
 *
 * 这里不做语义判断：`kind === 'private'` 与发送者 ID 都是协议/配置事实。
 * 唤醒动作归心流（心跳在 `index.js` 里调这里），渠道仍然只落盘。
 *
 * @module dsh-heartflow/world/owner
 */

const ID = /^\d{4,15}$/

function readJson(file) {
  try {
    if (!existsSync(file)) return null
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

const idOf = value => {
  const text = String(value ?? '').trim()
  return ID.test(text) ? text : ''
}

/**
 * 解析主人身份。
 *
 * 优先级：
 *   · B站：`SURFCORE_BILI_CONFIG` 指向的配置，默认 `$DSH_HOME/surfcore/bili.config.json`
 *     里的 `owner.mid` / `owner.name`；
 *   · QQ：`$SURFCHANNEL_DIR/alignments.json`（默认 `$DSH_HOME/surfchannel/alignments.json`）
 *     里 `identities.bili.id === owner.mid` 的那条对齐记录的 `identities.qq.id`。
 *
 * 两样都拿不到时返回 `available:false`，由调用方记录原因；**不猜**谁是主人。
 *
 * @param {{home?: string, env?: NodeJS.ProcessEnv}} [options]
 * @returns {{available: boolean, name: string, qqId: string, biliMid: string, label: string,
 *   sources: {biliConfig: string, alignFile: string}, reason: string}}
 */
export function readOwnerIdentity({ home = process.env.DSH_HOME, env = process.env } = {}) {
  const base = typeof home === 'string' && home !== '' ? home : ''
  const surfchannelDir = env.SURFCHANNEL_DIR || (base !== '' ? join(base, 'surfchannel') : '')
  const biliConfigFile = env.SURFCORE_BILI_CONFIG || (base !== '' ? join(base, 'surfcore', 'bili.config.json') : '')
  const alignFile = surfchannelDir !== '' ? join(surfchannelDir, 'alignments.json') : ''
  const empty = {
    available: false,
    name: '主人',
    qqId: '',
    biliMid: '',
    label: '',
    sources: { biliConfig: biliConfigFile, alignFile },
    reason: '',
  }
  if (base === '') return { ...empty, reason: 'DSH_HOME 未设置' }

  const bili = readJson(biliConfigFile) ?? {}
  const owner = bili.owner ?? {}
  const biliMid = idOf(owner.mid)
  const name = String(owner.name ?? '').trim() || '主人'

  const align = readJson(alignFile) ?? {}
  const links = Array.isArray(align.links) ? align.links : []
  const link = biliMid === '' ? undefined : links.find(item => idOf(item?.identities?.bili?.id) === biliMid)
  const qqId = idOf(link?.identities?.qq?.id)
  const label = String(link?.label ?? '').trim()

  if (biliMid === '' && qqId === '') {
    return { ...empty, name, reason: 'B站配置里没有 owner.mid，对齐表里也没有可用的主人 QQ↔B站 映射' }
  }
  return {
    available: true,
    name,
    qqId,
    biliMid,
    label,
    sources: { biliConfig: biliConfigFile, alignFile },
    reason: qqId === '' ? '只有 B站 主人 mid；QQ 侧还没有对齐记录' : '',
  }
}

/** 是不是一条私聊事实（协议字段，不读正文）。 */
export function isPrivateFact(fact) {
  if (!fact || typeof fact !== 'object') return false
  const kind = String(fact.kind ?? '')
  const room = String(fact.room ?? '')
  return kind === 'private' || /^private:\d{4,15}$/.test(room)
}

function roomTarget(fact) {
  const room = String(fact?.room ?? '')
  const match = /^private:(\d{4,15})$/.exec(room)
  return match ? match[1] : ''
}

/**
 * 一条事实是不是主人本人在私聊里说的。
 *
 * QQ 按 `senderId` 或 `private:<qq>` 房间键对；B站按 `senderId`（mid）或
 * `private:<mid>` 房间键对。两者都只认对齐表/配置里已有的 ID。
 *
 * @param {object} fact 频道日志记录。
 * @param {object} owner {@link readOwnerIdentity} 的返回值。
 * @returns {boolean}
 */
export function isOwnerPrivateFact(fact, owner) {
  if (!owner?.available || !isPrivateFact(fact)) return false
  const platform = String(fact.platform ?? 'qq').toLowerCase()
  const sender = idOf(fact.senderId)
  const roomId = roomTarget(fact)
  if (platform === 'qq') {
    return owner.qqId !== '' && (sender === owner.qqId || roomId === owner.qqId)
  }
  if (platform === 'bili') {
    return owner.biliMid !== '' && (sender === owner.biliMid || roomId === owner.biliMid)
  }
  return false
}

/** 从一批新事实里挑出主人私聊；顺序保持频道给的 `recvAt` 升序。 */
export function ownerPrivateFacts(facts, owner) {
  if (!Array.isArray(facts)) return []
  return facts.filter(fact => isOwnerPrivateFact(fact, owner))
}
