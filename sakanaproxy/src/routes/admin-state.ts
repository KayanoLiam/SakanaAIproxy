/**
 * Admin API: 在 overview 接口里额外返回每个账号的 lastValidated 字段。
 * 我们用内存 Map 存储测试结果，重启后重置。
 */

// 扩展 admin.ts 里的账号视图，加入 Cookie 状态跟踪
export interface AccountTestResult {
  valid: boolean
  anonymous: boolean
  username: string | null
  latencyMs: number
  testedAt: number // Date.now()
}

// 全局内存缓存：accountId → 上次测试结果
export const testResultCache = new Map<string, AccountTestResult>()
