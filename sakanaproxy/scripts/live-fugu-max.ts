/**
 * Live call against chat.sakana.ai using a sakana-chat cookie.
 *
 *   TEST_COOKIE=<uuid> npx tsx scripts/live-fugu-max.ts
 */
import 'dotenv/config'
import { addAccount } from '../src/core/accounts.js'
import { closeDatabase, getDatabase } from '../src/core/database.js'
import { createConversation, sendMessageStream } from '../src/services/sakana.js'
import { SakanaStreamParser } from '../src/services/sakana-stream-parser.js'
import { toUpstreamModelId } from '../src/core/model-registry.js'

const cookie = process.env.TEST_COOKIE
if (!cookie) {
  console.error('Set TEST_COOKIE to a logged-in sakana-chat cookie UUID')
  process.exit(2)
}

const model = process.env.TEST_MODEL || 'fugu-max'

async function main() {
  getDatabase().exec('DELETE FROM accounts')
  const account = addAccount('live-fugu', cookie)

  const upstream = toUpstreamModelId(model)
  console.log(`Creating conversation model=${model} upstream=${upstream}`)
  const conv = await createConversation(account, upstream)
  console.log(`conversation=${conv.conversationId}`)

  const { stream } = await sendMessageStream(account, conv.conversationId, {
    prompt: 'Reply with exactly: FUGU_MAX_OK',
    parentMessageId: conv.systemMessageId,
    model: upstream,
    enableThinking: false,
    timezone: 'UTC',
  })

  const parser = new SakanaStreamParser()
  const decoder = new TextDecoder()
  const reader = stream.getReader()
  let text = ''
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    for (const evt of parser.parse(decoder.decode(value, { stream: true }))) {
      if (evt.kind === 'token') text += evt.token
      if (evt.kind === 'final' && evt.text) text = evt.text
      if (evt.kind === 'status' && evt.status === 'error') {
        throw new Error(evt.message || 'upstream error')
      }
    }
  }

  console.log(`reply=${JSON.stringify(text.slice(0, 400))}`)
  if (!text.trim()) {
    throw new Error('empty fugu-max reply')
  }
  console.log('live fugu-max call succeeded')
  closeDatabase()
}

main().catch(err => {
  console.error(err)
  closeDatabase()
  process.exit(1)
})
