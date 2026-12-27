/**
 * dsh-go native surface tests: strip copy, quota panel view/data bindings, the
 * today-usage view, and the standalone native entry's surface registration.
 */
import { describe, expect, it, vi } from 'vitest'
import { buildNativeQuotaView, buildNativeStripText, buildNativeUsageView, formatTokens, type DshGoBridge } from '../src/quota/dsh-go.ts'
import { apply, name } from '../src/quota/dsh-go-entry.ts'
import type { QuotaOverviewPayload, SidebarSummaryPayload } from '../src/wire.ts'

const NOW = Date.UTC(2026, 11, 27, 0, 0, 0)

const GLM_SNAPSHOT: QuotaOverviewPayload = {
  status: 'ok',
  fetchedAt: NOW,
  intervalSec: 60,
  items: [{
    status: 'ok',
    provider: 'zai-coding-cn',
    providerName: 'GLM Coding Plan',
    adapterId: 'zhipu-coding-plan',
    fetchedAt: NOW,
    planTier: 'pro',
    windows: [
      { tier: 'five_hour', usedPercent: 7, remainingPercent: 93, used: 929, total: 12000, resetAt: NOW + 2 * 60 * 60_000 },
      { tier: 'weekly', usedPercent: 8, remainingPercent: 92, used: 4201, total: 60000, resetAt: NOW + 3 * 24 * 60 * 60_000 },
    ],
  }],
}

const SUMMARY: SidebarSummaryPayload = {
  scope: 'sidebar-summary',
  asOf: NOW,
  day: '2026-12-27',
  total: { requests: 614, inputTokens: 3_800_000, outputTokens: 550_000, cacheReadTokens: 104_000_000, cacheWriteTokens: 0 },
  totalCost: 69.56,
  costState: 'ready',
  currency: 'CNY',
  usdExchangeRate: 7.2,
  budget: {
    currency: 'CNY', warnRatio: 0.8, hardBlock: false, costReady: true, overall: 'ok', blocked: false,
    periods: [
      { period: 'daily', key: '2026-12-27', limit: 100, spent: 69.56, ratio: 0.6956, level: 'ok' },
      { period: 'monthly', key: '2026-12', limit: 2000, spent: 412.3, ratio: 0.206, level: 'ok' },
    ],
  },
  topProviders: [
    { provider: 'custom-z-ai', displayName: 'Z.ai', tokens: 108_000_000, cost: 60 },
    { provider: 'workbuddy-optimize', tokens: 1_100_000, cost: 0, excluded: true },
  ],
  totalProviderCount: 2,
}

describe('dsh-go native quota view', () => {
  it('renders quota windows as bindings and progress', () => {
    const built = buildNativeQuotaView(GLM_SNAPSHOT, NOW)
    expect(built.view.type).toBe('stack')
    expect(built.view.accent).toBe('app')
    expect(built.data['p0.name']).toBe('GLM Coding Plan')
    expect(built.data['p0.plan']).toBe('PRO')
    expect(built.data['p0.w0.label']).toBe('5 小时')
    expect(built.data['p0.w0.headline']).toContain('剩余 93%')
    expect(built.data['p0.w0.headline']).toContain('2 小时后重置')
    expect(built.data['p0.w0.progress']).toBe(7)
    expect(built.data['p0.w1.label']).toBe('每周')
  })

  it('caps the number of providers and windows', () => {
    const many: QuotaOverviewPayload = {
      status: 'ok', fetchedAt: NOW, intervalSec: 60,
      items: Array.from({ length: 12 }, (_, index) => ({
        status: 'ok' as const, provider: `p${index}`, providerName: `Provider ${index}`, adapterId: 'stub', fetchedAt: NOW,
        windows: Array.from({ length: 10 }, (_, w) => ({ tier: 'other' as const, usedPercent: w, remainingPercent: 100 - w })),
      })),
    }
    const built = buildNativeQuotaView(many, NOW)
    expect(built.data['p7.name']).toBe('Provider 7')
    expect(built.data['p8.name']).toBeUndefined()
    expect(built.data['p0.w5.label']).toBe('额度')
    expect(built.data['p0.w6.label']).toBeUndefined()
    expect(JSON.stringify(built.view).length).toBeLessThan(32 * 1024)
  })

  it('shows friendly copy on failures', () => {
    const built = buildNativeQuotaView({
      status: 'ok', fetchedAt: NOW, intervalSec: 60,
      items: [{ status: 'error', provider: 'zai-coding-cn', providerName: 'GLM', adapterId: 'zhipu-coding-plan', fetchedAt: NOW, error: { kind: 'no-credential', message: 'missing key' } }],
    }, NOW)
    expect(built.data['p0.error']).toBe('未配置 API Key')
  })

  it('shows only the 5-hour and weekly remaining shares in the strip', () => {
    expect(buildNativeStripText(GLM_SNAPSHOT)).toBe('5h 93% · 周 92%')
    expect(buildNativeStripText(GLM_SNAPSHOT, 'en-US')).toBe('5h 93% · wk 92%')
    // The lowest remaining share wins when two providers report the same tier.
    const twoProviders: QuotaOverviewPayload = {
      status: 'ok', fetchedAt: NOW, intervalSec: 60,
      items: [
        ...GLM_SNAPSHOT.items,
        { status: 'ok', provider: 'kimi', providerName: 'Kimi', adapterId: 'kimi', fetchedAt: NOW,
          windows: [{ tier: 'weekly', usedPercent: 60, remainingPercent: 40 }] },
      ] as QuotaOverviewPayload['items'],
    }
    expect(buildNativeStripText(twoProviders)).toBe('5h 93% · 周 40%')
    // Balance-only providers fall back to the provider name.
    const balanceOnly: QuotaOverviewPayload = {
      status: 'ok', fetchedAt: NOW, intervalSec: 60,
      items: [{ status: 'ok', provider: 'deepseek-official', providerName: 'DeepSeek', adapterId: 'deepseek', fetchedAt: NOW,
        windows: [{ tier: 'balance', remainingValue: 58.9, maxValue: 100, unit: 'cny' }] }],
    }
    expect(buildNativeStripText(balanceOnly)).toBe('DeepSeek')
    expect(buildNativeStripText({ status: 'disabled', intervalSec: 60 })).toBe('额度 · 暂无数据')
    expect(buildNativeStripText({ status: 'ok', fetchedAt: NOW, intervalSec: 60, items: [] }, 'en-US')).toBe('No quota data')
  })
})

describe('dsh-go native usage view', () => {
  it('formats tokens compactly', () => {
    expect(formatTokens(999)).toBe('999')
    expect(formatTokens(1_200)).toBe('1.2K')
    expect(formatTokens(3_800_000)).toBe('3.8M')
  })

  it('binds today totals, token split, hit rate, providers and budget', () => {
    const built = buildNativeUsageView(SUMMARY)
    expect(built.data.requests).toBe('614')
    expect(built.data.cost).toBe('¥69.56')
    expect(built.data.tokens).toBe('108.3M')
    expect(built.data.input).toBe('3.8M')
    expect(built.data.output).toBe('550.0K')
    expect(built.data.cacheRead).toBe('104.0M')
    expect(built.data.hit).toBe('96.5%')
    expect(built.data.hitTone).toBe('good')
    expect(built.data['prov.0.name']).toBe('Z.ai')
    expect(built.data['prov.1.tone']).toBe('muted')
    expect(built.data['budget.0.label']).toBe('今日预算')
    expect(built.data['budget.0.percent']).toBe(70)
    expect(built.data['budget.0.caption']).toBe('¥69.56 / ¥100.00')
    expect(built.data['budget.1.label']).toBe('本月预算')
    expect(JSON.stringify(built.view).length).toBeLessThan(32 * 1024)
  })

  it('renders an empty state without a summary', () => {
    const built = buildNativeUsageView(undefined)
    expect(JSON.stringify(built.view)).toContain('暂无用量数据')
  })
})

describe('dsh-go native entry', () => {
  function mount(core: Record<string, unknown> | undefined) {
    const strips = new Map<string, unknown>()
    const panels = new Map<string, unknown>()
    const bridge: DshGoBridge = {
      strip: (id, feed) => { strips.set(id, feed) },
      panel: (id, spec) => { panels.set(id, spec) },
    }
    const get = vi.fn((serviceName: string) => serviceName === 'tokenUsageCore' ? core : undefined)
    const inject = vi.fn((_deps: string[], fn: (ctx: { dshGo: DshGoBridge; get: typeof get }) => void) => fn({ dshGo: bridge, get }))
    apply({ inject } as never)
    return { strips, panels, get, inject }
  }

  it('registers one strip and two panels through ctx.inject([dshGo])', () => {
    const { strips, panels, inject } = mount(undefined)
    expect(name).toBe('token-usage-dsh-go')
    expect(inject).toHaveBeenCalledTimes(1)
    expect([...strips.keys()]).toEqual(['quota-strip'])
    expect([...panels.keys()]).toEqual(['quota-panel', 'usage-panel'])
    const panel = panels.get('quota-panel') as { view: () => { type: string }; actions: Record<string, unknown> }
    expect(panel.view().type).toBe('stack')
    expect(panel.actions.refresh).toBeTypeOf('function')
  })

  it('reads the overview and today summary from tokenUsageCore in-process, never over HTTP', async () => {
    const getQuotaOverview = vi.fn(async () => GLM_SNAPSHOT)
    const getSidebarSummary = vi.fn(async () => SUMMARY)
    const { panels, get } = mount({ getQuotaOverview, getSidebarSummary })
    const quota: unknown[] = []
    const usage: unknown[] = []
    const disposeQuota = (panels.get('quota-panel') as { data: (scope: unknown, emit: (value: unknown) => void) => () => void }).data({}, (value) => { quota.push(value) })
    const disposeUsage = (panels.get('usage-panel') as { data: (scope: unknown, emit: (value: unknown) => void) => () => void }).data({}, (value) => { usage.push(value) })
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(get).toHaveBeenCalledWith('tokenUsageCore')
    expect(getQuotaOverview).toHaveBeenCalledTimes(1)
    expect(getSidebarSummary).toHaveBeenCalledTimes(1)
    expect((quota[0] as Record<string, unknown>)['p0.name']).toBe('GLM Coding Plan')
    expect((usage[0] as Record<string, unknown>).requests).toBe('614')
    disposeQuota()
    disposeUsage()
  })
})
