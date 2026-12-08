import { spawn } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { pathToFileURL } from 'node:url'
import { atomicJson, hash, phasePlatform } from './hub.mjs'
// Claude 回合里看到的 rate_limit_event 交给额度模块记住；group/quota.mjs 顶层只依赖 node 内置，不反向静态引本文件
import { recordClaudeQuota } from './group/quota.mjs'

const modules = process.env.HUB_DSH_MODULES
const configuredDsh = process.env.HUB_DSH_SOURCE

/**
 * DSH 原生启动所需的配置校验。
 * 本仓是公开仓，不内置任何本机路径；两项必须由环境变量提供。
 * 只在真正要启动 DSH 原生回合时调用（dshRuntime 顶部），
 * 模块顶层不抛错——Codex 专用入口与离线 verify/status/recover 在未配置 DSH 时仍应可用。
 */
export function requireDshConfig() {
  const missing = []
  if (!modules) missing.push('HUB_DSH_MODULES = DSH 的 @deepseek-ai 模块目录（用于 dsh-base、dsh-credentials-local 与 dsh/lib/bin.js）')
  if (!configuredDsh) missing.push('HUB_DSH_SOURCE = DSH 源目录（用于 profiles/desktop/cordis.patch.yml 与 .credentials.yaml）')
  if (missing.length) {
    throw Error('未配置 DSH 原生启动所需的环境变量，没有启动任何模型回合。请设置：\n  ' + missing.join('\n  '))
  }
  return { modules, configuredDsh }
}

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

/**
 * 解析本机既有的 Go 订阅配置与凭据，供 DSH 启动和额度读取共用。
 * ★ 凭据只在本进程内存里返回；调用方不得写入日志、证据、返回值或错误消息，也不得转交其它服务商。
 */
const LOOPBACK_HOSTS = ['127.0.0.1', 'localhost', '[::1]']

/**
 * 列出本机配置里所有指向 opencode Go 订阅代理的账号（回环 + /zen/go/v1）。
 * ★ 数组第一项一定是当前在用的那个（agent-default-model 指向的 provider 排最前），其余按配置顺序。
 * ★ 每项都过同一条回环校验：非回环、非 /zen/go/v1、带 query/hash/账号密码、环境变量名不合规一律不收。
 *   当前账号不合法时照旧抛错（保持原行为）；其它账号不合法就没凭据就跳过，不影响当前账号。
 * ★ 凭据只在内存里返回；调用方不得写入日志、证据、返回值或错误消息。
 */
export async function resolveGoSubscriptions() {
  requireDshConfig()   // 缺项时在任何读取之前报错
  const { load } = createRequire(join(dirname(modules), 'hub-pilot.cjs'))('js-yaml')
  const profile = load(readFileSync(join(configuredDsh, 'profiles/desktop/cordis.patch.yml'), 'utf8'))
  const route = profile.find(row => row.id === 'agent-default-model')?.config
  const providers = profile.find(row => row.id === 'llm-pi-ai')?.config?.providers ?? {}
  const currentId = route?.provider

  const legal = provider => {
    if (!provider || !provider.baseURL) return null
    let base
    try { base = new URL(provider.baseURL) } catch { return null }
    if (base.protocol !== 'http:' || !LOOPBACK_HOSTS.includes(base.hostname)) return null
    if (base.pathname.replace(/\/$/, '') !== '/zen/go/v1') return null
    if (base.search || base.hash || base.username || base.password) return null
    if (!/^[A-Z_][A-Z0-9_]*_API_KEY$/.test(provider.apiKeyEnv || '')) return null
    return base
  }

  // 当前账号先判：它不合格就按原样报错，一个字节都不往下读
  const currentProvider = providers[currentId]
  const currentBase = legal(currentProvider)
  const currentModel = currentProvider?.models?.find(item => item.id === route?.model)
  if (!currentBase || !currentModel) {
    throw Error('DSH 当前未配置本轮允许使用的既有 Go 订阅代理。没有启动模型回合。')
  }

  const { parseCredentialsDocument } = await import(pathToFileURL(join(modules, 'dsh-credentials-local/lib/index.js')).href)
  const credentialFile = join(configuredDsh, '.credentials.yaml')
  const refs = parseCredentialsDocument(readFileSync(credentialFile, 'utf8'), credentialFile).refs
  const credentialFor = env => process.env[env] ?? refs.get(env)

  const list = []
  const take = (providerId, provider, base) => {
    const credential = credentialFor(provider.apiKeyEnv)
    if (!credential) return false
    list.push({ providerId, apiKeyEnv: provider.apiKeyEnv, baseURL: base.href.replace(/\/$/, ''), credential,
      current: providerId === currentId })
    return true
  }
  if (!take(currentId, currentProvider, currentBase)) throw Error('找不到既有 Go 订阅的本地凭据。没有启动模型回合。')
  list[0].provider = currentProvider
  list[0].route = route
  list[0].model = currentModel

  for (const [providerId, provider] of Object.entries(providers)) {
    if (providerId === currentId) continue
    const base = legal(provider)
    if (base) take(providerId, provider, base)   // 不合法或没凭据就跳过，不影响当前账号
  }
  return list
}

export async function resolveGoSubscription() {
  const list = await resolveGoSubscriptions()
  const current = list.find(item => item.current)
  if (!current) throw Error('DSH 当前未配置本轮允许使用的既有 Go 订阅代理。没有启动模型回合。')
  const { apiKeyEnv, baseURL, credential, provider, route, model } = current
  return { baseURL, apiKeyEnv, credential, provider, route, model }
}

// 旧实现留档：逻辑已并入 resolveGoSubscriptions，保留这个名字只供 diff 对照，不再被引用
async function legacyResolveGoSubscription() {
  requireDshConfig()   // 缺项时在任何读取之前报错
  const { load } = createRequire(join(dirname(modules), 'hub-pilot.cjs'))('js-yaml')
  const profile = load(readFileSync(join(configuredDsh, 'profiles/desktop/cordis.patch.yml'), 'utf8'))
  const route = profile.find(row => row.id === 'agent-default-model')?.config
  const provider = profile.find(row => row.id === 'llm-pi-ai')?.config?.providers?.[route?.provider]
  const model = provider?.models.find(item => item.id === route?.model)
  const base = provider && new URL(provider.baseURL)
  // 只认本机回环上的 Go 订阅代理：订阅密钥只发给本机代理（端口由 DSH 自己的配置决定，不在代码里写死）
  if (!model || base?.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(base.hostname) || base.pathname.replace(/\/$/, '') !== '/zen/go/v1' ||
      base.search || base.hash || base.username || base.password || !/^[A-Z_][A-Z0-9_]*_API_KEY$/.test(provider.apiKeyEnv || '')) {
    throw Error('DSH 当前未配置本轮允许使用的既有 Go 订阅代理。没有启动模型回合。')
  }
  const { parseCredentialsDocument } = await import(pathToFileURL(join(modules, 'dsh-credentials-local/lib/index.js')).href)
  const credentialFile = join(configuredDsh, '.credentials.yaml')
  const credential = process.env[provider.apiKeyEnv] ??
    parseCredentialsDocument(readFileSync(credentialFile, 'utf8'), credentialFile).refs.get(provider.apiKeyEnv)
  if (!credential) throw Error('找不到既有 Go 订阅的本地凭据。没有启动模型回合。')
  // 只回传调用方需要的字段；credential 由调用方负责不外泄
  return { baseURL: base.href.replace(/\/$/, ''), apiKeyEnv: provider.apiKeyEnv, credential,
    provider, route, model }
}

async function dshRuntime(directory) {
  const subscription = await resolveGoSubscription()
  const { provider, route, model, credential } = subscription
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

/**
 * Claude Code 原生成员：命令行路径只从 HUB_CLAUDE_BIN 读取，本仓不内置本机路径。
 * 会话按 Claude Code 默认配置保存，便于在 Claude 桌面应用里查看；
 * 不加载用户设置、插件钩子和 MCP，内置工具全部关闭，权限提示一律拒绝。
 */
export function requireClaudeConfig() {
  const file = process.env.HUB_CLAUDE_BIN
  if (!file) throw Error('未配置 HUB_CLAUDE_BIN（Claude Code 命令行可执行文件），没有启动任何模型回合。')
  return file
}

function claudeRuntime(cwd, session) {
  const env = Object.fromEntries(Object.entries(process.env)
    .filter(([name]) => /^(PATH|SYSTEMROOT|WINDIR|COMSPEC|TEMP|TMP|PATHEXT|USERPROFILE|APPDATA|LOCALAPPDATA|PROGRAMFILES|HOME)$/i.test(name)))
  const args = ['-p', '--input-format', 'text', '--output-format', 'stream-json', '--verbose',
    '--tools', '', '--strict-mcp-config', '--setting-sources', '', '--disable-slash-commands',
    '--permission-mode', 'dontAsk', '--permission-prompts', 'none',
    ...(session ? ['--resume', session] : [])]
  // 会话目录在仓库工作树之内：关掉 CLAUDE.md、自动记忆和内置技能，成员不会读到项目或总控说明
  Object.assign(env, { CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1', CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
    CLAUDE_CODE_DISABLE_BUNDLED_SKILLS: '1', DISABLE_TELEMETRY: '1' })
  return { file: requireClaudeConfig(), args, env, runtime: { account: 'existing-claude-login' } }
}

export async function nativeTurn(directory, attempt, prompt, notify = () => {}, platform = phasePlatform[attempt.phase]) {
  if (hash(prompt) !== attempt.prompt_hash) throw Error('待发提示和已登记回合不一致。')
  if (!['dsh', 'codex', 'claude'].includes(platform)) throw Error('不支持该回合。')
  if (platform === 'claude') requireClaudeConfig()
  // DSH 路径在建立任何目录之前先查配置，缺项时不留半成品、不启动子进程。
  // Codex 路径不经过这里，未配置 DSH 时仍可用。
  if (platform === 'dsh') requireDshConfig()
  const cwd = join(directory, platform + '-session')
  mkdirSync(cwd, { recursive: true })
  const runtime = platform === 'dsh' ? await dshRuntime(directory)
    : platform === 'claude' ? claudeRuntime(cwd, attempt.expected_session) : codexRuntime(cwd, attempt.expected_session)
  if (platform === 'dsh') {
    if (attempt.expected_session) runtime.args.push('--session-id', attempt.expected_session)
    runtime.args.push('-')
  }
  const child = spawn(runtime.file, runtime.args, { cwd, env: runtime.env, windowsHide: true })
  const rows = []
  let stderr = '', session, text, nativeInput, terminal, forbiddenTool
  let claudeQuota = null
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
    } else if (platform === 'claude') {
      if (event.type === 'system' && event.subtype === 'init') {
        session = event.session_id
        if ((event.tools?.length ?? 0) > 0 || (event.mcp_servers?.length ?? 0) > 0) forbiddenTool = true
      }
      if (event.type === 'assistant' && event.message?.content?.some(part => part.type !== 'text' && part.type !== 'thinking')) {
        forbiddenTool = true
      }
      if (event.type === 'rate_limit_event') {
        // 归一化后记进额度模块；返回值只含百分比与重置时间，不含任何凭据
        const reading = recordClaudeQuota(event.rate_limit_info)
        if (reading) claudeQuota = reading
      }
      if (event.type === 'result' && event.session_id === session) {
        text = event.result
        terminal = event.subtype === 'success' && !event.is_error
      }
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
    Boolean(text && session) && (platform !== 'dsh' || Boolean(nativeInput)), exit, forbiddenTool: Boolean(forbiddenTool),
    logFile, runtime: runtime.runtime, ...(platform === 'claude' ? { quota: claudeQuota } : {}) }
  atomicJson(join(directory, attempt.id + '.receipt.json'), proof)
  return proof
}
