/**
 * Sakana Chat model registry.
 *
 * As of 2026-09, chat.sakana.ai exposes two public models in the web UI:
 *   sakana-namazu  — Namazu (Japanese conversation / documents)
 *   fugu-max       — Fugu Max orchestrator (login required)
 *
 * OpenAI-facing ids keep `sakana/namazu-v6.3` as a stable alias so existing
 * clients keep working. Conversation creation sends the upstream id via
 * `toUpstreamModelId()`.
 */

export interface RegisteredModel {
  id: string
  object: 'model'
  created: number
  owned_by: string
  context_window?: number
  multimodal?: boolean
  description?: string
}

export const UPSTREAM_NAMAZU = 'sakana-namazu'
export const UPSTREAM_FUGU_MAX = 'fugu-max'

const CREATED = Math.floor(Date.now() / 1000)
/** chat.sakana.ai conversation cap (`isConversationOverLimit`). 256 × 1024. */
const CHAT_CONTEXT_WINDOW = 262_144
const DEFAULT_CONTEXT_WINDOW = CHAT_CONTEXT_WINDOW

const DEFAULT_MODELS: RegisteredModel[] = [
  {
    id: 'sakana/namazu-v6.3',
    object: 'model',
    created: CREATED,
    owned_by: 'sakana',
    context_window: CHAT_CONTEXT_WINDOW,
    multimodal: true,
    description: 'Namazu — Sakana Chat Japanese dialogue model (upstream: sakana-namazu). 256K context on chat.sakana.ai.',
  },
  {
    id: 'sakana/namazu-v6.3-no-thinking',
    object: 'model',
    created: CREATED,
    owned_by: 'sakana',
    context_window: CHAT_CONTEXT_WINDOW,
    multimodal: true,
    description: 'Namazu with reasoning/thinking disabled (alias).',
  },
  {
    id: 'fugu-max',
    object: 'model',
    created: CREATED,
    owned_by: 'sakana',
    context_window: CHAT_CONTEXT_WINDOW,
    multimodal: true,
    description: 'Fugu Max — Sakana Chat orchestrator. Chat UI conversation cap is 256K (paid Fugu API is 1M; this proxy uses chat.sakana.ai).',
  },
]

const MODEL_CONTEXT_WINDOWS = new Map<string, number>([
  [UPSTREAM_NAMAZU, CHAT_CONTEXT_WINDOW],
  [UPSTREAM_FUGU_MAX, CHAT_CONTEXT_WINDOW],
])

/** OpenAI-facing canonical ids, keyed by lowercase alias. */
const ALIASES: Record<string, string> = {
  namazu: 'sakana/namazu-v6.3',
  sakana: 'sakana/namazu-v6.3',
  'sakana-namazu': 'sakana/namazu-v6.3',
  'sakana/namazu': 'sakana/namazu-v6.3',
  'namazu-v6.3': 'sakana/namazu-v6.3',
  'namazu-no-thinking': 'sakana/namazu-v6.3-no-thinking',
  'sakana-no-thinking': 'sakana/namazu-v6.3-no-thinking',
  'sakana-namazu-no-thinking': 'sakana/namazu-v6.3-no-thinking',
  fugu: 'fugu-max',
  'fugu-max': 'fugu-max',
  'fugu max': 'fugu-max',
  'sakana-fugu-max': 'fugu-max',
  'sakana/fugu-max': 'fugu-max',
  'sakana/fugu': 'fugu-max',
  'sakana-fugu': 'fugu-max',
}

export function listRegisteredModels(): RegisteredModel[] {
  return [...DEFAULT_MODELS]
}

export function resolveModelId(input: string): string {
  const trimmed = (input || '').trim()
  if (!trimmed) return 'sakana/namazu-v6.3'
  return ALIASES[trimmed] ?? ALIASES[trimmed.toLowerCase()] ?? trimmed
}

/**
 * Model id accepted by POST /api/conversation on chat.sakana.ai.
 */
export function toUpstreamModelId(modelId: string): string {
  const resolved = resolveModelId(modelId)
  const base = resolved.replace(/-no-thinking$/, '')
  if (base === 'fugu-max' || base === 'sakana/fugu-max') return UPSTREAM_FUGU_MAX
  if (
    base === 'sakana/namazu-v6.3' ||
    base === 'sakana-namazu' ||
    base === 'sakana/namazu'
  ) {
    return UPSTREAM_NAMAZU
  }
  return base
}

export function getModelContextWindow(modelId: string): number {
  return MODEL_CONTEXT_WINDOWS.get(toUpstreamModelId(modelId)) ?? DEFAULT_CONTEXT_WINDOW
}

export function isMultimodalModel(modelId: string): boolean {
  const upstream = toUpstreamModelId(modelId)
  return upstream === UPSTREAM_FUGU_MAX || upstream === UPSTREAM_NAMAZU
}

export function isThinkingModel(modelId: string): boolean {
  const resolved = resolveModelId(modelId)
  if (resolved.includes('-no-thinking')) return false
  // chat.sakana.ai currently advertises thinking:false for Fugu Max
  return toUpstreamModelId(resolved) !== UPSTREAM_FUGU_MAX
}

export function findRegisteredModel(modelId: string): RegisteredModel | undefined {
  const resolved = resolveModelId(modelId)
  return listRegisteredModels().find(m => m.id === resolved || m.id === modelId)
}
