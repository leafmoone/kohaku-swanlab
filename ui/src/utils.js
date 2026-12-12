/**
 * Pure functional utilities for kohaku-swanlab UI.
 * All parameters are declared explicitly with no default parameter values.
 */

export const RUN_PALETTE = Object.freeze([
  "#3b82f6",
  "#10b981",
  "#f59e0b",
  "#ef4444",
  "#8b5cf6",
  "#06b6d4",
])

export const MAX_COMPARE_RUNS = 6

const PRIORITY_METRIC_PATTERNS = [
  /^loss$/i,
  /^train[/_.-]?loss$/i,
  /^val[/_.-]?loss$/i,
  /^eval[/_.-]?loss$/i,
  /^lr$/i,
  /^learning[/_.-]?rate$/i,
  /loss/i,
  /acc|accuracy/i,
]

/**
 * Clamp a numeric input within [min, max], returning fallback when invalid.
 */
export function clampNumber(value, min, max, fallback) {
  const num = Number(value)
  if (!Number.isFinite(num)) return fallback
  if (num < min) return min
  if (num > max) return max
  return num
}

/**
 * Compute bias-corrected Exponential Moving Average (EMA) over [{ step, value }] points.
 * Smoothing factor is in [0, 0.99]; 0 returns the raw finite points unchanged.
 */
export function computeEmaSeries(points, smoothing) {
  if (!Array.isArray(points) || points.length === 0) return []
  const beta = clampNumber(smoothing, 0, 0.99, 0)
  const result = []
  let ema = 0
  let count = 0

  for (let i = 0; i < points.length; i += 1) {
    const pt = points[i]
    if (!pt || typeof pt !== "object") continue
    const step = Number(pt.step)
    if (!Number.isFinite(step)) continue
    if (pt.value === null || pt.value === undefined || pt.value === "") {
      result.push({ step, raw: null, smoothed: null })
      continue
    }
    const rawVal = Number(pt.value)
    if (!Number.isFinite(rawVal)) {
      result.push({ step, raw: null, smoothed: null })
      continue
    }

    if (beta <= 0.001) {
      result.push({ step, raw: rawVal, smoothed: rawVal })
      continue
    }

    count += 1
    ema = beta * ema + (1 - beta) * rawVal
    const correction = 1 - Math.pow(beta, count)
    const smoothed = correction > 1e-9 ? ema / correction : rawVal
    result.push({ step, raw: rawVal, smoothed })
  }
  return result
}

/**
 * Pick default metric keys prioritizing loss, val_loss, lr, and accuracy metrics.
 */
export function selectDefaultMetricKeys(availableKeys, maxCount) {
  if (!Array.isArray(availableKeys) || availableKeys.length === 0) return []
  const limit = Math.max(1, Math.min(8, Number(maxCount) || 4))
  const unique = []
  const seen = new Set()
  for (const key of availableKeys) {
    if (typeof key === "string" && key.trim() && !seen.has(key)) {
      seen.add(key)
      unique.push(key)
    }
  }
  const scored = unique.map((key, idx) => {
    let rank = PRIORITY_METRIC_PATTERNS.length + 1
    for (let p = 0; p < PRIORITY_METRIC_PATTERNS.length; p += 1) {
      if (PRIORITY_METRIC_PATTERNS[p].test(key)) {
        rank = p
        break
      }
    }
    return { key, rank, idx }
  })
  scored.sort((a, b) => (a.rank !== b.rank ? a.rank - b.rank : a.idx - b.idx))
  return scored.slice(0, limit).map((item) => item.key)
}

/**
 * Build an SVG polyline "points" attribute string for a compact sparkline.
 */
export function buildSparklinePoints(values, width, height, padding) {
  if (!Array.isArray(values) || values.length === 0) return ""
  const clean = values.map((v) => Number(v)).filter((v) => Number.isFinite(v))
  if (clean.length === 0) return ""
  const w = Math.max(10, Number(width) || 64)
  const h = Math.max(8, Number(height) || 20)
  const pad = Math.max(1, Number(padding) || 2)
  const innerW = w - pad * 2
  const innerH = h - pad * 2
  let minVal = clean[0]
  let maxVal = clean[0]
  for (let i = 1; i < clean.length; i += 1) {
    if (clean[i] < minVal) minVal = clean[i]
    if (clean[i] > maxVal) maxVal = clean[i]
  }
  const span = maxVal - minVal
  if (clean.length === 1) {
    const midY = (h / 2).toFixed(1)
    return `${pad.toFixed(1)},${midY} ${(w - pad).toFixed(1)},${midY}`
  }
  const coords = []
  for (let i = 0; i < clean.length; i += 1) {
    const x = pad + (i / (clean.length - 1)) * innerW
    const normY = span > 1e-12 ? (clean[i] - minVal) / span : 0.5
    const y = pad + (1 - normY) * innerH
    coords.push(`${x.toFixed(1)},${y.toFixed(1)}`)
  }
  return coords.join(" ")
}

/**
 * Format a run step value, preserving 0 while rendering missing/invalid steps as an em-dash.
 */
export function formatRunStep(step) {
  if (step === null || step === undefined || step === "") return "—"
  const num = Number(step)
  if (!Number.isFinite(num)) return "—"
  return String(Math.round(num))
}

/**
 * Format a numeric metric value cleanly for tables, tooltips, and axis ticks.
 */
export function formatMetricValue(value) {
  if (value === null || value === undefined || value === "") return "--"
  if (typeof value === "number") {
    if (Number.isNaN(value)) return "NaN"
    if (!Number.isFinite(value)) return value > 0 ? "+Inf" : "-Inf"
    const abs = Math.abs(value)
    if (abs === 0) return "0"
    if (abs >= 1e5 || abs < 1e-3) return value.toExponential(2)
    if (abs >= 100) return value.toFixed(2)
    if (abs >= 1) return value.toFixed(4)
    return value.toFixed(5)
  }
  return String(value)
}

/**
 * Format a config cell value into compact readable text.
 */
export function formatConfigValue(value) {
  if (value === null || value === undefined) return "--"
  if (typeof value === "boolean") return value ? "true" : "false"
  if (typeof value === "number") return String(value)
  if (typeof value === "string") return value
  try {
    return JSON.stringify(value)
  } catch (_err) {
    return String(value)
  }
}

/**
 * Resolve the canonical backend project source ("local" | "cloud").
 */
export function resolveProjectSource(project) {
  return project && project.source === "cloud" ? "cloud" : "local"
}

/**
 * Resolve the canonical backend project identifier (preferring id, then path, then name).
 */
export function resolveProjectKey(project) {
  if (!project || typeof project !== "object") return ""
  if (typeof project.id === "string" && project.id.trim()) return project.id.trim()
  if (typeof project.path === "string" && project.path.trim()) return project.path.trim()
  if (typeof project.name === "string" && project.name.trim()) return project.name.trim()
  return ""
}

/**
 * Build a composite source-scoped project key ("source:projectKey") to prevent local/cloud collisions.
 */
export function makeCompositeProjectKey(source, projectKey) {
  const cleanKey = typeof projectKey === "string" ? projectKey.trim() : ""
  if (!cleanKey) return ""
  const cleanSource = source === "cloud" ? "cloud" : source === "local" ? "local" : ""
  return cleanSource ? `${cleanSource}:${cleanKey}` : cleanKey
}

/**
 * Parse a composite project key back into { source, projectKey }.
 */
export function parseCompositeProjectKey(compositeKey) {
  if (typeof compositeKey !== "string" || !compositeKey.trim()) {
    return { source: "", projectKey: "" }
  }
  const trimmed = compositeKey.trim()
  if (trimmed.startsWith("local:")) {
    return { source: "local", projectKey: trimmed.slice(6).trim() }
  }
  if (trimmed.startsWith("cloud:")) {
    return { source: "cloud", projectKey: trimmed.slice(6).trim() }
  }
  return { source: "", projectKey: trimmed }
}

/**
 * Resolve the composite key directly from a project record.
 */
export function resolveCompositeProjectKey(project) {
  const key = resolveProjectKey(project)
  if (!key) return ""
  return makeCompositeProjectKey(resolveProjectSource(project), key)
}

/**
 * Format a run state label consistently in uppercase regardless of backend casing.
 */
export function formatRunState(rawState) {
  if (typeof rawState !== "string" || !rawState.trim()) return "UNKNOWN"
  return rawState.trim().toUpperCase()
}

/**
 * Normalize a semantic badge tone ("ok" | "warn" | "danger") from alertLevel and run state.
 */
export function resolveRunBadgeTone(rawAlertLevel, rawState) {
  const alert = typeof rawAlertLevel === "string" ? rawAlertLevel.trim().toLowerCase() : ""
  if (alert === "danger" || alert === "error") return "danger"
  if (alert === "warn" || alert === "warning") return "warn"
  const state = typeof rawState === "string" ? rawState.trim().toLowerCase() : ""
  if (state === "stopped") return "ok"
  if (state === "crashed" || state === "aborted" || state === "failed") return "danger"
  return "ok"
}

/**
 * Format compact dock badge label for v2-dock ("ksl-status-pill--dock") while keeping full text in tooltip.
 * Returns "!N" when crashed > 0, "N" when running > 0, or "" when idle.
 */
export function formatCompactSwanLabDockBadge(summary) {
  if (!summary || typeof summary !== "object") return ""
  const crashed = Number(summary.crashed_count ?? summary.recent_crashed_count) || 0
  const running = Number(summary.running_count) || 0
  if (crashed > 0) return `!${crashed}`
  if (running > 0) return String(running)
  return ""
}

/**
 * Flatten backend diagnostics whether provided as a run_id-keyed dictionary
 * ({ [run_id]: { level, findings: [{ kind, severity, metric, step, detail }] } })
 * or as a legacy array of finding objects.
 */
export function flattenDiagnostics(rawDiagnostics, runs) {
  const runNameMap = new Map()
  if (Array.isArray(runs)) {
    for (const r of runs) {
      if (r && r.run_id) runNameMap.set(r.run_id, r.name || r.run_id)
    }
  }
  const results = []
  if (Array.isArray(rawDiagnostics)) {
    for (const item of rawDiagnostics) {
      if (!item || typeof item !== "object") continue
      const runId = item.run_id || ""
      results.push({
        run_id: runId,
        run_name: item.run_name || runNameMap.get(runId) || runId,
        severity: String(item.severity || item.level || "warn").toLowerCase(),
        kind: item.kind || item.type || "ALERT",
        metric_key: item.metric || item.metric_key || "",
        step: item.step !== undefined ? item.step : null,
        message: item.detail || item.message || item.summary || "",
      })
    }
    return results
  }
  if (rawDiagnostics && typeof rawDiagnostics === "object") {
    for (const [runId, entry] of Object.entries(rawDiagnostics)) {
      if (!entry || typeof entry !== "object") continue
      const findings = Array.isArray(entry.findings) ? entry.findings : []
      const runName = runNameMap.get(runId) || runId
      for (const f of findings) {
        if (!f || typeof f !== "object") continue
        results.push({
          run_id: runId,
          run_name: runName,
          severity: String(f.severity || entry.level || "warn").toLowerCase(),
          kind: f.kind || f.type || "ALERT",
          metric_key: f.metric || f.metric_key || "",
          step: f.step !== undefined ? f.step : null,
          message: f.detail || f.message || f.summary || "",
        })
      }
    }
  }
  return results
}

/**
 * Build filtered hyperparameter diff rows across compared runs.
 * Supports both structured backend entries ({ key, changed, values: { [run_id]: val } })
 * and legacy string key arrays paired with run.config dictionaries.
 */
export function buildConfigDiffRows(runs, configDiff, diffOnly, searchQuery) {
  if (!Array.isArray(runs) || runs.length === 0) return []
  const query = typeof searchQuery === "string" ? searchQuery.trim().toLowerCase() : ""

  const rawAll = configDiff && Array.isArray(configDiff.all_keys) ? configDiff.all_keys : []
  const rawChanged =
    configDiff && Array.isArray(configDiff.changed_keys) ? configDiff.changed_keys : []

  const hasStructuredEntries =
    rawAll.some((item) => item && typeof item === "object" && typeof item.key === "string") ||
    rawChanged.some((item) => item && typeof item === "object" && typeof item.key === "string")

  if (hasStructuredEntries) {
    const changedKeySet = new Set()
    for (const item of rawChanged) {
      if (typeof item === "string") changedKeySet.add(item)
      else if (item && typeof item === "object" && typeof item.key === "string") {
        changedKeySet.add(item.key)
      }
    }

    const sourceRows = rawAll.length > 0 ? rawAll : rawChanged
    const rows = []
    for (const entry of sourceRows) {
      if (!entry || typeof entry !== "object" || typeof entry.key !== "string") continue
      const key = entry.key
      const valMap = entry.values && typeof entry.values === "object" ? entry.values : {}
      const formatted = runs.map((run) => formatConfigValue(valMap[run.run_id]))
      const computedDiff = new Set(formatted).size > 1
      const isChanged =
        typeof entry.changed === "boolean"
          ? entry.changed
          : changedKeySet.has(key) || computedDiff

      if (diffOnly && !isChanged) continue
      if (query && !key.toLowerCase().includes(query)) continue

      rows.push({
        key,
        isChanged,
        values: formatted,
      })
    }
    return rows
  }

  const changedSet = new Set(rawChanged.filter((k) => typeof k === "string"))
  const keySet = new Set(rawAll.filter((k) => typeof k === "string"))
  for (const run of runs) {
    if (run && run.config && typeof run.config === "object") {
      for (const k of Object.keys(run.config)) {
        keySet.add(k)
      }
    }
  }

  const rows = []
  for (const key of Array.from(keySet).sort()) {
    const values = runs.map((run) => {
      if (!run || !run.config || typeof run.config !== "object") return undefined
      return run.config[key]
    })
    const formatted = values.map((v) => formatConfigValue(v))
    const computedDiff = new Set(formatted).size > 1
    const isChanged = changedSet.has(key) || computedDiff

    if (diffOnly && !isChanged) continue
    if (query && !key.toLowerCase().includes(query)) continue

    rows.push({
      key,
      isChanged,
      values: formatted,
    })
  }
  return rows
}

/**
 * Build summary metric comparison rows (latest / min / max) across compared runs.
 * Prefers backend compare curves[key][run_id].stats and falls back to raw run.summary[key].
 */
export function buildSummaryMetricRows(runs, availableScalarKeys, curves, rawRuns, searchQuery) {
  if (!Array.isArray(runs) || runs.length === 0) return []
  const keys = Array.isArray(availableScalarKeys) ? availableScalarKeys : []
  const query = typeof searchQuery === "string" ? searchQuery.trim().toLowerCase() : ""
  const rawRunMap = new Map()
  if (Array.isArray(rawRuns)) {
    for (const r of rawRuns) {
      if (r && r.run_id) rawRunMap.set(r.run_id, r)
    }
  }
  const curveMap = curves && typeof curves === "object" ? curves : null

  const rows = []
  for (const key of keys) {
    if (typeof key !== "string") continue
    if (query && !key.toLowerCase().includes(query)) continue
    const metricCurves = curveMap && curveMap[key] && typeof curveMap[key] === "object" ? curveMap[key] : null
    const cells = runs.map((run) => {
      const curveEntry = metricCurves ? metricCurves[run.run_id] : null
      const stats = curveEntry && typeof curveEntry === "object" && !Array.isArray(curveEntry) ? curveEntry.stats : null
      if (stats && typeof stats === "object") {
        return {
          latest: formatMetricValue(stats.latest ?? stats.last ?? stats.value),
          min: formatMetricValue(stats.min),
          max: formatMetricValue(stats.max),
        }
      }
      const rawRun = rawRunMap.get(run.run_id)
      const summary =
        (run && run.summary && typeof run.summary === "object" ? run.summary[key] : undefined) ??
        (rawRun && rawRun.summary && typeof rawRun.summary === "object" ? rawRun.summary[key] : undefined)
      if (summary && typeof summary === "object") {
        return {
          latest: formatMetricValue(summary.latest ?? summary.last ?? summary.value),
          min: formatMetricValue(summary.min),
          max: formatMetricValue(summary.max),
        }
      }
      if (summary !== null && summary !== undefined) {
        const text = formatMetricValue(summary)
        return { latest: text, min: "--", max: "--" }
      }
      return { latest: "--", min: "--", max: "--" }
    })
    rows.push({ key, cells })
  }
  return rows
}

/**
 * Resolve the index of currentStep inside sorted availableSteps, clamped to bounds.
 */
export function resolveStepIndex(availableSteps, currentStep) {
  if (!Array.isArray(availableSteps) || availableSteps.length === 0) return -1
  if (currentStep === null || currentStep === undefined) return availableSteps.length - 1
  const target = Number(currentStep)
  if (!Number.isFinite(target)) return availableSteps.length - 1
  const exact = availableSteps.indexOf(target)
  if (exact >= 0) return exact
  let nearestIdx = 0
  let nearestDist = Math.abs(availableSteps[0] - target)
  for (let i = 1; i < availableSteps.length; i += 1) {
    const dist = Math.abs(availableSteps[i] - target)
    if (dist < nearestDist) {
      nearestDist = dist
      nearestIdx = i
    }
  }
  return nearestIdx
}

/**
 * Return the step value offset by delta (-1 or +1) clamped inside availableSteps.
 */
export function stepAtOffset(availableSteps, currentStep, delta) {
  if (!Array.isArray(availableSteps) || availableSteps.length === 0) return null
  const idx = resolveStepIndex(availableSteps, currentStep)
  const nextIdx = Math.max(0, Math.min(availableSteps.length - 1, idx + delta))
  return availableSteps[nextIdx]
}

/**
 * Resolve a sample media URL against the extension API base when relative.
 */
export function resolveSampleMediaUrl(apiBase, rawUrl) {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) return ""
  const trimmed = rawUrl.trim()
  if (/^https?:\/\//i.test(trimmed) || /^data:/i.test(trimmed) || trimmed.startsWith("/api/")) {
    return trimmed
  }
  const base = typeof apiBase === "string" ? apiBase.replace(/\/+$/, "") : ""
  if (!base) return trimmed
  return trimmed.startsWith("/") ? `${base}${trimmed}` : `${base}/${trimmed}`
}

/**
 * Build a concise Markdown diagnostic brief when compare data or overview is available.
 */
export function buildDiagnosticBrief(compareData, overview) {
  if (compareData && typeof compareData.markdown_brief === "string" && compareData.markdown_brief.trim()) {
    return compareData.markdown_brief.trim()
  }
  const lines = ["# SwanLab Experiment Brief"]
  const summary = overview && overview.status_summary ? overview.status_summary : null
  if (summary) {
    const crashes = summary.crashed_count === null
      ? `recent sample crashes: ${summary.recent_crashed_count}/${summary.recent_sample_size}`
      : `crashed: ${summary.crashed_count || 0}`
    lines.push(
      `- Status: ${summary.headline || summary.alert_level || "ok"} (running: ${summary.running_count || 0}, ${crashes})`,
    )
  }
  const recent = overview && Array.isArray(overview.recent_runs) ? overview.recent_runs.slice(0, 5) : []
  if (recent.length > 0) {
    lines.push("", "## Recent Runs")
    for (const r of recent) {
      const metric = r.primary_metric_key
        ? `${r.primary_metric_key}=${formatMetricValue(r.primary_metric_latest)}`
        : "--"
      const alert = r.alert_summary ? ` | ${r.alert_summary}` : ""
      lines.push(`- ${r.name || r.run_id} (${r.project || "-"}) [${r.state || "UNKNOWN"}] step=${formatRunStep(r.latest_step)} ${metric}${alert}`)
    }
  }
  return lines.join("\n")
}

/**
 * Return true when an error represents a deliberately aborted or canceled request.
 */
export function isAbortError(err) {
  if (!err || typeof err !== "object") return false
  return err.name === "AbortError" || err.name === "CanceledError" || err.code === "ERR_CANCELED"
}

/**
 * Format an epoch timestamp (seconds or milliseconds) as local HH:MM:SS text.
 */
export function formatRefreshTime(epochMs) {
  const numeric = Number(epochMs)
  if (!Number.isFinite(numeric) || numeric <= 0) return ""
  const ms = numeric < 1e12 ? numeric * 1000 : numeric
  const dateObj = new Date(ms)
  if (Number.isNaN(dateObj.getTime())) return ""
  const hh = String(dateObj.getHours()).padStart(2, "0")
  const mm = String(dateObj.getMinutes()).padStart(2, "0")
  const ss = String(dateObj.getSeconds()).padStart(2, "0")
  return `${hh}:${mm}:${ss}`
}

/**
 * Extract a clear error message from an Axios/fetch/owner error including HTTP status when present.
 */
export function extractApiError(err, fallbackText) {
  if (!err) return fallbackText
  if (typeof err === "string" && err.trim()) return err.trim()
  const rawStatus =
    err.status !== undefined && err.status !== null
      ? Number(err.status)
      : err.response && err.response.status !== undefined && err.response.status !== null
        ? Number(err.response.status)
        : NaN
  const statusTag = Number.isFinite(rawStatus) && rawStatus > 0 ? `HTTP ${rawStatus}` : ""

  let detail = ""
  if (err.response && err.response.data) {
    if (typeof err.response.data.detail === "string" && err.response.data.detail.trim()) {
      detail = err.response.data.detail.trim()
    } else if (typeof err.response.data.message === "string" && err.response.data.message.trim()) {
      detail = err.response.data.message.trim()
    }
  }
  if (!detail && typeof err.message === "string" && err.message.trim()) {
    detail = err.message.trim()
  }
  if (!detail) return statusTag || fallbackText
  if (statusTag && !detail.includes(statusTag)) {
    return `${detail} (${statusTag})`
  }
  return detail
}
