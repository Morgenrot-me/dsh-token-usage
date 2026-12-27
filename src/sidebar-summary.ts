/**
 * In-process "today" summary for non-HTTP consumers (the dsh-go native panel).
 *
 * `createStatsRoute`'s `fields=sidebar-summary` branch backs the web client's
 * resident sidebar card. The dsh-go native surface wants the same numbers but
 * cannot reach that route: the host's browser-auth gate answers 401 to any
 * caller without a session cookie, and a native handler has no cookie. This
 * module factors that computation out so both the route and the native panel
 * read one implementation — the route keeps its HTTP shell, the computation
 * lives here.
 *
 * @module token-usage/sidebar-summary
 */

import { consoleLogger, type LoggerLike } from './log.ts'
import { resolvePeakRuleFor } from './peak-rules.ts'
import { attachCosts, filterSummary } from './stats.ts'
import { createMetaStoreReader, loadAlertsStatsBase } from './stats-query.ts'
import { localDayAndMonthKeys } from './budget.ts'
import { evaluateGlobalBudget } from './budget-summary.ts'
import { activePeakScheduleOf, isProviderCostExcluded, type ActivePeakSchedule, type BudgetConfig, type BudgetSnapshot, type DisplayCurrency, type PeakRuleOverride, type SidebarSummaryPayload, type SidebarSummaryProviderItem } from './wire.ts'

/** The option subset the today summary reads; a thin view over {@link StatsRouteOptions}. */
export interface SidebarSummaryOptions {
  currency?: () => DisplayCurrency
  providerNames?: () => Promise<Readonly<Record<string, string>>>
  logger?: LoggerLike
  budgetConfig?: () => BudgetConfig | undefined
  excludedCostProviders?: () => ReadonlySet<string>
  providerCostMultipliers?: () => ReadonlyMap<string, number>
  peakRules?: () => readonly PeakRuleOverride[]
}

/**
 * Compute the today-only summary the sidebar card shows: today's totals and
 * cost, the global budget snapshot, the active peak schedule and the top
 * providers by tokens. Pure with respect to the data directory; safe to call
 * from any in-process consumer.
 * @param dataDir - the active data directory.
 * @param options - the live option readers (currency, budget, pricing exclusions).
 * @param scope - optional provider/model filter a caller already has selected.
 * @returns the same {@link SidebarSummaryPayload} the stats route serves.
 */
export async function readSidebarSummary(
  dataDir: string,
  options: SidebarSummaryOptions = {},
  scope: { provider?: string; model?: string } = {},
): Promise<SidebarSummaryPayload> {
  const logger = options.logger ?? consoleLogger
  const metaStoreOf = createMetaStoreReader(logger)
  const excludedCostProviders = options.excludedCostProviders?.()
  const providerCostMultipliers = options.providerCostMultipliers?.()
  const peakRules = options.peakRules?.()
  const asOf = Date.now()
  const { context, whole } = await loadAlertsStatsBase({
    dataDir,
    isCurrentDir: () => true,
    metaStoreOf,
    scope: 'self',
    includeChildren: false,
    sessionIds: [],
    childGroups: [],
    needAllRecords: false,
    ...(excludedCostProviders !== undefined ? { excludedCostProviders } : {}),
    ...(peakRules !== undefined ? { peakRules } : {}),
    nowMs: asOf,
    logger,
  })
  const currency = options.currency?.() ?? 'CNY'
  const { day } = localDayAndMonthKeys(asOf)
  const todaySummary = attachCosts(
    {
      ...filterSummary(whole, day, day, undefined, context.canonical),
      ...(whole.costState !== undefined ? { costState: whole.costState } : {}),
    },
    context.table,
    context.canonical,
    context,
    excludedCostProviders,
    providerCostMultipliers,
  )
  const providerNames = options.providerNames !== undefined
    ? await options.providerNames().catch(() => undefined)
    : undefined
  const budget = evaluateGlobalBudget(
    whole,
    context,
    options.budgetConfig?.(),
    currency,
    asOf,
    excludedCostProviders,
    providerNames,
    providerCostMultipliers,
  )
  let peakSchedule: ActivePeakSchedule | undefined
  if (context.available) {
    const tryResolveSchedule = (rawModel: string, provider?: string): ActivePeakSchedule | undefined => {
      if (rawModel === '' || isProviderCostExcluded(provider, excludedCostProviders)) return undefined
      const rules = context.ratesForModel(rawModel, provider)
      if (rules === undefined) return undefined
      const modelId = context.resolveModel(rawModel).modelId ?? rawModel
      const matchedRule = resolvePeakRuleFor(context.peakRules, provider, modelId, rawModel)
      const scopedProvider = matchedRule?.provider !== undefined ? provider : undefined
      return activePeakScheduleOf(modelId, rules, asOf, scopedProvider)
    }
    if (scope.model !== undefined) {
      peakSchedule = tryResolveSchedule(scope.model, scope.provider)
    }
    if (peakSchedule === undefined) {
      const rateCandidates = todaySummary.rateRows.length > 0 ? todaySummary.rateRows : whole.rateRows
      const seen = new Set<string>()
      const ranked = [...rateCandidates].sort((a, b) => {
        const ta = a.totals.inputTokens + a.totals.outputTokens + a.totals.cacheReadTokens + a.totals.cacheWriteTokens
        const tb = b.totals.inputTokens + b.totals.outputTokens + b.totals.cacheReadTokens + b.totals.cacheWriteTokens
        return tb - ta
      })
      for (const row of ranked) {
        const key = `${row.provider ?? ''}\0${row.model}`
        if (seen.has(key)) continue
        seen.add(key)
        const found = tryResolveSchedule(row.model, row.provider)
        if (found !== undefined) {
          peakSchedule = found
          break
        }
      }
    }
  }
  const nonEmptyProviders = todaySummary.byProvider.filter(row => row.provider !== '')
  const sortedProviders = [...nonEmptyProviders].sort((a, b) => {
    if (todaySummary.costState === 'ready' && b.cost !== a.cost) return b.cost - a.cost
    const ta = a.totals.inputTokens + a.totals.outputTokens + a.totals.cacheReadTokens + a.totals.cacheWriteTokens
    const tb = b.totals.inputTokens + b.totals.outputTokens + b.totals.cacheReadTokens + b.totals.cacheWriteTokens
    return tb - ta || b.totals.requests - a.totals.requests
  })
  const topProviders: SidebarSummaryProviderItem[] = sortedProviders.slice(0, 3).map((row) => {
    const displayName = providerNames?.[row.provider]
    const excluded = isProviderCostExcluded(row.provider, excludedCostProviders)
    return {
      provider: row.provider,
      ...(displayName !== undefined && displayName !== '' ? { displayName } : {}),
      tokens: row.totals.inputTokens + row.totals.outputTokens + row.totals.cacheReadTokens + row.totals.cacheWriteTokens,
      cost: row.cost,
      ...(excluded ? { excluded: true as const } : {}),
    }
  })
  const budgetSnapshot: BudgetSnapshot | undefined = budget
  return {
    scope: 'sidebar-summary',
    asOf,
    day,
    total: todaySummary.total,
    totalCost: todaySummary.totalCost,
    ...(todaySummary.excludedProviderCount !== undefined && todaySummary.excludedProviderCount > 0
      ? {
        excludedProviderCount: todaySummary.excludedProviderCount,
        ...(todaySummary.excludedCost !== undefined ? { excludedCost: todaySummary.excludedCost } : {}),
      }
      : {}),
    costState: todaySummary.costState,
    currency,
    usdExchangeRate: context.usdExchangeRate,
    ...(budgetSnapshot !== undefined ? { budget: budgetSnapshot } : {}),
    ...(peakSchedule !== undefined ? { peakSchedule } : {}),
    topProviders,
    totalProviderCount: nonEmptyProviders.length,
  }
}
