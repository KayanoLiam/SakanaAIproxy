import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  findRegisteredModel,
  getModelContextWindow,
  isThinkingModel,
  listRegisteredModels,
  resolveModelId,
  toUpstreamModelId,
} from './model-registry.js'

describe('model-registry', () => {
  it('lists fugu-max alongside namazu', () => {
    const ids = listRegisteredModels().map(m => m.id)
    assert.ok(ids.includes('fugu-max'))
    assert.ok(ids.includes('sakana/namazu-v6.3'))
  })

  it('resolves fugu aliases to fugu-max', () => {
    for (const alias of ['fugu', 'fugu-max', 'Fugu-Max', 'sakana/fugu-max', 'sakana-fugu-max', 'fugu max']) {
      assert.equal(resolveModelId(alias), 'fugu-max', alias)
    }
  })

  it('sends fugu-max to the Sakana Chat upstream', () => {
    assert.equal(toUpstreamModelId('fugu'), 'fugu-max')
    assert.equal(toUpstreamModelId('sakana/fugu-max'), 'fugu-max')
    assert.equal(toUpstreamModelId('fugu-max-no-thinking'), 'fugu-max')
  })

  it('maps legacy namazu ids to sakana-namazu upstream', () => {
    assert.equal(toUpstreamModelId('sakana/namazu-v6.3'), 'sakana-namazu')
    assert.equal(toUpstreamModelId('namazu'), 'sakana-namazu')
    assert.equal(toUpstreamModelId('sakana-namazu'), 'sakana-namazu')
    assert.equal(toUpstreamModelId('sakana/namazu-v6.3-no-thinking'), 'sakana-namazu')
  })

  it('disables thinking for fugu-max and namazu-no-thinking', () => {
    assert.equal(isThinkingModel('fugu-max'), false)
    assert.equal(isThinkingModel('sakana/namazu-v6.3-no-thinking'), false)
    assert.equal(isThinkingModel('sakana/namazu-v6.3'), true)
  })

  it('finds fugu-max via aliases', () => {
    assert.equal(findRegisteredModel('fugu')?.id, 'fugu-max')
    assert.equal(findRegisteredModel('missing'), undefined)
  })

  it('uses the chat.sakana.ai 256K conversation cap', () => {
    assert.equal(getModelContextWindow('fugu-max'), 262_144)
    assert.equal(getModelContextWindow('fugu'), 262_144)
    assert.equal(getModelContextWindow('sakana/namazu-v6.3'), 262_144)
    assert.equal(findRegisteredModel('fugu-max')?.context_window, 262_144)
  })
})
