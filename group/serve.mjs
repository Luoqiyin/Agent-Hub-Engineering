import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { openGroupHost } from './host.mjs'
import { liveAdapter } from './native.mjs'
import { readQuota } from './quota.mjs'
import { rosterFor } from './state.mjs'

const [name, port = '0', uiRoot, members] = process.argv.slice(2)
if (!/^[a-z0-9][a-z0-9-]{0,49}$/.test(name ?? '') || !/^\d{1,5}$/.test(port)) {
  throw Error('Usage: node group/serve.mjs <sample-name> [port] [same-origin UI directory] [member ids, new sample only]')
}
const directory = join(fileURLToPath(new URL('../.local/public-group/', import.meta.url)), name)
const host = await openGroupHost({ directory, adapter: liveAdapter(join(directory, 'native')), uiRoot, port: Number(port),
  roster: rosterFor(members), quota: { readQuota },
  // 自主交流每一步的决定写到主机输出（只有步骤、标识与原因，不含消息内容）
  trace: (step, detail) => console.log(JSON.stringify({ at: new Date().toISOString(), autonomy: step, ...detail })) })
console.log(JSON.stringify({ url: host.url, browser: host.url + '/lab/open?key=' + host.token }))
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, async () => { await host.close() })
