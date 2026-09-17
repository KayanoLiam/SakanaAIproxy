import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { app } from '../api/server.js'

describe('/v1/models', () => {
  it('lists fugu-max', async () => {
    const res = await app.request('/v1/models')
    assert.equal(res.status, 200)
    const body = await res.json() as { object: string; data: Array<{ id: string }> }
    assert.equal(body.object, 'list')
    const ids = body.data.map(m => m.id)
    assert.ok(ids.includes('fugu-max'), `missing fugu-max in ${ids.join(', ')}`)
    assert.ok(ids.includes('sakana/namazu-v6.3'))
  })

  it('resolves the fugu alias', async () => {
    const res = await app.request('/v1/models/fugu')
    assert.equal(res.status, 200)
    const body = await res.json() as { id: string }
    assert.equal(body.id, 'fugu-max')
  })
})
