import { spawn } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { pathToFileURL } from 'node:url'
import { atomicJson, hash, phasePlatform } from './hub.mjs'

const modules = process.env.HUB_DSH_MODULES || 'D:/DSH next/resources/app/node_modules/@deepseek-ai'
const configuredDsh = process.env.HUB_DSH_SOURCE || 'D:/dsh/home'

const probeSource = `
import { createHash } from 'node:crypto'
export function apply(ctx) {
  ctx.on('session/event', (session, event) => {
    if (event.type !== 'user/message' || event.data.source.kind !== 'user') return
    const text = event.data.content.filter(part => part.type === 'text').map(part => part.text).join('')
    process.stdout.write(JSON.stringify({ type: 'hub.native-input', session: session.id, seq: event.seq,
      hash: createHash('sha256').update(text, 'utf8').digest('hex') }) + '\\n')
  }, { global: true })
}
`

async function dshRuntime(directory) {
  const { load } = createRequire(join(dirname(modules), 'hub-pilot.cjs'))('js-yaml')
  const profile = load(readFileSync(join(configuredDsh, 'profiles/desktop/cordis.patch.yml'), 'utf8'))
  const route = profile.find(row => row.id === 'agent-default-model')?.config
  const provider = profile.find(row => row.id === 'llm-pi-ai')?.config?.providers?.[route?.provider]
  const model = provider?.models.find(item => item.id === route?.model)
  const base = provider && new URL(provider.baseURL)
  if (!model || base?.origin !== 'http://127.0.0.1:8788' || base.pathname.replace(/\/$/, '') !== '/zen/go/v1' ||
      base.search || base.hash || base.username || base.password || !/^[A-Z_][A-Z0-9_]*_API_KEY$/.test(provider.apiKeyEnv || '')) {
    throw Error('DSH 当前未配置本轮允许使用的既有 Go 订阅代理。没有启动模型回合。')
  }
  const { parseCredentialsDocument } = await import(pathToFileURL(join(modules, 'dsh-credentials-local/lib/index.js')).href)
  const credentialFile = join(configuredDsh, '.credentials.yaml')
  const credential = process.env[provider.apiKeyEnv] ??
    parseCredentialsDocument(readFileSync(credentialFile, 'utf8'), credentialFile).refs.get(provider.apiKeyEnv)
  if (!credential) throw Error('找不到既有 Go 订阅的本地凭据。没有启动模型回合。')
  const dshDirectory = join(directory, 'dsh-home')
  const testProfile = join(dshDirectory, 'profiles/headless')
  const probe = join(testProfile, 'node_modules/hub-pilot-probe')
  mkdirSync(probe, { recursive: true })
  const write = (path, data) => writeFileSync(path, JSON.stringify(data), 'utf8')
  write(join(testProfile, 'package.json'), { name: 'hub-pilot-dsh', private: true,
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-headless'] } } })
  write(join(testProfile, 'cordis.yml'), [])
  write(join(probe, 'package.json'), { name: 'hub-pilot-probe', type: 'module', main: 'index.mjs' })
  writeFileSync(join(probe, 'index.mjs'), probeSource, 'utf8')
  const disabled = [...readFileSync(join(modules, 'dsh-base/cordis.patch.yml'), 'utf8').matchAll(/^\s*- id: (tool-[a-z-]+)\s*$/gm)]
    .map(match => match[1]).filter(id => id !== 'tool-executor-native')
  disabled.push('llm-deepseek', 'llm-retry', 'session-title-llm', 'plugin-manager', 'otel', 'session-telemetry-otel')
  write(join(testProfile, 'cordis.patch.yml'), [
    ...disabled.map(id => ({ id, disabled: true })),
    { id: 'llm-pi-ai', config: { providers: { [route.provider]: { ...provider, models: [model] } } } },
    { id: 'agent-default-model', config: { provider: route.provider, model: route.model } },
    { id: 'permission', config: { defaultPreset: 'read-only', presets: { 'read-only': { sandbox: 'read-only', approval: 'never' } } } },
    { insert: [{ id: 'hub-pilot-probe', name: 'hub-pilot-probe' }] },
  ])
  const env = Object.fromEntries(Object.entries(process.env)
    .filter(([name]) => /^(PATH|SYSTEMROOT|WINDIR|COMSPEC|TEMP|TMP|PATHEXT|USERPROFILE|APPDATA|LOCALAPPDATA|PROGRAMFILES)$/i.test(name)))
  return { file: process.execPath, args: [join(modules, 'dsh/lib/bin.js'), '--profile', 'headless', '--json',
    '--permission-mode', 'read-only', '--approval-policy', 'never'],
    env: { ...env, DSH_HOME: dshDirectory, DSH_TELEMETRY_DISABLED: '1', DSH_PERMISSION_MODE: 'read-only',
      [provider.apiKeyEnv]: credential }, runtime: { provider: route.provider, model: route.model } }
}

function codexRuntime(cwd, session) {
  const env = Object.fromEntries(Object.entries(process.env)
    .filter(([name]) => /^(PATH|SYSTEMROOT|WINDIR|COMSPEC|TEMP|TMP|PATHEXT|USERPROFILE|APPDATA|LOCALAPPDATA|PROGRAMFILES)$/i.test(name)))
  const args = ['exec', '--ignore-user-config', '--ignore-rules', '--sandbox', 'read-only', '--skip-git-repo-check',
    '--disable', 'shell_tool', '--disable', 'multi_agent', '--disable', 'multi_agent_v2',
    '--disable', 'skill_search', '--disable', 'skill_mcp_dependency_install', '--enable', 'skip_host_skill_discovery',
    '-c', 'approval_policy="never"', '-c', 'web_search="disabled"', '-c', 'model_provider="openai"',
    '-C', cwd, ...(session ? ['resume', '--json', session] : ['--json']), '-']
  return { file: 'codex', args, env, runtime: { account: 'existing-chatgpt' } }
}

export async function nativeTurn(directory, attempt, prompt, notify = () => {}) {
  if (hash(prompt) !== attempt.prompt_hash) throw Error('待发提示和已登记回合不一致。')
  const platform = phasePlatform[attempt.phase]
  if (!platform) throw Error('不支持该回合。')
  const cwd = join(directory, platform + '-session')
  mkdirSync(cwd, { recursive: true })
  const runtime = platform === 'dsh' ? await dshRuntime(directory) : codexRuntime(cwd, attempt.expected_session)
  if (platform === 'dsh') {
    if (attempt.expected_session) runtime.args.push('--session-id', attempt.expected_session)
    runtime.args.push('-')
  }
  const child = spawn(runtime.file, runtime.args, { cwd, env: runtime.env, windowsHide: true })
  const rows = []
  let stderr = '', session, text, nativeInput, terminal, forbiddenTool
  const base = { phase: attempt.phase, id: attempt.id, platform, promptHash: attempt.prompt_hash }
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', part => { stderr = (stderr + part).slice(-12000) })
  child.stdin.on('error', () => {})
  child.stdin.end(prompt)
  const serial = createInterface({ input: child.stdout })
  serial.on('line', line => {
    let event
    try { event = JSON.parse(line) } catch { return }
    rows.push(event)
    if (platform === 'dsh') {
      if (event.type === 'session') session = event.sessionId
      if (event.type === 'hub.native-input' && !nativeInput && event.session === session && event.hash === attempt.prompt_hash) {
        nativeInput = { ...base, event: 'native-input', session, seq: event.seq }
        notify(nativeInput)
      }
      if (event.type === 'final' && event.sessionId === session) {
        text = event.text
        terminal = event.reason?.kind === 'completed'
      }
      if (event.type === 'tool_call') forbiddenTool = true
    } else {
      if (event.type === 'thread.started') session = event.thread_id
      if (event.type === 'item.completed' && event.item?.type === 'agent_message') text = event.item.text
      if (event.type === 'turn.completed') terminal = true
      if (String(event.type).startsWith('item.') && event.item &&
          !['agent_message', 'reasoning', 'plan', 'todo_list', 'error'].includes(event.item.type)) forbiddenTool = true
    }
  })
  const timeout = setTimeout(() => child.kill(), 100_000)
  const exit = await new Promise(resolve => {
    child.on('error', error => { stderr = error.message; resolve(null) })
    child.on('close', resolve)
  }).finally(() => clearTimeout(timeout))
  const logFile = attempt.id + '.native.jsonl'
  writeFileSync(join(directory, logFile), rows.map(row => JSON.stringify(row)).join('\n') + '\n', 'utf8')
  writeFileSync(join(directory, attempt.id + '.stderr.txt'), stderr, 'utf8')
  const proof = { ...base, session, text, nativeInput, completed: exit === 0 && terminal === true && !forbiddenTool &&
    Boolean(text && session) && (platform === 'codex' || Boolean(nativeInput)), exit, forbiddenTool: Boolean(forbiddenTool),
    logFile, runtime: runtime.runtime }
  atomicJson(join(directory, attempt.id + '.receipt.json'), proof)
  return proof
}
