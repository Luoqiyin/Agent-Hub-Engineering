import { nativeTurn } from './native.mjs'

process.once('message', async ({ directory, attempt, prompt }) => {
  try {
    const proof = await nativeTurn(directory, attempt, prompt, event => {
      if (process.connected) process.send(event, () => {})
    })
    if (process.connected) process.send({ event: 'worker-finished', completed: proof.completed }, () => process.disconnect())
    if (!proof.completed) process.exitCode = 1
  } catch (error) {
    console.error(error.message)
    if (process.connected) process.disconnect()
    process.exitCode = 1
  }
})
