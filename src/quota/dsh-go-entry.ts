/**
 * Standalone dsh-go native entry (`@laoyuehanni/dsh-token-usage/dsh-go`).
 *
 * Kept as its own Cordis entry (rather than inside the main/quota entries) so
 * hosts without the dsh-go bridge never load this code, and so the dsh-go
 * plugin checker can load this entry in isolation. All quota computation is
 * delegated to the running `token-usage-quota` entry through the host's
 * in-process `tokenUsageCore` service; no HTTP route, credentials or keys are
 * read here.
 *
 * @module token-usage/quota/dsh-go-entry
 */

import type { Context } from '@deepseek-ai/cordis'
import type {} from '../context-health/contract.ts'
import type { QuotaOverviewPayload } from '../wire.ts'
import { buildNativeQuotaView, buildNativeStripText, type DshGoBridge } from './dsh-go.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    dshGo: DshGoBridge
  }
}

const INTERVAL_MS = 60_000
const EMPTY: QuotaOverviewPayload = { status: 'ok', fetchedAt: 0, intervalSec: 60, items: [] }

type CoreReader = {
  getQuotaOverview?: (options?: { forceRefresh?: boolean }) => Promise<QuotaOverviewPayload>
}

async function readOverview(nativeCtx: Context, forceRefresh = false): Promise<QuotaOverviewPayload> {
  const core = (typeof nativeCtx.get === 'function' ? nativeCtx.get('tokenUsageCore') : undefined) as CoreReader | undefined
  if (typeof core?.getQuotaOverview !== 'function') return EMPTY
  try {
    const payload = await core.getQuotaOverview({ forceRefresh })
    return payload?.status === 'ok' || payload?.status === 'disabled' ? payload : EMPTY
  } catch {
    return EMPTY
  }
}

export const name = 'token-usage-dsh-go'

export function apply(ctx: Context): void {
  ctx.inject(['dshGo'], (nativeCtx) => {
    const bridge = nativeCtx.dshGo

    const fetchText = async (locale: string): Promise<string> => {
      const payload = await readOverview(nativeCtx)
      return buildNativeStripText(payload, locale)
    }

    bridge.strip('quota-strip', (_scope, emit, caps) => {
      let stopped = false
      const locale = typeof (caps as { locale?: unknown })?.locale === 'string'
        ? (caps as { locale: string }).locale
        : 'zh'
      const tick = async () => {
        const text = await fetchText(locale)
        if (stopped) return
        emit({ text })
      }
      void tick()
      const timer = setInterval(() => void tick(), INTERVAL_MS)
      return () => { stopped = true; clearInterval(timer) }
    })

    bridge.panel('quota-panel', {
      view: () => buildNativeQuotaView(EMPTY).view,
      data: (_scope, emit) => {
        let stopped = false
        const tick = async (forceRefresh = false) => {
          const payload = await readOverview(nativeCtx, forceRefresh)
          if (stopped) return
          emit(buildNativeQuotaView(payload).data)
        }
        void tick()
        const timer = setInterval(() => void tick(), INTERVAL_MS)
        return () => { stopped = true; clearInterval(timer) }
      },
      actions: {
        refresh: () => ({ refresh: true }),
      },
    })
  })
}
