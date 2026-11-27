/**
 * Shared reactive store and REST/PackageUI API bridge for kohaku-swanlab.
 * Combines PackageUI owner state with REST endpoints under /api/ext/kohaku-swanlab.
 */

import { reactive } from "vue"
import { openTab } from "@kohakuterrarium/ui-sdk"

import { extractApiError } from "./utils.js"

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

/**
 * Create and register the singleton SwanLab store bound to a KT extension context.
 */
export function createSwanLabStore(kt) {
  const state = reactive({
    settings: normalizeSettings(DEFAULT_SETTINGS),
    overview: normalizeOverview(DEFAULT_OVERVIEW),
    projects: [],
    runs: [],
    selectedRunIds: [],
    compareData: null,
    loadingProjects: false,
    loadingRuns: false,
    loadingCompare: false,
    autoPoll: true,
    error: "",
  })

  let pollTimer = null
  let visibilityBound = false
  let ownerBridge = null
  let disposed = false

  function apiBase() {
    const pkg = kt && kt.package ? String(kt.package) : "kohaku-swanlab"
    return `/api/ext/${encodeURIComponent(pkg)}`
  }

  async function apiGet(path, params) {
    if (kt && kt.api && typeof kt.api.get === "function") {
      const resp = await kt.api.get(path, { params })
      return resp && resp.data !== undefined ? resp.data : resp
    }
    const qs = new URLSearchParams()
    if (params && typeof params === "object") {
      for (const [k, v] of Object.entries(params)) {
        if (v !== undefined && v !== null && v !== "") qs.set(k, String(v))
      }
    }
    const suffix = qs.toString() ? `?${qs.toString()}` : ""
    const resp = await fetch(`${apiBase()}${path}${suffix}`, { credentials: "same-origin" })
    if (!resp.ok) throw new Error((await resp.text()) || `HTTP ${resp.status}`)
    return resp.json()
  }

  async function apiPost(path, body) {
    if (kt && kt.api && typeof kt.api.post === "function") {
      const resp = await kt.api.post(path, body)
      return resp && resp.data !== undefined ? resp.data : resp
    }
    const resp = await fetch(`${apiBase()}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      credentials: "same-origin",
    })
    if (!resp.ok) throw new Error((await resp.text()) || `HTTP ${resp.status}`)
    return resp.json()
  }

  function applyOwnerState(nextOwnerState) {
    if (!nextOwnerState || typeof nextOwnerState !== "object") return
    if (nextOwnerState.settings) {
      state.settings = normalizeSettings(nextOwnerState.settings)
    }
    if (nextOwnerState.overview) {
      state.overview = normalizeOverview(nextOwnerState.overview)
      if (Array.isArray(state.overview.projects) && state.projects.length === 0) {
        state.projects = state.overview.projects
      }
    }
  }

  function attachOwner(owner) {
    ownerBridge = owner
    if (owner && owner.state && owner.state.value) {
      applyOwnerState(owner.state.value)
    }
  }

  async function callOwner(actionName, payload) {
    if (ownerBridge && typeof ownerBridge.call === "function") {
      const result = await ownerBridge.call(actionName, payload)
      if (result && typeof result === "object") {
        if (result.settings || result.overview) {
          applyOwnerState(result)
        } else if (result.state && typeof result.state === "object") {
          applyOwnerState(result.state)
        }
      }
      return result
    }
    throw new Error(`Owner bridge unavailable for action: ${actionName}`)
  }

  async function refreshOverview() {
    state.error = ""
    try {
      return await callOwner("refresh_overview", {})
    } catch (err) {
      state.error = extractApiError(err, "Failed to refresh overview")
      throw err
    }
  }

  async function saveSettings(payload) {
    state.error = ""
    const updated = await callOwner("save_settings", payload)
    schedulePoll()
    return updated
  }

  async function testCloudConnection(payload) {
    state.error = ""
    return callOwner("test_cloud_connection", payload)
  }

  async function fetchProjects(source) {
    state.loadingProjects = true
    state.error = ""
    try {
      const data = await apiGet("/projects", { source })
      const list = data && Array.isArray(data.projects) ? data.projects : []
      state.projects = list
      return list
    } catch (err) {
      state.error = extractApiError(err, "Failed to load projects")
      throw err
    } finally {
      state.loadingProjects = false
    }
  }

  async function fetchRuns(source, project, limit) {
    state.loadingRuns = true
    state.error = ""
    try {
      const data = await apiGet("/runs", { source, project, limit })
      const list = data && Array.isArray(data.runs) ? data.runs : []
      state.runs = list
      return list
    } catch (err) {
      state.error = extractApiError(err, "Failed to load runs")
      throw err
    } finally {
      state.loadingRuns = false
    }
  }

  async function fetchCompare(source, project, runIds, keys, maxPoints, xAxis) {
    if (!Array.isArray(runIds) || runIds.length === 0) {
      state.compareData = null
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
      const data = await apiPost("/compare", body)
      state.compareData = data && typeof data === "object" ? data : null
      return state.compareData
    } catch (err) {
      state.error = extractApiError(err, "Failed to compare runs")
      throw err
    } finally {
      state.loadingCompare = false
    }
  }

  async function fetchSamples(source, project, runId, key, step) {
    return apiGet("/samples", {
      source,
      project,
      run_id: runId,
      key,
      step,
    })
  }

  async function fetchLogs(source, project, runId, level, tail) {
    return apiGet("/logs", {
      source,
      project,
      run_id: runId,
      level,
      tail,
    })
  }

  function openStudio() {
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
      if (ownerBridge && typeof ownerBridge.call === "function") {
        void callOwner("refresh_overview", {}).catch(() => {})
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
    clearPollTimer()
    if (visibilityBound && typeof document !== "undefined" && typeof document.removeEventListener === "function") {
      document.removeEventListener("visibilitychange", onVisibilityChange)
      visibilityBound = false
    }
    ownerBridge = null
  }

  const instance = {
    state,
    apiBase,
    applyOwnerState,
    attachOwner,
    refreshOverview,
    saveSettings,
    testCloudConnection,
    fetchProjects,
    fetchRuns,
    fetchCompare,
    fetchSamples,
    fetchLogs,
    openStudio,
    setAutoPoll,
    schedulePoll,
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
 * Dispose the singleton store instance on extension teardown.
 */
export function disposeSwanLabStore() {
  if (sharedStore) {
    sharedStore.dispose()
    sharedStore = null
  }
}
