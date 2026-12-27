/**
 * Standalone dsh-go native entry (`@laoyuehanni/dsh-token-usage/dsh-go`).
 *
 * Kept as its own Cordis entry (rather than inside the main/quota entries) so
 * hosts without the dsh-go bridge never load this code, and so the dsh-go
 * plugin checker can load this entry in isolation.
 *
 * Data comes from the main plugin's `tokenUsageCore` service, which the
 * `token-usage-quota` entry feeds in-process and which exposes the sidebar
 * today-summary. Reading through the service (instead of the plugin's HTTP
 * routes) keeps the native surface off the host's browser-auth gate: those
 * routes answer 401 to any caller without a session cookie, and a native
 * handler has no cookie to present. No credentials or keys are read here.
 *
 * @module token-usage/quota/dsh-go-entry
 */

import type { Context } from '@deepseek-ai/cordis'
import type {} from '../context-health/contract.ts'
import type { QuotaOverviewPayload, SidebarSummaryPayload } from '../wire.ts'
import { buildNativeQuotaView, buildNativeStripText, buildNativeUsageView, type DshGoBridge } from './dsh-go.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    dshGo: DshGoBridge
  }
}

const INTERVAL_MS = 60_000
const EMPTY: QuotaOverviewPayload = { status: 'ok', fetchedAt: 0, intervalSec: 60, items: [] }

type CoreReader = {
  getQuotaOverview?: (options?: { forceRefresh?: boolean }) => Promise<QuotaOverviewPayload>
  getSidebarSummary?: (options?: { forceRefresh?: boolean }) => Promise<SidebarSummaryPayload | undefined>
}

function coreOf(nativeCtx: Context): CoreReader | undefined {
  return (typeof nativeCtx.get === 'function' ? nativeCtx.get('tokenUsageCore') : undefined) as CoreReader | undefined
}

async function readOverview(nativeCtx: Context, forceRefresh = false): Promise<QuotaOverviewPayload> {
  const core = coreOf(nativeCtx)
  if (typeof core?.getQuotaOverview !== 'function') return EMPTY
  try {
    const payload = await core.getQuotaOverview({ forceRefresh })
    return payload?.status === 'ok' || payload?.status === 'disabled' ? payload : EMPTY
  } catch {
    return EMPTY
  }
}

async function readUsage(nativeCtx: Context): Promise<SidebarSummaryPayload | undefined> {
  const core = coreOf(nativeCtx)
  if (typeof core?.getSidebarSummary !== 'function') return undefined
  try {
    return await core.getSidebarSummary()
  } catch {
    return undefined
  }
}

/**
 * Poll `read` every minute while mounted; `emit` receives each result. The
 * latest value is cached per feed key and emitted SYNCHRONOUSLY on subscribe,
 * so a panel opened mid-cycle paints real numbers in its first frame instead
 * of waiting for the bridge's one-second first-data window.
 */
const cache = new Map<string, unknown>()
function poll<T>(key: string, read: () => Promise<T>, toData: (value: T) => Record<string, unknown>, emit: (value: Record<string, unknown>) => void): () => void {
  let stopped = false
  const tick = async () => {
    const value = await read()
    if (stopped) return
    cache.set(key, value)
    emit(toData(value))
  }
  const cached = cache.get(key)
  if (cached !== undefined) emit(toData(cached as T))
  void tick()
  const timer = setInterval(() => void tick(), INTERVAL_MS)
  return () => { stopped = true; clearInterval(timer) }
}

export const name = 'token-usage-dsh-go'

export function apply(ctx: Context): void {
  // The native strip and panel exist only where the dsh-go bridge does. The
  // main plugin's core service is optional: without it the surfaces render the
  // honest empty state instead of failing to mount.
  ctx.inject(['dshGo'], (nativeCtx) => {
    const bridge = nativeCtx.dshGo

    bridge.strip('quota-strip', (_scope, emit, caps) => {
      const locale = typeof (caps as { locale?: unknown })?.locale === 'string'
        ? (caps as { locale: string }).locale
        : 'zh'
      return poll(
        'quota',
        () => readOverview(nativeCtx),
        (payload) => ({ text: buildNativeStripText(payload, locale) }),
        (value) => emit(value as { text: string }),
      )
    })

    bridge.panel('quota-panel', {
      view: () => buildNativeQuotaView(EMPTY).view,
      data: (_scope, emit) => poll(
        'quota',
        () => readOverview(nativeCtx),
        (payload) => buildNativeQuotaView(payload).data,
        emit,
      ),
      actions: {
        refresh: () => ({ refresh: true }),
      },
    })

    bridge.panel('usage-panel', {
      view: () => buildNativeUsageView(undefined).view,
      data: (_scope, emit) => poll(
        'usage',
        () => readUsage(nativeCtx),
        (summary) => buildNativeUsageView(summary).data,
        emit,
      ),
      actions: {
        refresh: () => ({ refresh: true }),
      },
    })
  })
}
