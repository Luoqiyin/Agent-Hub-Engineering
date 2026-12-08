import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { atomicJson } from '../hub.mjs'
import { openGroupHost } from './host.mjs'
import { liveAdapter } from './native.mjs'
import { rosterFor } from './state.mjs'

const [name, members] = process.argv.slice(2)
if (!/^[a-z0-9][a-z0-9-]{0,49}$/.test(name ?? '')) throw Error('Usage: node group/probe.mjs <sample-name> [member ids, new sample only]')
const directory = join(fileURLToPath(new URL('../.local/public-group/', import.meta.url)), name)
const host = await openGroupHost({ directory, adapter: liveAdapter(join(directory, 'native')), roster: rosterFor(members) })
try {
  const result = {}
  const current = await (await fetch(host.url + '/api/v1/public-group', { headers: { authorization: 'Bearer ' + host.token } })).json()
  for (const member_id of current.members.filter(member => member.kind === 'native_agent').map(member => member.member_id)) {
    const response = await fetch(host.url + '/api/v1/public-group/lab/probe', {
      method: 'POST', headers: { authorization: 'Bearer ' + host.token, 'content-type': 'application/json' },
      body: JSON.stringify({ member_id }),
    })
    result[member_id] = await response.json()
    console.log(JSON.stringify(result[member_id]))
  }
  atomicJson(join(directory, 'probe.json'), result)
  if (Object.values(result).some(row => row.availability !== 'available')) process.exitCode = 1
} finally {
  await host.close()
}
