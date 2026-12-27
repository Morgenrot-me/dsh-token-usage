/**
 * dsh-go native surface for provider quota/balance lookups and today's usage.
 *
 * The web half polls `/token-usage/quota`, `/token-usage/quotas` and
 * `/token-usage/stats?fields=sidebar-summary` from the browser. dsh-go's
 * native UI does not run web client code: it renders the `dshGo` manifest from
 * `package.json` and calls `ctx.dshGo` handlers in the host. This module is a
 * thin view over the SAME in-process services the web routes use, so native
 * and web show identical windows, numbers and reset times without duplicating
 * credential resolution, adapter logic or cost math.
 *
 * @module token-usage/quota/dsh-go
 */

import { peakScheduleStatus, type QuotaOverviewItem, type QuotaOverviewPayload, type QuotaWindow, type SidebarSummaryPayload, type UsageTotals } from '../wire.ts'

/** Shape of the dsh-go bridge service injected by the host. */
export interface DshGoBridge {
  strip(id: string, feed: (scope: unknown, emit: (value: unknown) => void, caps: unknown) => void | (() => void)): void
  panel(id: string, spec: {
    view: (scope: unknown, caps: unknown) => unknown
    data: (scope: unknown, emit: (value: unknown) => void, caps: unknown) => void | (() => void)
    actions?: Record<string, (scope: unknown, event: unknown) => unknown>
  }): void
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    dshGo: DshGoBridge
  }
}

type View = Record<string, unknown>

/** Panel ceilings from the dsh-go native protocol (32 KiB / 120 nodes / 8 levels). */
const MAX_PROVIDERS = 8
const MAX_WINDOWS_PER_PROVIDER = 6

const TIER_LABELS: Record<QuotaWindow['tier'], string> = {
  five_hour: '5 小时',
  weekly: '每周',
  monthly: '每月',
  other: '额度',
  balance: '余额',
}

function tierLabel(window: QuotaWindow): string {
  if (window.tier === 'balance') {
    if (window.balanceKind === 'bonus') return '赠金余额'
    if (window.balanceKind === 'recharge') return '充值余额'
  }
  return window.name ?? TIER_LABELS[window.tier]
}

function formatAmount(value: number | undefined, unit: 'usd' | 'cny' | undefined): string | undefined {
  if (value === undefined || !Number.isFinite(value)) return undefined
  const symbol = unit === 'usd' ? '$' : unit === 'cny' ? '¥' : ''
  const digits = Math.abs(value) >= 100 ? 0 : 2
  return `${symbol}${value.toFixed(digits)}`
}

function formatPercent(value: number | undefined): string | undefined {
  if (value === undefined || !Number.isFinite(value)) return undefined
  return `${Math.round(value)}%`
}

function formatReset(resetAt: number | undefined, now: number): string | undefined {
  if (resetAt === undefined || !Number.isFinite(resetAt)) return undefined
  const minutes = Math.max(0, Math.round((resetAt - now) / 60_000))
  if (minutes < 60) return `${minutes} 分后重置`
  const hours = Math.floor(minutes / 60)
  const days = Math.floor(hours / 24)
  if (days > 0) return `${days} 天后重置`
  return `${hours} 小时后重置`
}

/** Human-readable headline for one window, matching the web card's semantics. */
function windowHeadline(window: QuotaWindow, now: number): string {
  const used = formatPercent(window.usedPercent ?? (window.remainingPercent === undefined ? undefined : 100 - window.remainingPercent))
  const remaining = formatPercent(window.remainingPercent ?? (window.usedPercent === undefined ? undefined : 100 - window.usedPercent))
  const amount = formatAmount(window.remainingValue, window.unit)
  const parts: string[] = []
  if (window.tier === 'balance') {
    if (amount !== undefined) parts.push(amount)
    if (used !== undefined) parts.push(`已用 ${used}`)
  } else {
    if (remaining !== undefined) parts.push(`剩余 ${remaining}`)
    if (amount !== undefined) parts.push(amount)
    if (window.used !== undefined && window.total !== undefined) {
      parts.push(`${window.used}/${window.total}`)
    }
  }
  const reset = formatReset(window.resetAt, now)
  if (reset !== undefined) parts.push(reset)
  return parts.join(' · ') || '—'
}

function windowProgress(window: QuotaWindow): number | undefined {
  const used = window.usedPercent ?? (window.remainingPercent === undefined ? undefined : 100 - window.remainingPercent)
  if (used !== undefined && Number.isFinite(used)) return Math.max(0, Math.min(100, used))
  if (window.total !== undefined && window.total > 0 && window.used !== undefined) {
    return Math.max(0, Math.min(100, (window.used / window.total) * 100))
  }
  return undefined
}

function errorText(item: QuotaOverviewItem): string {
  if (item.status !== 'error') return '暂无额度'
  const kind = item.error.kind
  if (kind === 'no-credential') return '未配置 API Key'
  if (kind === 'signed-out') return '未登录'
  if (kind === 'auth') return '鉴权失败'
  if (kind === 'network') return '网络不可用'
  if (kind === 'http') return '查询失败'
  return '解析失败'
}

function itemName(item: QuotaOverviewItem): string {
  return item.providerName ?? item.provider
}

/**
 * Convert the aggregated quota overview into a compact dsh-go view plus flat
 * data bindings. Returning bindings rather than baking values into the view
 * lets the bridge diff pushes cheaply.
 */
export function buildNativeQuotaView(payload: QuotaOverviewPayload, now = Date.now()): {
  view: View
  data: Record<string, unknown>
} {
  const children: View[] = []
  const data: Record<string, unknown> = {}
  const items = payload.status === 'ok' ? payload.items : []
  const shown = items.slice(0, MAX_PROVIDERS)

  if (items.length > MAX_PROVIDERS) {
    children.push({
      type: 'callout',
      text: `仅显示前 ${MAX_PROVIDERS} 个供应商，其余见网页版`,
      tone: 'info',
    })
  }
  if (shown.length === 0) {
    children.push({
      type: 'emptyState',
      title: payload.status === 'disabled' ? '额度查询已关闭' : '暂无可用额度',
      subtitle: '在网页版设置里配置供应商后即可查看',
    })
  }

  shown.forEach((item, index) => {
    const prefix = `p${index}`
    const name = itemName(item)
    const rows: View[] = []
    if (item.status === 'ok') {
      const windows = item.windows.slice(0, MAX_WINDOWS_PER_PROVIDER)
      windows.forEach((window, wIndex) => {
        const wKey = `${prefix}.w${wIndex}`
        const label = tierLabel(window)
        const headline = windowHeadline(window, now)
        const progress = windowProgress(window)
        data[`${wKey}.label`] = label
        data[`${wKey}.headline`] = headline
        rows.push({ type: 'text', text: { $: `data.${wKey}.label` }, style: { weight: 'bold' } })
        rows.push({ type: 'text', text: { $: `data.${wKey}.headline` }, tone: 'muted' })
        if (progress !== undefined) {
          data[`${wKey}.progress`] = Math.round(progress)
          rows.push({ type: 'progress', value: { $: `data.${wKey}.progress` }, max: 100, label: '已用' })
        }
      })
      if (item.windows.length > MAX_WINDOWS_PER_PROVIDER) {
        rows.push({ type: 'text', text: `另有 ${item.windows.length - MAX_WINDOWS_PER_PROVIDER} 个窗口，见网页版`, tone: 'muted' })
      }
      if (item.planTier !== undefined) data[`${prefix}.plan`] = item.planTier.toUpperCase()
    } else {
      data[`${prefix}.error`] = errorText(item)
      rows.push({ type: 'text', text: { $: `data.${prefix}.error` }, tone: 'muted' })
    }
    data[`${prefix}.name`] = name
    children.push({
      type: 'stack',
      children: [
        { type: 'row', children: [
          { type: 'text', text: { $: `data.${prefix}.name` }, style: { weight: 'bold' } },
          ...(item.status === 'ok' && item.planTier !== undefined
            ? [{ type: 'text', text: { $: `data.${prefix}.plan` }, tone: 'muted' as const }]
            : []),
        ] },
        ...rows,
      ],
    })
  })

  const fetchedAt = payload.status === 'ok' ? payload.fetchedAt : undefined
  if (fetchedAt !== undefined && fetchedAt > 0) {
    const at = new Date(fetchedAt)
    const hh = String(at.getHours()).padStart(2, '0')
    const mm = String(at.getMinutes()).padStart(2, '0')
    data.updated = `更新于 ${hh}:${mm}`
    children.push({ type: 'text', text: { $: 'data.updated' }, tone: 'muted' })
  }

  const view: View = {
    v: 2,
    type: 'stack',
    title: '供应商额度',
    accent: 'app',
    children: [
      { type: 'actions', items: [{ label: '刷新', action: 'refresh' }] },
      ...children,
    ],
  }
  return { view, data }
}

/** Short text for the composer strip (≤ 24 characters, no glyph tricks). */
export function buildNativeStripText(payload: QuotaOverviewPayload, locale = 'zh'): string {
  const en = locale.startsWith('en')
  if (payload.status !== 'ok' || payload.items.length === 0) {
    return en ? 'No quota data' : '额度 · 暂无数据'
  }
  const ok = payload.items.filter((item): item is Extract<QuotaOverviewItem, { status: 'ok' }> => item.status === 'ok')
  if (ok.length === 0) {
    const failed = payload.items[0]
    return failed !== undefined
      ? `${en ? 'Quota' : '额度'} · ${errorText(failed)}`
      : en ? 'No quota data' : '额度 · 暂无数据'
  }
  // The strip is 24 characters: show the two windows a coding-plan user
  // watches — the 5-hour and the weekly remaining share — without the
  // provider name (the strip icon and the panel carry that). When several
  // providers report the same tier, the lowest remaining share wins so the
  // strip never hides a plan that is about to throttle.
  const remainingOf = (window: QuotaWindow): number | undefined => {
    const remaining = window.remainingPercent ?? (window.usedPercent === undefined ? undefined : 100 - window.usedPercent)
    return remaining === undefined || !Number.isFinite(remaining) ? undefined : Math.max(0, Math.min(100, remaining))
  }
  let fiveHour: number | undefined
  let weekly: number | undefined
  for (const item of ok) {
    for (const window of item.windows) {
      const remaining = remainingOf(window)
      if (remaining === undefined) continue
      if (window.tier === 'five_hour') fiveHour = fiveHour === undefined ? remaining : Math.min(fiveHour, remaining)
      else if (window.tier === 'weekly') weekly = weekly === undefined ? remaining : Math.min(weekly, remaining)
    }
  }
  const parts: string[] = []
  if (fiveHour !== undefined) parts.push(`${en ? '5h' : '5h'} ${Math.round(fiveHour)}%`)
  if (weekly !== undefined) parts.push(`${en ? 'wk' : '周'} ${Math.round(weekly)}%`)
  if (parts.length === 0) {
    // No timed windows (balances only): fall back to the provider's name.
    const first = ok[0]!
    return itemName(first).slice(0, 24)
  }
  return parts.join(' · ')
}

// ---------------------------------------------------------------------------
// Today's usage (sidebar summary) → native view
// ---------------------------------------------------------------------------

/** Compact token count: 1.2K / 3.4M, matching the web card's abbreviation. */
export function formatTokens(count: number): string {
  if (!Number.isFinite(count)) return '—'
  const abs = Math.abs(count)
  if (abs >= 1e9) return `${(count / 1e9).toFixed(1)}B`
  if (abs >= 1e6) return `${(count / 1e6).toFixed(1)}M`
  if (abs >= 1e3) return `${(count / 1e3).toFixed(1)}K`
  return String(Math.round(count))
}

function totalTokens(totals: UsageTotals): number {
  return totals.inputTokens + totals.outputTokens + totals.cacheReadTokens + totals.cacheWriteTokens
}

function cacheHitRate(totals: UsageTotals): number | undefined {
  const read = totals.cacheReadTokens
  const input = totals.inputTokens + read
  return input > 0 ? (read / input) * 100 : undefined
}

function formatCost(amount: number, currency: 'CNY' | 'USD'): string {
  if (!Number.isFinite(amount)) return '—'
  const symbol = currency === 'USD' ? '$' : '¥'
  return `${symbol}${amount.toFixed(2)}`
}

/**
 * Build the "today" usage view: request count, cost, tokens (in / out / cache
 * read / cache write), cache hit rate, top providers, budget progress and the
 * active peak-pricing schedule — the same numbers as the web sidebar card.
 */
export function buildNativeUsageView(summary: SidebarSummaryPayload | undefined): {
  view: View
  data: Record<string, unknown>
} {
  const data: Record<string, unknown> = {}
  const children: View[] = []
  const now = summary?.asOf ?? Date.now()
  data.ready = summary !== undefined
  children.push({
    type: 'emptyState',
    title: '暂无用量数据',
    subtitle: '发起一次对话后即可统计',
    style: { display: { $: 'data.ready' } },
  })
  if (summary !== undefined) {
    const { total, currency } = summary
    const hit = cacheHitRate(total)
    const tokens = totalTokens(total)
    data.requests = String(total.requests)
    data.cost = formatCost(summary.totalCost, currency)
    data.costTone = summary.costState === 'ready' ? undefined : 'muted'
    data.tokens = formatTokens(tokens)
    data.input = formatTokens(total.inputTokens)
    data.output = formatTokens(total.outputTokens)
    data.cacheRead = formatTokens(total.cacheReadTokens)
    data.cacheWrite = formatTokens(total.cacheWriteTokens)
    data.hit = hit === undefined ? '—' : `${hit.toFixed(1)}%`
    data.hitTone = hit === undefined ? 'muted' : hit >= 80 ? 'good' : hit >= 50 ? 'warn' : 'bad'
    data.day = summary.day
    children.push({
      type: 'row',
      children: [
        { type: 'metric', label: '今日请求', value: { $: 'data.requests' } },
        { type: 'metric', label: '今日费用', value: { $: 'data.cost' }, tone: { $: 'data.costTone' } },
      ],
    })
    children.push({
      type: 'row',
      children: [
        { type: 'metric', label: '总 Token', value: { $: 'data.tokens' } },
        { type: 'metric', label: '缓存命中', value: { $: 'data.hit' }, tone: { $: 'data.hitTone' } },
      ],
    })
    children.push({
      type: 'keyValue',
      items: [
        ['输入', { $: 'data.input' }],
        ['输出', { $: 'data.output' }],
        ['缓存读', { $: 'data.cacheRead' }],
        ['缓存写', { $: 'data.cacheWrite' }],
      ],
    })
    if (summary.topProviders.length > 0) {
      const providers = summary.topProviders.slice(0, 4)
      providers.forEach((provider, index) => {
        data[`prov.${index}.name`] = provider.displayName ?? provider.provider
        data[`prov.${index}.detail`] = `${formatTokens(provider.tokens)} · ${formatCost(provider.cost, currency)}`
        data[`prov.${index}.tone`] = provider.excluded === true ? 'muted' : undefined
      })
      children.push({
        type: 'list',
        items: providers.map((_provider, index) => ({
          title: { $: `data.prov.${index}.name` },
          subtitle: { $: `data.prov.${index}.detail` },
          ...(index === 0 ? { icon: 'chart' as const } : {}),
        })),
      })
    }
    const budget = summary.budget
    if (budget !== undefined && budget.periods.length > 0) {
      const periods = budget.periods.slice(0, 2)
      periods.forEach((period, index) => {
        const spent = period.spent ?? 0
        const percent = period.ratio !== null ? Math.min(100, period.ratio * 100) : 0
        data[`budget.${index}.percent`] = Math.round(percent)
        data[`budget.${index}.label`] = period.period === 'daily' ? '今日预算' : '本月预算'
        data[`budget.${index}.caption`] = period.spent === null
          ? '定价不可用'
 : `${formatCost(spent, currency)} / ${formatCost(period.limit, currency)}`
        data[`budget.${index}.tone`] = period.level === 'exceeded' ? 'bad' : period.level === 'warn' ? 'warn' : 'good'
      })
      children.push({ type: 'text', text: '预算', style: { weight: 'bold' } })
      children.push(...periods.map((_, index) => ({
        type: 'progress',
        value: { $: `data.budget.${index}.percent` },
        max: 100,
        label: { $: `data.budget.${index}.label` },
        caption: { $: `data.budget.${index}.caption` },
        tone: { $: `data.budget.${index}.tone` },
      })))
    }
    if (summary.peakSchedule !== undefined) {
      const status = peakScheduleStatus(summary.peakSchedule, now)
      const next = status.nextTransition
      data.peak = status.isPeak ? '峰时计价中' : '当前闲时'
      data.peakTone = status.isPeak ? 'warn' : 'good'
      data.peakCaption = next !== undefined
        ? `${next.toPeak ? '峰时' : '闲时'} ${formatClock(next.atMs)} 开始`
        : undefined
      children.push({ type: 'callout', text: { $: 'data.peak' }, tone: { $: 'data.peakTone' } })
      if (next !== undefined) {
        children.push({ type: 'text', text: { $: 'data.peakCaption' }, tone: 'muted' })
      }
    }
  }
  const view: View = {
    v: 2,
    type: 'stack',
    title: '今日用量',
    accent: 'app',
    children: [
      { type: 'actions', items: [{ label: '刷新', action: 'refresh' }] },
      ...children,
    ],
  }
  return { view, data }
}

function formatClock(epochMs: number): string {
  const at = new Date(epochMs)
  return `${String(at.getHours()).padStart(2, '0')}:${String(at.getMinutes()).padStart(2, '0')}`
}
