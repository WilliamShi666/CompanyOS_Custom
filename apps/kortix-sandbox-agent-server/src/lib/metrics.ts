/**
 * Lightweight dependency-free Prometheus exposition for kortixd (`shared` layer).
 * Label cardinality is strictly bounded: unknown harness or tool names collapse
 * to `other`, and session/message/account identifiers are never emitted.
 */

const TOOL_DURATION_BUCKETS = [0.01, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60, 120]

const KNOWN_HARNESSES = new Set([
  'pi',
  'pi-minimal',
  'claude-code',
  'codex',
  'deepseek-harness',
  'hermes',
])

const KNOWN_TOOLS = new Set([
  'bash',
  'read',
  'write',
  'edit',
  'glob',
  'grep',
  'question',
  'agent',
  'task',
  'workflow',
  'codemode',
  'send_message',
  'web_search',
  'image_search',
  'scrape_webpage',
  'memory',
  'show',
  'image_gen',
])

type Labels = Record<string, string>

function escapeLabel(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/\n/g, '\\n').replace(/"/g, '\\"')
}

function seriesKey(labels: Labels): string {
  return Object.keys(labels)
    .sort()
    .map((key) => `${key}="${escapeLabel(labels[key] ?? '')}"`)
    .join(',')
}

export class Counter {
  private readonly values = new Map<string, { labels: Labels; value: number }>()

  constructor(
    readonly name: string,
    readonly help: string,
  ) {}

  inc(labels: Labels = {}, by = 1): void {
    if (!Number.isFinite(by) || by < 0) return
    const key = seriesKey(labels)
    const current = this.values.get(key)
    if (current) current.value += by
    else this.values.set(key, { labels, value: by })
  }

  clear(): void {
    this.values.clear()
  }

  render(): string {
    const lines = [`# HELP ${this.name} ${this.help}`, `# TYPE ${this.name} counter`]
    for (const { labels, value } of this.values.values()) {
      const lbl = seriesKey(labels)
      lines.push(lbl ? `${this.name}{${lbl}} ${value}` : `${this.name} ${value}`)
    }
    return lines.join('\n')
  }
}

export class Gauge {
  private readonly values = new Map<string, { labels: Labels; value: number }>()

  constructor(
    readonly name: string,
    readonly help: string,
  ) {}

  set(value: number, labels: Labels = {}): void {
    if (!Number.isFinite(value)) return
    this.values.set(seriesKey(labels), { labels, value })
  }

  clear(): void {
    this.values.clear()
  }

  render(): string {
    const lines = [`# HELP ${this.name} ${this.help}`, `# TYPE ${this.name} gauge`]
    for (const { labels, value } of this.values.values()) {
      const lbl = seriesKey(labels)
      lines.push(lbl ? `${this.name}{${lbl}} ${value}` : `${this.name} ${value}`)
    }
    return lines.join('\n')
  }
}

export class Histogram {
  private readonly series = new Map<string, { labels: Labels; counts: number[]; sum: number; count: number }>()

  constructor(
    readonly name: string,
    readonly help: string,
    readonly buckets: readonly number[] = TOOL_DURATION_BUCKETS,
  ) {}

  observe(value: number, labels: Labels = {}): void {
    if (!Number.isFinite(value) || value < 0) return
    const key = seriesKey(labels)
    let entry = this.series.get(key)
    if (!entry) {
      entry = { labels, counts: new Array<number>(this.buckets.length).fill(0), sum: 0, count: 0 }
      this.series.set(key, entry)
    }
    entry.sum += value
    entry.count += 1
    for (let i = 0; i < this.buckets.length; i += 1) {
      if (value <= this.buckets[i]!) entry.counts[i]! += 1
    }
  }

  clear(): void {
    this.series.clear()
  }

  render(): string {
    const lines = [`# HELP ${this.name} ${this.help}`, `# TYPE ${this.name} histogram`]
    for (const entry of this.series.values()) {
      const base = seriesKey(entry.labels)
      for (let i = 0; i < this.buckets.length; i += 1) {
        const le = `le="${this.buckets[i]}"`
        lines.push(`${this.name}_bucket{${base ? `${base},` : ''}${le}} ${entry.counts[i]}`)
      }
      lines.push(`${this.name}_bucket{${base ? `${base},` : ''}le="+Inf"} ${entry.count}`)
      lines.push(base ? `${this.name}_sum{${base}} ${entry.sum}` : `${this.name}_sum ${entry.sum}`)
      lines.push(base ? `${this.name}_count{${base}} ${entry.count}` : `${this.name}_count ${entry.count}`)
    }
    return lines.join('\n')
  }
}

const harnessRestartsTotal = new Counter(
  'kortixd_harness_restarts_total',
  'Total harness runtime restarts by harness identifier.',
)

const toolDurationSeconds = new Histogram(
  'kortixd_tool_duration_seconds',
  'Tool execution duration in seconds by tool and outcome.',
  TOOL_DURATION_BUCKETS,
)

const cgroupWorkingSetRatio = new Gauge(
  'kortixd_cgroup_working_set_ratio',
  'Cgroup memory working-set ratio relative to the configured limit (0 to 1).',
)

const journalDirtyEntries = new Gauge(
  'kortixd_journal_dirty_entries',
  'Pending unacknowledged entries in the session log journal dirty set.',
)

const supervisedProcesses = new Gauge(
  'kortixd_supervised_processes',
  'Active external harness process groups tracked by HarnessSupervisor.',
)

function initDefaultGauges(): void {
  cgroupWorkingSetRatio.set(0)
  journalDirtyEntries.set(0)
  supervisedProcesses.set(0)
}

initDefaultGauges()

export function normalizeHarnessLabel(harnessId: string | undefined): string {
  const normalized = (harnessId ?? '').trim().toLowerCase()
  return KNOWN_HARNESSES.has(normalized) ? normalized : 'other'
}

export function normalizeToolLabel(toolName: string | undefined): string {
  const normalized = (toolName ?? '').trim().toLowerCase()
  return KNOWN_TOOLS.has(normalized) ? normalized : 'other'
}

export function recordHarnessRestart(harnessId: string | undefined): void {
  harnessRestartsTotal.inc({ harness: normalizeHarnessLabel(harnessId) })
}

export function observeToolDuration(seconds: number, toolName: string | undefined, isError = false): void {
  toolDurationSeconds.observe(seconds, {
    tool: normalizeToolLabel(toolName),
    status: isError ? 'error' : 'ok',
  })
}

export function setCgroupWorkingSetRatio(ratio: number | null | undefined): void {
  if (typeof ratio !== 'number' || !Number.isFinite(ratio)) return
  cgroupWorkingSetRatio.set(Math.min(1, Math.max(0, ratio)))
}

export function setJournalDirtyEntries(count: number): void {
  if (!Number.isFinite(count) || count < 0) return
  journalDirtyEntries.set(Math.floor(count))
}

export function setSupervisedProcesses(count: number): void {
  if (!Number.isFinite(count) || count < 0) return
  supervisedProcesses.set(Math.floor(count))
}

export function renderPrometheusMetrics(): string {
  return (
    [
      harnessRestartsTotal.render(),
      toolDurationSeconds.render(),
      cgroupWorkingSetRatio.render(),
      journalDirtyEntries.render(),
      supervisedProcesses.render(),
    ].join('\n\n') + '\n'
  )
}

/** Test seam: reset all counters, histograms, and gauges between test runs. */
export function resetMetricsForTests(): void {
  harnessRestartsTotal.clear()
  toolDurationSeconds.clear()
  cgroupWorkingSetRatio.clear()
  journalDirtyEntries.clear()
  supervisedProcesses.clear()
  initDefaultGauges()
}
