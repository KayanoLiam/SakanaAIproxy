/** Mask secrets/PII before writing to logs. */

export function redactSecret(value: string | null | undefined, keepStart = 4, keepEnd = 4): string {
  if (!value) return ''
  const text = String(value)
  if (text.length <= keepStart + keepEnd) return '***'
  return `${text.slice(0, keepStart)}…${text.slice(-keepEnd)}`
}

export function redactEmail(value: string | null | undefined): string {
  if (!value) return ''
  const text = String(value)
  const at = text.indexOf('@')
  if (at <= 0) return redactSecret(text, 2, 2)
  const local = text.slice(0, at)
  const domain = text.slice(at + 1)
  const maskedLocal =
    local.length <= 2 ? '*'.repeat(local.length) : `${local[0]}***${local[local.length - 1]}`
  return `${maskedLocal}@${domain}`
}

export function redactUserLabel(value: string | null | undefined): string {
  if (!value) return 'unknown'
  return value.includes('@') ? redactEmail(value) : value
}
