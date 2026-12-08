import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { nativeTurn } from '../native.mjs'
import { openGroupHost } from './host.mjs'
import { claudeInput, claudeTranscript } from './native.mjs'
import { nativeMembers, rosterFor } from './state.mjs'

// 零模型：注入适配器、静态转录样本和缺配置路径，不启动 Claude Code。

test('roster defaults to the original pair and can name Claude for a new sample', () => {
  assert.deepEqual(rosterFor().map(member => member.member_id), nativeMembers.map(member => member.member_id))
  assert.deepEqual(rosterFor('mem_shenbai, mem_claude').map(member => member.platform), ['dsh', 'claude'])
  assert.throws(() => rosterFor('mem_shenbai,mem_unknown'), /Unknown group member/)
  assert.throws(() => rosterFor(','), /Unknown group member/)
})

test('a group created with Claude routes audience and mentions to its own roster', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'ah01-claude-group-'))
  const turns = []
  const adapter = async ({ memberId, sessionRef, purpose, prompt }) => {
    const session = sessionRef ?? 'session-' + memberId
    turns.push({ memberId, purpose, prompt })
    return { session, received: true, terminal: true, evidence: { event: 'injected_test' },
      text: purpose === 'probe' ? 'READY' : memberId === 'mem_claude' ? 'Claude 接话' : '深白接话' }
  }
  const options = { directory, token: 'claude-roster-key', adapter, dataMode: 'injected_test',
    roster: rosterFor('mem_shenbai,mem_claude') }
  let host = await openGroupHost(options)
  t.after(async () => {
    await host.close()
    rmSync(directory, { recursive: true, force: true })
  })
  const call = async (path = '', body) => {
    const response = await fetch(host.url + '/api/v1/public-group' + path, {
      method: body ? 'POST' : 'GET',
      headers: { authorization: 'Bearer ' + options.token, 'content-type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    })
    return { status: response.status, data: await response.json() }
  }
  const natives = (await call()).data.members.filter(member => member.kind === 'native_agent')
  assert.deepEqual(natives.map(member => member.member_id), ['mem_shenbai', 'mem_claude'])
  assert.equal(natives[1].native_binding.platform, 'claude')
  for (const member of natives) assert.equal((await call('/lab/probe', { member_id: member.member_id })).status, 200)
  assert.equal((await call()).data.available_native_count, 2)

  assert.equal((await call('/messages', { client_request_id: 'not-member', body: '点名不在群里的成员',
    mentioned_member_ids: ['mem_bizai'] })).status, 400)
  const sent = await call('/messages', { client_request_id: 'claude-1', body: '请 Claude 先说', mentioned_member_ids: ['mem_claude'] })
  assert.equal(sent.status, 201)
  assert.deepEqual(sent.data.message.audience.visible_member_ids, ['mem_jia', 'mem_shenbai', 'mem_claude'])

  for (let i = 0; i < 50 && turns.filter(turn => turn.purpose === 'chat').length < 2; i++) await new Promise(r => setTimeout(r, 20))
  assert.deepEqual(turns.filter(turn => turn.purpose === 'chat').map(turn => turn.memberId), ['mem_claude', 'mem_shenbai'])

  // 每个成员都被明确告知自己在群里的名字和是否被点名，不会把成员名误读成发消息的人
  const chats = turns.filter(turn => turn.purpose === 'chat')
  const input = prompt => JSON.parse(prompt.slice(prompt.indexOf('\n') + 1))
  assert.match(chats[0].prompt, /^你是本机公共群里的成员「Claude」，群里其他人是：甲（人类）、深白。/)
  assert.deepEqual(input(chats[0].prompt), { your_name_in_group: 'Claude', from: '甲', message: '请 Claude 先说',
    mentioned_members: ['Claude'], mentions_you: true, visible_earlier_messages: [] })
  assert.match(chats[1].prompt, /^你是本机公共群里的成员「深白」/)
  assert.equal(input(chats[1].prompt).mentions_you, false)

  // 已有样本沿用自己的成员，重开时给出别的名册也不换人
  await host.close()
  host = await openGroupHost({ ...options, roster: rosterFor() })
  const reopened = (await call()).data.members.filter(member => member.kind === 'native_agent').map(member => member.member_id)
  assert.deepEqual(reopened, ['mem_shenbai', 'mem_claude'])
})

function claudeHome(t) {
  const home = mkdtempSync(join(tmpdir(), 'ah01-claude-home-'))
  const saved = { USERPROFILE: process.env.USERPROFILE, HOME: process.env.HOME }
  process.env.USERPROFILE = home
  process.env.HOME = home
  t.after(() => {
    for (const [name, value] of Object.entries(saved)) value === undefined ? delete process.env[name] : process.env[name] = value
    rmSync(home, { recursive: true, force: true })
  })
  const directory = join(home, 'sample')
  const session = '0b8a7f8e-1111-4c22-9333-444455556666'
  const folder = join(home, '.claude', 'projects', 'sample-claude-session')
  mkdirSync(folder, { recursive: true })
  const own = resolve(directory, 'claude-session')
  const row = (extra) => JSON.stringify({ sessionId: session, cwd: own, ...extra })
  const user = (content, extra) => row({ type: 'user', message: { role: 'user', content }, timestamp: '2026-12-07T00:00:00Z', ...extra })
  const write = lines => writeFileSync(join(folder, session + '.jsonl'), lines.join('\r\n') + '\r\n')
  return { home, directory, session, own, row, user, write }
}

test('Claude transcript is found by session id, and other rows may carry another directory', t => {
  const { home, session, row, user, write } = claudeHome(t)
  write([
    user('连通检查'),
    row({ type: 'assistant', cwd: join(home, 'elsewhere'), message: { role: 'assistant', content: [{ type: 'text', text: 'READY' }] } }),
  ])
  assert.equal(claudeTranscript(session)?.length, 2)
  assert.equal(claudeTranscript('not-a-session'), null)
  assert.equal(claudeTranscript('0b8a7f8e-1111-4c22-9333-000000000000'), null)
})

test('Claude receipt proof comes from the matched user row in the sample directory', t => {
  const { home, directory, session, row, user, write } = claudeHome(t)
  const prompt = '请接着说'
  const reply = row({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: '好' }] } })

  // 逐字命中且该行目录正确：给出命中行序号
  write([user('连通检查'), reply, user(prompt + '\n'), reply])
  assert.equal(claudeInput(directory, session, prompt, 2)?.native_seq, 3)
  assert.equal(claudeInput(directory, session, prompt, 2)?.type, 'claude.transcript.user')
  // 上一回合之前的行不算本回合收件
  assert.equal(claudeInput(directory, session, prompt, 3), null)
  // 别的样本目录、别的提示都不算
  assert.equal(claudeInput(join(home, 'other-sample'), session, prompt, 2), null)
  assert.equal(claudeInput(directory, session, '别的话', 0), null)

  // 其他行换过目录不影响；命中行的目录不对就不算
  write([user('连通检查', { cwd: join(home, 'elsewhere') }), reply, user(prompt)])
  assert.equal(claudeInput(directory, session, prompt, 2)?.native_seq, 3)
  write([user('连通检查'), reply, user(prompt, { cwd: join(home, 'elsewhere') })])
  assert.equal(claudeInput(directory, session, prompt, 2), null)
  write([user('连通检查'), reply, user(prompt, { cwd: undefined })])
  assert.equal(claudeInput(directory, session, prompt, 2), null)

  // 别的会话号写进同一文件的行不算
  write([user('连通检查'), reply, user(prompt, { sessionId: '0b8a7f8e-1111-4c22-9333-000000000000' })])
  assert.equal(claudeInput(directory, session, prompt, 2), null)

  // 数组内容只拼文字片段；工具结果片段不算
  write([user([{ type: 'text', text: '请接' }, { type: 'text', text: '着说' }])])
  assert.equal(claudeInput(directory, session, prompt, 0)?.native_seq, 1)
  write([user([{ type: 'tool_result', content: prompt }])])
  assert.equal(claudeInput(directory, session, prompt, 0), null)

  // 转录被压缩后比上一回合还短：改为全文查找最后一条
  write([user('摘要'), user(prompt)])
  assert.equal(claudeInput(directory, session, prompt, 6)?.native_seq, 2)
})

test('Claude turn fails before any directory or process when the binary is not configured', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'ah01-claude-missing-'))
  const saved = process.env.HUB_CLAUDE_BIN
  delete process.env.HUB_CLAUDE_BIN
  t.after(() => {
    if (saved !== undefined) process.env.HUB_CLAUDE_BIN = saved
    rmSync(directory, { recursive: true, force: true })
  })
  const prompt = '连通检查'
  const { hash } = await import('../hub.mjs')
  await assert.rejects(nativeTurn(directory, { id: 'a1', phase: 'group', prompt_hash: hash(prompt) }, prompt, undefined, 'claude'),
    /HUB_CLAUDE_BIN/)
  assert.equal(existsSync(join(directory, 'claude-session')), false)
  assert.equal(existsSync(join(directory, 'a1.receipt.json')), false)
})
