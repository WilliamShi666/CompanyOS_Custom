/**
 * `GET /kortix/metrics` — Prometheus text-format daemon metrics.
 * Same auth gate as `/kortix/diag` and `/kortix/logs`: service bearer or verified user context.
 */
import { Hono } from 'hono'
import type { Config } from '@/lib/config/config'
import type { ResourceMonitor } from '@/services/resources/resources'
import { KORTIX_USER_CONTEXT_HEADER, verifyKortixUserContext } from '@/lib/kortix-api/kortix-user-context'
import { logger } from '@/lib/log/logger'
import { renderPrometheusMetrics, setCgroupWorkingSetRatio } from '@/lib/metrics'

function bearerToken(header: string | undefined): string | null {
  if (!header?.startsWith('Bearer ')) return null
  return header.slice('Bearer '.length).trim() || null
}

export function createMetricsRouter(
  cfg: Config,
  resources?: () => ResourceMonitor | null,
): Hono {
  const router = new Hono()

  router.get('/', (c) => {
    if (!cfg.sandboxToken) {
      return c.json({ error: 'daemon not configured', detail: 'KORTIX_TOKEN unset' }, 503)
    }
    const serviceAuthenticated = bearerToken(c.req.header('Authorization')) === cfg.sandboxToken
    if (!serviceAuthenticated) {
      const auth = verifyKortixUserContext(c.req.header(KORTIX_USER_CONTEXT_HEADER), cfg.sandboxToken)
      if (!auth.ok) {
        logger.warn('[metrics] reject', { reason: auth.reason })
        return c.json({ error: 'unauthorized', reason: auth.reason }, 401)
      }
    }

    const latest = resources?.()?.latest()
    if (latest) {
      const ratio =
        latest.cgroup.workingSetMb !== null && latest.cgroup.maxMb !== null && latest.cgroup.maxMb > 0
          ? latest.cgroup.workingSetMb / latest.cgroup.maxMb
          : latest.cgroup.usedPct !== null
            ? latest.cgroup.usedPct / 100
            : null
      setCgroupWorkingSetRatio(ratio)
    }

    return c.text(renderPrometheusMetrics(), 200, {
      'content-type': 'text/plain; version=0.0.4; charset=utf-8',
      'cache-control': 'no-store',
    })
  })

  return router
}
