/**
 * Shared reactive store and REST/PackageUI API bridge for kohaku-swanlab.
 * Combines PackageUI owner state with REST endpoints under /api/ext/kohaku-swanlab.
 */

import { markRaw, reactive, watch } from "vue"
import { openTab } from "@kohakuterrarium/ui-sdk"

import { extractApiError, isAbortError, makeCompositeProjectKey } from "./utils.js"

const MAX_SWR_ENTRIES = 80

const DEFAULT_SETTINGS = Object.freeze({
  default_source: "local",
  api_host: "https://api.swanlab.cn",
  web_host: "https://swanlab.cn",
  has_api_key: false,
  api_key_masked: "",
  api_key_source: "none",
  cloud_username: "",
  local_roots: [],
  active_source: "local",
  active_project: "",
  poll_interval_sec: 15,
})

const DEFAULT_OVERVIEW = Object.freeze({
  projects: [],
  recent_runs: [],
  status_summary: {
    running_count: 0,
    crashed_count: 0,
    alert_level: "ok",
    headline: "",
  },
})

let sharedStore = null

/**
 * Import an extension UI ES module with fresh asset-token retry on expired URLs.
 */
export async function importUiModule(kt, relPath, relativeFallback) {
  let url = ""
  if (kt && typeof kt.assetUrl === "function") {
    try {
      url = kt.assetUrl(relPath)
    } catch (_noToken) {
      url = ""
    }
  }
  if (!url) {
    return relativeFallback()
  }
  try {
    return await import(/* @vite-ignore */ url)
  } catch (_first) {
    if (typeof kt.freshAssetUrl !== "function") {
      throw _first
    }
    const freshUrl = await kt.freshAssetUrl(relPath)
    return import(/* @vite-ignore */ freshUrl)
  }
}

function normalizeSettings(raw) {
  const src = raw && typeof raw === "object" ? raw : {}
  return {
    default_source: src.default_source === "cloud" ? "cloud" : "local",
    api_host: typeof src.api_host === "string" && src.api_host.trim() ? src.api_host.trim() : DEFAULT_SETTINGS.api_host,
    web_host: typeof src.web_host === "string" && src.web_host.trim() ? src.web_host.trim() : DEFAULT_SETTINGS.web_host,
    has_api_key: Boolean(src.has_api_key),
    api_key_masked: typeof src.api_key_masked === "string" ? src.api_key_masked : "",
    api_key_source:
      src.api_key_source === "saved" || src.api_key_source === "env" || src.api_key_source === "netrc"
        ? src.api_key_source
        : "none",
    cloud_username: typeof src.cloud_username === "string" ? src.cloud_username : "",
    local_roots: Array.isArray(src.local_roots)
      ? src.local_roots.filter((item) => typeof item === "string" && item.trim())
      : [],
    active_source: src.active_source === "cloud" ? "cloud" : "local",
    active_project: typeof src.active_project === "string" ? src.active_project : "",
    poll_interval_sec:
      Number.isFinite(Number(src.poll_interval_sec)) && Number(src.poll_interval_sec) >= 5
        ? Math.min(120, Math.round(Number(src.poll_interval_sec)))
        : 15,
  }
}

function normalizeOverview(raw) {
  const src = raw && typeof raw === "object" ? raw : {}
  const summary = src.status_summary && typeof src.status_summary === "object" ? src.status_summary : {}
  return {
    projects: Array.isArray(src.projects) ? src.projects : [],
    recent_runs: Array.isArray(src.recent_runs) ? src.recent_runs : [],
    status_summary: {
      running_count: Number(summary.running_count) || 0,
      crashed_count: Number(summary.crashed_count) || 0,
      alert_level:
        summary.alert_level === "danger" || summary.alert_level === "warn" ? summary.alert_level : "ok",
      headline: typeof summary.headline === "string" ? summary.headline : "",
    },
  }
}

function createAbortError(message) {
  const err = new Error(message || "Aborted")
  err.name = "AbortError"
  return err
}

function setBoundedMapEntry(map, key, value) {
  if (map.has(key)) {
    map.delete(key)
  } else if (map.size >= MAX_SWR_ENTRIES) {
    const oldest = map.keys().next().value
    if (oldest !== undefined) map.delete(oldest)
  }
  map.set(key, value)
}

/**
 * Create and register the singleton SwanLab store bound to a KT extension context.
 */
export function createSwanLabStore(kt) {
  function settingsShallowEqual(a, b) {
    if (!a || !b) return false
    if (
      a.default_source !== b.default_source ||
      a.api_host !== b.api_host ||
      a.web_host !== b.web_host ||
      a.has_api_key !== b.has_api_key ||
      a.api_key_masked !== b.api_key_masked ||
      a.api_key_source !== b.api_key_source ||
      a.cloud_username !== b.cloud_username ||
      a.active_source !== b.active_source ||
      a.active_project !== b.active_project ||
      a.poll_interval_sec !== b.poll_interval_sec
    ) {
      return false
    }
    const ra = Array.isArray(a.local_roots) ? a.local_roots : []
    const rb = Array.isArray(b.local_roots) ? b.local_roots : []
    if (ra.length !== rb.length) return false
    for (let i = 0; i < ra.length; i += 1) {
      if (ra[i] !== rb[i]) return false
    }
    return true
  }

  const state = reactive({
    settings: normalizeSettings(DEFAULT_SETTINGS),
    overview: normalizeOverview(DEFAULT_OVERVIEW),
    overviewState: "loading",
    overviewUpdatedAt: null,
    settingsPending: true,
    scopeEpoch: 0,
    projects: [],
    runs: [],
    selectedRunIds: [],
    compareData: null,
    compareMeta: null,
    pendingRunTarget: null,
    loadingProjects: false,
    loadingRuns: false,
    loadingCompare: false,
    autoPoll: true,
    error: "",
  })

  const studio = reactive({
    sourceFilter: "auto",
    activeProject: "",
    activeProjectSource: "local",
    runSearch: "",
    activeTab: "curves",
    selectedMetricKeys: [],
    smoothing: 0.6,
    logY: false,
    diffOnly: true,
    configSearch: "",
    logRunId: "",
    logLevel: "ALL",
    logLines: [],
    logTotal: 0,
    logState: "empty",
    logsError: "",
    logsLastRefreshedAt: 0,
    initialized: false,
  })

  const projectsCache = new Map()
  const runsCache = new Map()
  const compareCache = new Map()
  const logsCache = new Map()
  const samplesCache = new Map()
  const activeRestControllers = new Set()

  let pollTimer = null
  let visibilityBound = false
  const liveOwners = new Set()
  const ownerWatchStops = new Map()
  let inFlightOverview = null
  let disposed = false

  let projectsGen = 0
  let runsGen = 0
  let compareGen = 0
  let clientScopeEpoch = 0
  let lastBackendScopeEpoch
  let lastSettingsAuthSig = ""
  let hasSettledSettings = false
  let lastSettingsPending = true

  function computeSettingsAuthSig(s) {
    const roots = Array.isArray(s.local_roots) ? s.local_roots.join(",") : ""
    return `${s.api_host}|${s.api_key_source}|${s.api_key_masked}|${s.has_api_key ? 1 : 0}|${roots}`
  }

  function invalidateAllScopeCachesAndInFlight() {
    clientScopeEpoch += 1
    state.scopeEpoch = clientScopeEpoch
    projectsGen += 1
    runsGen += 1
    compareGen += 1
    for (const ctrl of Array.from(activeRestControllers)) {
      try {
        ctrl.abort()
      } catch (_err) {
        // Ignore abort errors on teardown.
      }
    }
    activeRestControllers.clear()
    projectsCache.clear()
    runsCache.clear()
    compareCache.clear()
    logsCache.clear()
    samplesCache.clear()
    state.projects = []
    state.runs = []
    state.selectedRunIds = []
    state.compareData = null
    state.compareMeta = null
    state.loadingProjects = false
    state.loadingRuns = false
    state.loadingCompare = false
    state.error = ""
    studio.activeProject = ""
    studio.selectedMetricKeys = []
    studio.logRunId = ""
    studio.logLines = []
    studio.logTotal = 0
    studio.logState = "empty"
    studio.logsError = ""
    studio.logsLastRefreshedAt = 0
  }

  function apiBase() {
    const pkg = kt && kt.package ? String(kt.package) : "kohaku-swanlab"
    return `/api/ext/${encodeURIComponent(pkg)}`
  }

  async function parseHttpError(resp) {
    const rawText = await resp.text()
    let data = null
    let detail = rawText
    try {
      const parsed = JSON.parse(rawText)
      if (parsed && typeof parsed === "object") {
        data = parsed
        if (typeof parsed.detail === "string" && parsed.detail.trim()) {
          detail = parsed.detail.trim()
        } else if (typeof parsed.message === "string" && parsed.message.trim()) {
          detail = parsed.message.trim()
        }
      }
    } catch (_err) {
      // Plain text error body.
    }
    const err = new Error(detail || `HTTP ${resp.status}`)
    err.status = resp.status
    err.response = { status: resp.status, data }
    return err
  }

  function createLinkedRequestController(externalSignal) {
    if (externalSignal && externalSignal.aborted) {
      throw createAbortError("Request aborted before send")
    }
    const ctrl = new AbortController()
    activeRestControllers.add(ctrl)
    const onAbort = () => ctrl.abort()
    if (externalSignal && typeof externalSignal.addEventListener === "function") {
      externalSignal.addEventListener("abort", onAbort, { once: true })
    }
    const cleanup = () => {
      activeRestControllers.delete(ctrl)
      if (externalSignal && typeof externalSignal.removeEventListener === "function") {
        externalSignal.removeEventListener("abort", onAbort)
      }
    }
    return { signal: ctrl.signal, cleanup }
  }

  async function apiGet(path, params, externalSignal) {
    const linked = createLinkedRequestController(externalSignal)
    try {
      if (kt && kt.api && typeof kt.api.get === "function") {
        const resp = await kt.api.get(path, { params, signal: linked.signal })
        if (linked.signal.aborted) throw createAbortError("Request aborted")
        return resp && resp.data !== undefined ? resp.data : resp
      }
      const qs = new URLSearchParams()
      if (params && typeof params === "object") {
        for (const [k, v] of Object.entries(params)) {
          if (v !== undefined && v !== null && v !== "") qs.set(k, String(v))
        }
      }
      const suffix = qs.toString() ? `?${qs.toString()}` : ""
      const resp = await fetch(`${apiBase()}${path}${suffix}`, {
        credentials: "same-origin",
        signal: linked.signal,
      })
      if (!resp.ok) throw await parseHttpError(resp)
      return resp.json()
    } finally {
      linked.cleanup()
    }
  }

  async function apiPost(path, body, externalSignal) {
    const linked = createLinkedRequestController(externalSignal)
    try {
      if (kt && kt.api && typeof kt.api.post === "function") {
        const resp = await kt.api.post(path, body, { signal: linked.signal })
        if (linked.signal.aborted) throw createAbortError("Request aborted")
        return resp && resp.data !== undefined ? resp.data : resp
      }
      const resp = await fetch(`${apiBase()}${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        credentials: "same-origin",
        signal: linked.signal,
      })
      if (!resp.ok) throw await parseHttpError(resp)
      return resp.json()
    } finally {
      linked.cleanup()
    }
  }

  function pickLiveOwner() {
    for (const owner of liveOwners) {
      if (owner && typeof owner.call === "function") return owner
    }
    return null
  }

  function applyOwnerSnapshot(nextOwnerState, fromSaveResponse) {
    if (!nextOwnerState || typeof nextOwnerState !== "object") return

    let invalidated = false
    const hasScopeEpoch =
      typeof nextOwnerState.scopeEpoch === "number" && Number.isFinite(nextOwnerState.scopeEpoch)
    const sameEpoch = hasScopeEpoch && lastBackendScopeEpoch === nextOwnerState.scopeEpoch
    if (hasScopeEpoch) {
      if (lastBackendScopeEpoch !== undefined && nextOwnerState.scopeEpoch !== lastBackendScopeEpoch) {
        invalidateAllScopeCachesAndInFlight()
        invalidated = true
      }
      lastBackendScopeEpoch = nextOwnerState.scopeEpoch
    }

    const nextPending =
      typeof nextOwnerState.settingsPending === "boolean"
        ? nextOwnerState.settingsPending
        : nextOwnerState.settings
          ? false
          : state.settingsPending

    if (nextOwnerState.settings) {
      const normalizedNextSettings = normalizeSettings(nextOwnerState.settings)
      const nextSig = computeSettingsAuthSig(normalizedNextSettings)
      if (
        !invalidated &&
        !sameEpoch &&
        ((hasSettledSettings && nextSig !== lastSettingsAuthSig) ||
          (lastSettingsPending &&
            !nextPending &&
            projectsCache.size + runsCache.size + logsCache.size + samplesCache.size > 0))
      ) {
        invalidateAllScopeCachesAndInFlight()
        invalidated = true
      }
      lastSettingsAuthSig = nextSig
      if (!nextPending) {
        hasSettledSettings = true
      }
      if (!settingsShallowEqual(state.settings, normalizedNextSettings)) {
        state.settings = normalizedNextSettings
      }
    }

    state.settingsPending = nextPending
    lastSettingsPending = nextPending

    const blockSameEpochLoadingRegression =
      Boolean(fromSaveResponse) &&
      sameEpoch &&
      state.overviewState === "ready" &&
      nextOwnerState.overviewState === "loading"

    if (!blockSameEpochLoadingRegression) {
      if (
        nextOwnerState.overviewState === "loading" ||
        nextOwnerState.overviewState === "ready" ||
        nextOwnerState.overviewState === "degraded"
      ) {
        state.overviewState = nextOwnerState.overviewState
      }

      if (Object.prototype.hasOwnProperty.call(nextOwnerState, "overviewUpdatedAt")) {
        if (nextOwnerState.overviewUpdatedAt === null || nextOwnerState.overviewUpdatedAt === undefined) {
          state.overviewUpdatedAt = null
        } else {
          const updated = Number(nextOwnerState.overviewUpdatedAt)
          state.overviewUpdatedAt = Number.isFinite(updated) && updated > 0 ? updated : null
        }
      }

      if (nextOwnerState.overview) {
        state.overview = normalizeOverview(nextOwnerState.overview)
        if (Array.isArray(state.overview.projects) && state.projects.length === 0) {
          state.projects = state.overview.projects
        }
      }
    }
  }

  function applyOwnerState(nextOwnerState) {
    applyOwnerSnapshot(nextOwnerState, false)
  }

  function unregisterOwner(owner) {
    if (!owner) return
    liveOwners.delete(owner)
    const stop = ownerWatchStops.get(owner)
    if (stop) {
      stop()
      ownerWatchStops.delete(owner)
    }
    if (inFlightOverview && inFlightOverview.owner === owner) {
      inFlightOverview = null
    }
  }

  function registerOwner(owner) {
    if (!owner) return () => {}
    if (!liveOwners.has(owner)) {
      liveOwners.add(owner)
      if (owner.state) {
        if (owner.state.value) {
          applyOwnerSnapshot(owner.state.value, false)
        }
        const stop = watch(
          () => owner.state.value,
          (next) => {
            if (!disposed && liveOwners.has(owner) && next) {
              applyOwnerSnapshot(next, false)
            }
          },
          { immediate: false },
        )
        ownerWatchStops.set(owner, stop)
      }
    } else if (owner.state && owner.state.value) {
      applyOwnerSnapshot(owner.state.value, false)
    }
    return () => unregisterOwner(owner)
  }

  function attachOwner(owner) {
    return registerOwner(owner)
  }

  function hasOwner() {
    return pickLiveOwner() !== null
  }

  function unwrapOwnerPayload(result) {
    if (!result || typeof result !== "object") return null
    if (
      result.settings ||
      result.overview ||
      result.overviewState ||
      result.scopeEpoch !== undefined ||
      Object.prototype.hasOwnProperty.call(result, "overviewUpdatedAt")
    ) {
      return result
    }
    if (result.state && typeof result.state === "object") {
      return result.state
    }
    return null
  }

  async function callOwner(actionName, payload) {
    const owner = pickLiveOwner()
    if (!owner) {
      throw new Error(`Owner bridge unavailable for action: ${actionName}`)
    }
    const result = await owner.call(actionName, payload)
    if (disposed || !liveOwners.has(owner)) {
      throw createAbortError(`Stale owner bridge result ignored for action: ${actionName}`)
    }
    const snapshot = unwrapOwnerPayload(result)
    if (snapshot) {
      applyOwnerSnapshot(snapshot, false)
    }
    return result
  }

  async function runSingleOverviewRefresh(surfaceErrors, force) {
    if (inFlightOverview && liveOwners.has(inFlightOverview.owner)) {
      return inFlightOverview.promise
    }
    const owner = pickLiveOwner()
    if (!owner) {
      const err = new Error("Owner bridge unavailable for action: refresh_overview")
      if (surfaceErrors) state.error = extractApiError(err, "Failed to refresh overview")
      throw err
    }
    if (surfaceErrors) {
      state.error = ""
    }
    if (surfaceErrors || !state.overviewUpdatedAt) {
      state.overviewState = "loading"
    }
    let holder = null
    const promise = (async () => {
      try {
        const res = await owner.call("refresh_overview", { force: Boolean(force) })
        if (disposed || !liveOwners.has(owner)) {
          throw createAbortError("Stale owner bridge result ignored for action: refresh_overview")
        }
        const snapshot = unwrapOwnerPayload(res)
        if (snapshot) {
          applyOwnerSnapshot(snapshot, false)
        }
        if (state.overviewState === "loading") {
          state.overviewState = "ready"
        }
        return res
      } catch (err) {
        if (!disposed && !isAbortError(err) && liveOwners.has(owner)) {
          state.overviewState = "degraded"
          if (surfaceErrors) {
            state.error = extractApiError(err, "Failed to refresh overview")
          }
        }
        throw err
      } finally {
        if (inFlightOverview === holder) {
          inFlightOverview = null
        }
      }
    })()
    holder = { owner, promise }
    inFlightOverview = holder
    return promise
  }

  async function refreshOverview() {
    return runSingleOverviewRefresh(true, true)
  }

  async function saveSettings(payload) {
    state.error = ""
    const owner = pickLiveOwner()
    if (!owner) {
      throw new Error("Owner bridge unavailable for action: save_settings")
    }
    const rawResult = await owner.call("save_settings", payload)
    if (disposed || !liveOwners.has(owner)) {
      throw createAbortError("Stale owner bridge result ignored for action: save_settings")
    }
    const snapshot = unwrapOwnerPayload(rawResult)
    if (snapshot) {
      applyOwnerSnapshot(snapshot, true)
    }
    schedulePoll()
    return rawResult
  }

  async function testCloudConnection(payload) {
    state.error = ""
    return callOwner("test_cloud_connection", payload)
  }

  function invalidateProjectRunsCache() {
    invalidateAllScopeCachesAndInFlight()
  }

  function applyCompareSnapshot(source, project, runIds, data) {
    const normalized = data && typeof data === "object" ? markRaw(data) : null
    state.compareData = normalized
    state.compareMeta = normalized
      ? {
          source: source === "cloud" ? "cloud" : "local",
          project: project || "",
          runIdsSignature: Array.isArray(runIds) ? runIds.slice().sort().join(",") : "",
          epoch: clientScopeEpoch,
        }
      : null
  }

  function invalidateRunWorkCache() {
    runsGen += 1
    compareGen += 1
    state.loadingRuns = false
    state.loadingCompare = false
  }

  function getCachedProjects(source) {
    return projectsCache.get(source || "auto") || null
  }

  function setCachedProjects(source, projects) {
    setBoundedMapEntry(projectsCache, source || "auto", {
      projects: Array.isArray(projects) ? projects.slice() : [],
      updatedAt: Date.now(),
    })
  }

  function getCachedRuns(source, project) {
    const key = makeCompositeProjectKey(source, project)
    return key ? runsCache.get(key) || null : null
  }

  function setCachedRuns(source, project, runs, selectedRunIds, logRunId, preserveTimestamp) {
    const key = makeCompositeProjectKey(source, project)
    if (!key) return
    const existing = preserveTimestamp ? runsCache.get(key) : null
    setBoundedMapEntry(runsCache, key, {
      runs: Array.isArray(runs) ? runs.slice() : [],
      selectedRunIds: Array.isArray(selectedRunIds) ? selectedRunIds.slice() : [],
      logRunId: typeof logRunId === "string" ? logRunId : "",
      updatedAt: existing && existing.updatedAt ? existing.updatedAt : Date.now(),
    })
  }

  function makeCompareCacheKey(source, project, runIds, keys) {
    const pKey = makeCompositeProjectKey(source, project)
    const runsPart = Array.isArray(runIds) ? runIds.slice().sort().join(",") : ""
    const keysPart = Array.isArray(keys) && keys.length > 0 ? keys.slice().sort().join(",") : "*"
    return `${pKey}|${runsPart}|${keysPart}`
  }

  function getCachedCompare(source, project, runIds, keys) {
    if (!project || !Array.isArray(runIds) || runIds.length === 0) return null
    return compareCache.get(makeCompareCacheKey(source, project, runIds, keys)) || null
  }

  function setCachedCompare(source, project, runIds, keys, data) {
    if (!project || !Array.isArray(runIds) || runIds.length === 0 || !data) return
    setBoundedMapEntry(compareCache, makeCompareCacheKey(source, project, runIds, keys), {
      data,
      updatedAt: Date.now(),
    })
  }

  function makeLogsCacheKey(source, project, runId, level) {
    const pKey = makeCompositeProjectKey(source, project)
    return `${pKey}|${runId || ""}|${level || "ALL"}`
  }

  function getCachedLogs(source, project, runId, level) {
    if (!project || !runId) return null
    return logsCache.get(makeLogsCacheKey(source, project, runId, level)) || null
  }

  function setCachedLogs(source, project, runId, level, res, refreshedAt) {
    if (!project || !runId || !res) return
    const lines = Array.isArray(res.lines) ? res.lines.slice() : []
    const totalLines = Number.isFinite(Number(res.total_lines)) ? Number(res.total_lines) : lines.length
    const logState = typeof res.logState === "string" && res.logState ? res.logState : lines.length > 0 ? "ready" : "empty"
    setBoundedMapEntry(logsCache, makeLogsCacheKey(source, project, runId, level), {
      lines,
      totalLines,
      logState,
      updatedAt: Number(refreshedAt) || Date.now(),
    })
  }

  function makeSamplesCacheKey(source, project, runId, key, step) {
    const pKey = makeCompositeProjectKey(source, project)
    const stepPart = step === null || step === undefined ? "latest" : String(step)
    return `${pKey}|${runId || ""}|${key || ""}|${stepPart}`
  }

  function getCachedSamples(source, project, runId, key, step) {
    if (!project || !runId || !key) return null
    return samplesCache.get(makeSamplesCacheKey(source, project, runId, key, step)) || null
  }

  function setCachedSamples(source, project, runId, key, step, data) {
    if (!project || !runId || !key || !data) return
    setBoundedMapEntry(samplesCache, makeSamplesCacheKey(source, project, runId, key, step), {
      data,
      updatedAt: Date.now(),
    })
  }

  async function fetchProjects(source, signal) {
    const reqEpoch = clientScopeEpoch
    const myGen = ++projectsGen
    state.loadingProjects = true
    state.error = ""
    try {
      const data = await apiGet("/projects", { source }, signal)
      if (disposed || reqEpoch !== clientScopeEpoch || myGen !== projectsGen || (signal && signal.aborted)) {
        throw createAbortError("Stale projects response discarded")
      }
      const list = data && Array.isArray(data.projects) ? data.projects : []
      state.projects = list
      setCachedProjects(source, list)
      return list
    } catch (err) {
      if (!isAbortError(err) && reqEpoch === clientScopeEpoch && myGen === projectsGen) {
        state.error = extractApiError(err, "Failed to load projects")
      }
      throw err
    } finally {
      if (reqEpoch === clientScopeEpoch && myGen === projectsGen) {
        state.loadingProjects = false
      }
    }
  }

  async function fetchRuns(source, project, limit, signal) {
    const reqEpoch = clientScopeEpoch
    const myGen = ++runsGen
    state.loadingRuns = true
    state.error = ""
    try {
      const data = await apiGet("/runs", { source, project, limit, view: "list" }, signal)
      if (disposed || reqEpoch !== clientScopeEpoch || myGen !== runsGen || (signal && signal.aborted)) {
        throw createAbortError("Stale runs response discarded")
      }
      const list = data && Array.isArray(data.runs) ? data.runs : []
      state.runs = list
      return list
    } catch (err) {
      if (!isAbortError(err) && reqEpoch === clientScopeEpoch && myGen === runsGen) {
        state.error = extractApiError(err, "Failed to load runs")
      }
      throw err
    } finally {
      if (reqEpoch === clientScopeEpoch && myGen === runsGen) {
        state.loadingRuns = false
      }
    }
  }

  async function fetchCompare(source, project, runIds, keys, maxPoints, xAxis, signal) {
    const reqEpoch = clientScopeEpoch
    const myGen = ++compareGen
    if (!Array.isArray(runIds) || runIds.length === 0) {
      applyCompareSnapshot(source, project, [], null)
      state.loadingCompare = false
      return null
    }
    state.loadingCompare = true
    state.error = ""
    try {
      const body = {
        source,
        project,
        run_ids: runIds,
        keys,
        max_points: maxPoints,
        x_axis: xAxis,
      }
      const data = await apiPost("/compare", body, signal)
      if (disposed || reqEpoch !== clientScopeEpoch || myGen !== compareGen || (signal && signal.aborted)) {
        throw createAbortError("Stale compare response discarded")
      }
      const normalized = data && typeof data === "object" ? data : null
      applyCompareSnapshot(source, project, runIds, normalized)
      setCachedCompare(source, project, runIds, keys, normalized)
      return normalized
    } catch (err) {
      if (!isAbortError(err) && reqEpoch === clientScopeEpoch && myGen === compareGen) {
        state.error = extractApiError(err, "Failed to compare runs")
      }
      throw err
    } finally {
      if (reqEpoch === clientScopeEpoch && myGen === compareGen) {
        state.loadingCompare = false
      }
    }
  }

  async function fetchSamples(source, project, runId, key, step, signal) {
    const reqEpoch = clientScopeEpoch
    const data = await apiGet(
      "/samples",
      {
        source,
        project,
        run_id: runId,
        key,
        step,
      },
      signal,
    )
    if (disposed || reqEpoch !== clientScopeEpoch || (signal && signal.aborted)) {
      throw createAbortError("Stale samples response discarded")
    }
    if (data && typeof data === "object") {
      setCachedSamples(source, project, runId, key, step, data)
      if (data.step !== null && data.step !== undefined) {
        setCachedSamples(source, project, runId, key, data.step, data)
      }
    }
    return data
  }

  async function fetchLogs(source, project, runId, level, tail, signal) {
    const reqEpoch = clientScopeEpoch
    const data = await apiGet(
      "/logs",
      {
        source,
        project,
        run_id: runId,
        level,
        tail,
      },
      signal,
    )
    if (disposed || reqEpoch !== clientScopeEpoch || (signal && signal.aborted)) {
      throw createAbortError("Stale logs response discarded")
    }
    if (data && typeof data === "object") {
      setCachedLogs(source, project, runId, level, data, Date.now())
    }
    return data
  }

  function openStudio() {
    state.pendingRunTarget = null
    if (kt && typeof kt.openTab === "function") {
      kt.openTab("swanlab-studio")
      return
    }
    const pkg = kt && kt.package ? String(kt.package) : "kohaku-swanlab"
    openTab(`${pkg}/swanlab-studio`)
  }

  function openStudioForRun(source, project, runId) {
    const cleanProject = typeof project === "string" ? project.trim() : ""
    const cleanRunId = typeof runId === "string" ? runId.trim() : ""
    state.pendingRunTarget =
      cleanProject && cleanRunId
        ? {
            source: source === "cloud" ? "cloud" : "local",
            project: cleanProject,
            runId: cleanRunId,
          }
        : null
    if (kt && typeof kt.openTab === "function") {
      kt.openTab("swanlab-studio")
      return
    }
    const pkg = kt && kt.package ? String(kt.package) : "kohaku-swanlab"
    openTab(`${pkg}/swanlab-studio`)
  }

  function clearPollTimer() {
    if (pollTimer !== null) {
      clearTimeout(pollTimer)
      pollTimer = null
    }
  }

  function schedulePoll() {
    clearPollTimer()
    if (disposed || !state.autoPoll) return
    if (typeof document !== "undefined" && document.hidden === true) return
    const sec = Math.max(5, Math.min(120, Number(state.settings.poll_interval_sec) || 15))
    pollTimer = setTimeout(() => {
      pollTimer = null
      if (disposed || !state.autoPoll) return
      if (typeof document !== "undefined" && document.hidden === true) return
      if (pickLiveOwner() && !inFlightOverview) {
        void runSingleOverviewRefresh(false, false).catch(() => {})
      }
      schedulePoll()
    }, sec * 1000)
  }

  function onVisibilityChange() {
    if (disposed) return
    if (typeof document !== "undefined" && document.hidden === true) {
      clearPollTimer()
    } else if (state.autoPoll) {
      schedulePoll()
    }
  }

  function setAutoPoll(enabled) {
    state.autoPoll = Boolean(enabled)
    schedulePoll()
  }

  if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
    document.addEventListener("visibilitychange", onVisibilityChange)
    visibilityBound = true
  }

  function dispose() {
    disposed = true
    clientScopeEpoch += 1
    clearPollTimer()
    if (visibilityBound && typeof document !== "undefined" && typeof document.removeEventListener === "function") {
      document.removeEventListener("visibilitychange", onVisibilityChange)
      visibilityBound = false
    }
    for (const stop of ownerWatchStops.values()) {
      stop()
    }
    ownerWatchStops.clear()
    liveOwners.clear()
    for (const ctrl of Array.from(activeRestControllers)) {
      try {
        ctrl.abort()
      } catch (_err) {
        // Ignore abort error during store teardown.
      }
    }
    activeRestControllers.clear()
    inFlightOverview = null
    projectsCache.clear()
    runsCache.clear()
    compareCache.clear()
    logsCache.clear()
    samplesCache.clear()
  }

  const instance = {
    state,
    studio,
    apiBase,
    applyOwnerState,
    attachOwner,
    hasOwner,
    registerOwner,
    unregisterOwner,
    refreshOverview,
    saveSettings,
    testCloudConnection,
    invalidateProjectRunsCache,
    invalidateRunWorkCache,
    applyCompareSnapshot,
    getCachedProjects,
    setCachedProjects,
    getCachedRuns,
    setCachedRuns,
    getCachedCompare,
    setCachedCompare,
    getCachedLogs,
    setCachedLogs,
    getCachedSamples,
    setCachedSamples,
    fetchProjects,
    fetchRuns,
    fetchCompare,
    fetchSamples,
    fetchLogs,
    openStudio,
    openStudioForRun,
    setAutoPoll,
    schedulePoll,
    importUiModule: (relPath, relativeFallback) => importUiModule(kt, relPath, relativeFallback),
    dispose,
  }
  sharedStore = instance
  return instance
}

/**
 * Retrieve the currently mounted singleton store instance (or null after dispose).
 */
export function getSwanLabStore() {
  return sharedStore
}

/**
 * Dispose the singleton store instance cleanly; when a targetStore is passed, never tear down a newer store.
 */
export function disposeSwanLabStore(targetStore) {
  if (targetStore) {
    if (typeof targetStore.dispose === "function") {
      targetStore.dispose()
    }
    if (sharedStore === targetStore) {
      sharedStore = null
    }
    return
  }
  if (sharedStore) {
    sharedStore.dispose()
    sharedStore = null
  }
}
