/**
 * Main SwanLab Experiment Comparison Studio ("swanlab-studio").
 *
 * Layout:
 * - Top bar: source switcher (All / Local / Cloud), project selector, auto-poll, refresh,
 *   Copy Markdown Brief, and Connection Settings shortcut
 * - Left sidebar: searchable Run Selector supporting 1-6 multi-run selection with color dots
 * - Right workspace: 4 analysis tabs (Curves, Samples, Config Diff, Diagnostics & Logs)
 */

import { computed, defineAsyncComponent, defineComponent, h, onBeforeUnmount, onMounted, ref, watch } from "vue"
import { notify, openTab, useExtension, useLocale, useOwner } from "@kohakuterrarium/ui-sdk"

import { translateSwanLabText } from "./i18n.js"
import {
  buildConfigDiffRows,
  buildDiagnosticBrief,
  buildSummaryMetricRows,
  clampNumber,
  extractApiError,
  flattenDiagnostics,
  formatRefreshTime,
  formatRunState,
  formatRunStep,
  isAbortError,
  makeCompositeProjectKey,
  MAX_COMPARE_RUNS,
  parseCompositeProjectKey,
  resolveCompositeProjectKey,
  resolveProjectKey,
  resolveProjectSource,
  resolveRunBadgeTone,
  RUN_PALETTE,
  selectDefaultMetricKeys,
} from "./utils.js"

const LOG_LIVE_POLL_INTERVAL_MS = 4000
const RUN_SELECT_DEBOUNCE_MS = 120
const FRESH_RUNS_CACHE_TTL_MS = 5000

function iconRefresh() {
  return h(
    "svg",
    {
      viewBox: "0 0 24 24",
      width: "13",
      height: "13",
      fill: "none",
      stroke: "currentColor",
      "stroke-width": "2",
      "stroke-linecap": "round",
      "stroke-linejoin": "round",
      "aria-hidden": "true",
    },
    [
      h("polyline", { points: "23 4 23 10 17 10" }),
      h("path", { d: "M20.49 15a9 9 0 1 1-2.12-9.36L23 10" }),
    ],
  )
}

function iconCopy() {
  return h(
    "svg",
    {
      viewBox: "0 0 24 24",
      width: "13",
      height: "13",
      fill: "none",
      stroke: "currentColor",
      "stroke-width": "2",
      "stroke-linecap": "round",
      "stroke-linejoin": "round",
      "aria-hidden": "true",
    },
    [
      h("rect", { x: "9", y: "9", width: "13", height: "13", rx: "2", ry: "2" }),
      h("path", { d: "M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" }),
    ],
  )
}

function iconSliders() {
  return h(
    "svg",
    {
      viewBox: "0 0 24 24",
      width: "13",
      height: "13",
      fill: "none",
      stroke: "currentColor",
      "stroke-width": "2",
      "stroke-linecap": "round",
      "stroke-linejoin": "round",
      "aria-hidden": "true",
    },
    [
      h("line", { x1: "4", y1: "21", x2: "4", y2: "14" }),
      h("line", { x1: "4", y1: "10", x2: "4", y2: "3" }),
      h("line", { x1: "12", y1: "21", x2: "12", y2: "12" }),
      h("line", { x1: "12", y1: "8", x2: "12", y2: "3" }),
      h("line", { x1: "20", y1: "21", x2: "20", y2: "16" }),
      h("line", { x1: "20", y1: "12", x2: "20", y2: "3" }),
    ],
  )
}

export function createStudioView(store) {
  const loadInnerModule =
    store && typeof store.importUiModule === "function"
      ? store.importUiModule
      : (_relPath, fallback) => fallback()

  const MetricChart = defineAsyncComponent(() =>
    loadInnerModule("src/MetricChart.js", () => import("./MetricChart.js")).then(
      (mod) => mod.MetricChart,
    ),
  )
  const SampleGallery = defineAsyncComponent(() =>
    loadInnerModule("src/SampleGallery.js", () => import("./SampleGallery.js")).then(
      (mod) => mod.SampleGallery,
    ),
  )

  return defineComponent({
    name: "SwanLabStudioView",
    setup() {
      const kt = useExtension()
      const owner = useOwner("package:kohaku-swanlab")
      const unregisterOwner = store.registerOwner(owner)
      let locale = ref("en")
      try {
        locale = useLocale()
      } catch (_err) {
        locale = ref("en")
      }
      const tr = (key, params) => translateSwanLabText(locale.value, key, params)

      const persisted = store.studio
      const sourceFilter = ref(persisted.sourceFilter || "auto")
      const activeProject = ref(persisted.activeProject || "")
      const activeProjectSource = ref(persisted.activeProjectSource === "cloud" ? "cloud" : "local")
      const runSearch = ref(persisted.runSearch || "")
      const activeTab = ref(persisted.activeTab || "curves")
      const selectedMetricKeys = ref(
        Array.isArray(persisted.selectedMetricKeys) ? persisted.selectedMetricKeys.slice() : [],
      )
      const smoothing = ref(Number.isFinite(Number(persisted.smoothing)) ? Number(persisted.smoothing) : 0.6)
      const logY = ref(Boolean(persisted.logY))
      const diffOnly = ref(persisted.diffOnly !== false)
      const configSearch = ref(persisted.configSearch || "")
      const copiedBrief = ref(false)

      const logRunId = ref(persisted.logRunId || "")
      const logLevel = ref(persisted.logLevel === "ERROR" ? "ERROR" : "ALL")
      const logLines = ref(Array.isArray(persisted.logLines) ? persisted.logLines.slice() : [])
      const logTotal = ref(Number(persisted.logTotal) || 0)
      const logState = ref(persisted.logState || "empty")
      const logsError = ref(persisted.logsError || "")
      const logsLastRefreshedAt = ref(Number(persisted.logsLastRefreshedAt) || 0)
      const loadingLogs = ref(false)

      let projectsGen = 0
      let runsGen = 0
      let compareGen = 0
      let logsGen = 0
      let projectsController = null
      let runsController = null
      let compareController = null
      let logsController = null
      let inFlightLogSig = ""
      let logPollTimer = null
      let compareDebounceTimer = null
      let visibilityBound = false
      let viewUnmounted = false

      const activeCompositeProject = computed(() =>
        makeCompositeProjectKey(activeProjectSource.value, activeProject.value),
      )

      function syncStudioPersistence() {
        persisted.sourceFilter = sourceFilter.value
        persisted.activeProject = activeProject.value
        persisted.activeProjectSource = activeProjectSource.value
        persisted.runSearch = runSearch.value
        persisted.activeTab = activeTab.value
        persisted.selectedMetricKeys = selectedMetricKeys.value.slice()
        persisted.smoothing = smoothing.value
        persisted.logY = logY.value
        persisted.diffOnly = diffOnly.value
        persisted.configSearch = configSearch.value
        persisted.logRunId = logRunId.value
        persisted.logLevel = logLevel.value
        persisted.logLines = logLines.value.slice()
        persisted.logTotal = logTotal.value
        persisted.logState = logState.value
        persisted.logsError = logsError.value
        persisted.logsLastRefreshedAt = logsLastRefreshedAt.value
        persisted.initialized = true
      }

      if (activeProject.value && store.state.runs.length === 0) {
        const warmRuns = store.getCachedRuns(activeProjectSource.value, activeProject.value)
        if (warmRuns && Array.isArray(warmRuns.runs)) {
          store.state.runs = warmRuns.runs.slice()
          const validSelected = warmRuns.selectedRunIds.filter((id) =>
            warmRuns.runs.some((r) => r.run_id === id),
          )
          store.state.selectedRunIds = validSelected
          if (!logRunId.value || !validSelected.includes(logRunId.value)) {
            logRunId.value =
              warmRuns.logRunId && validSelected.includes(warmRuns.logRunId)
                ? warmRuns.logRunId
                : validSelected[0] || ""
          }
          const warmCompare = store.getCachedCompare(
            activeProjectSource.value,
            activeProject.value,
            validSelected,
            undefined,
          )
          if (warmCompare && warmCompare.data) {
            store.applyCompareSnapshot(
              activeProjectSource.value,
              activeProject.value,
              validSelected,
              warmCompare.data,
            )
          }
          if (logRunId.value && logLines.value.length === 0) {
            const warmLogs = store.getCachedLogs(
              activeProjectSource.value,
              activeProject.value,
              logRunId.value,
              logLevel.value,
            )
            if (warmLogs) {
              logLines.value = warmLogs.lines.slice()
              logTotal.value = warmLogs.totalLines
              logState.value = warmLogs.logState
              logsLastRefreshedAt.value = warmLogs.updatedAt
            }
          }
        }
      }

      const filteredRuns = computed(() => {
        const q = runSearch.value.trim().toLowerCase()
        const list = store.state.runs
        if (!q) return list
        return list.filter(
          (r) =>
            (r.name && r.name.toLowerCase().includes(q)) ||
            (r.run_id && r.run_id.toLowerCase().includes(q)),
        )
      })

      const selectedRunIdSet = computed(() => new Set(store.state.selectedRunIds))

      const runColorMap = computed(() => {
        const map = new Map()
        store.state.selectedRunIds.forEach((id, idx) => {
          map.set(id, RUN_PALETTE[idx % RUN_PALETTE.length])
        })
        return map
      })

      const currentCompareData = computed(() => {
        const cd = store.state.compareData
        const meta = store.state.compareMeta
        if (!cd || !meta) return null
        const curRunSig = store.state.selectedRunIds.slice().sort().join(",")
        if (
          meta.epoch !== store.state.scopeEpoch ||
          meta.source !== activeProjectSource.value ||
          meta.project !== activeProject.value ||
          meta.runIdsSignature !== curRunSig
        ) {
          return null
        }
        return cd
      })

      const comparedRuns = computed(() => {
        if (currentCompareData.value && Array.isArray(currentCompareData.value.runs)) {
          return currentCompareData.value.runs
        }
        return store.state.runs.filter((r) => selectedRunIdSet.value.has(r.run_id))
      })

      const availableScalarKeys = computed(() =>
        currentCompareData.value && Array.isArray(currentCompareData.value.available_scalar_keys)
          ? currentCompareData.value.available_scalar_keys
          : [],
      )

      const availableMediaKeys = computed(() =>
        currentCompareData.value && Array.isArray(currentCompareData.value.available_media_keys)
          ? currentCompareData.value.available_media_keys
          : [],
      )

      const configDiffRows = computed(() =>
        buildConfigDiffRows(
          comparedRuns.value,
          currentCompareData.value ? currentCompareData.value.config_diff : null,
          diffOnly.value,
          configSearch.value,
        ),
      )

      const summaryMetricRows = computed(() =>
        buildSummaryMetricRows(
          comparedRuns.value,
          availableScalarKeys.value,
          currentCompareData.value ? currentCompareData.value.curves : null,
          store.state.runs,
          configSearch.value,
        ),
      )

      const seriesByMetric = computed(() => {
        const result = new Map()
        const curves =
          currentCompareData.value && currentCompareData.value.curves
            ? currentCompareData.value.curves
            : null
        if (!curves || typeof curves !== "object") return result
        const runs = comparedRuns.value
        const colors = runColorMap.value
        for (const metricKey of Object.keys(curves)) {
          const metricCurves = curves[metricKey]
          if (!metricCurves || typeof metricCurves !== "object") continue
          const list = []
          for (const run of runs) {
            const entry = metricCurves[run.run_id]
            const pts = Array.isArray(entry)
              ? entry
              : entry && Array.isArray(entry.points)
                ? entry.points
                : null
            if (!pts) continue
            list.push({
              runId: run.run_id,
              name: run.name || run.run_id,
              color: colors.get(run.run_id) || RUN_PALETTE[0],
              points: pts,
              stats: entry && !Array.isArray(entry) && entry.stats ? entry.stats : null,
            })
          }
          result.set(metricKey, list)
        }
        return result
      })

      const diagnosticsList = computed(() =>
        flattenDiagnostics(
          currentCompareData.value ? currentCompareData.value.diagnostics : null,
          comparedRuns.value,
        ),
      )

      const selectedLogRun = computed(() => {
        if (!logRunId.value) return null
        return (
          comparedRuns.value.find((r) => r.run_id === logRunId.value) ||
          store.state.runs.find((r) => r.run_id === logRunId.value) ||
          null
        )
      })

      const isLogRunRunning = computed(() => {
        const runId = logRunId.value
        if (!runId) return false
        const overviewRuns =
          store.state.overview && Array.isArray(store.state.overview.recent_runs)
            ? store.state.overview.recent_runs
            : []
        const ovMatch = overviewRuns.find((r) => {
          if (!r || r.run_id !== runId) return false
          if (r.source && resolveProjectSource(r) !== activeProjectSource.value) return false
          if (r.project && r.project !== activeProject.value) return false
          return true
        })
        if (ovMatch && typeof ovMatch.state === "string" && ovMatch.state.trim()) {
          if (ovMatch.state.trim().toLowerCase() !== "running") {
            return false
          }
        }
        const run = selectedLogRun.value
        if (run && typeof run.state === "string" && run.state.trim()) {
          return run.state.trim().toLowerCase() === "running"
        }
        return Boolean(ovMatch && typeof ovMatch.state === "string" && ovMatch.state.trim().toLowerCase() === "running")
      })

      function isPageVisible() {
        if (typeof document === "undefined") return true
        return document.hidden !== true && document.visibilityState !== "hidden"
      }

      function clearCompareDebounce() {
        if (compareDebounceTimer !== null) {
          clearTimeout(compareDebounceTimer)
          compareDebounceTimer = null
        }
      }

      function clearLogTailTimer() {
        if (logPollTimer !== null) {
          clearTimeout(logPollTimer)
          logPollTimer = null
        }
      }

      function shouldLivePollLogs() {
        return (
          !viewUnmounted &&
          activeTab.value === "diagnostics" &&
          Boolean(activeProject.value) &&
          Boolean(logRunId.value) &&
          isLogRunRunning.value &&
          isPageVisible()
        )
      }

      function scheduleLogTailPoll() {
        clearLogTailTimer()
        if (!shouldLivePollLogs()) return
        logPollTimer = setTimeout(() => {
          logPollTimer = null
          if (!shouldLivePollLogs()) return
          if (loadingLogs.value) {
            scheduleLogTailPoll()
            return
          }
          void loadLogs(true, false)
        }, LOG_LIVE_POLL_INTERVAL_MS)
      }

      function abortChannel(channel) {
        if (channel === "projects" || channel === "all") {
          projectsGen += 1
          if (projectsController) {
            projectsController.abort()
            projectsController = null
          }
        }
        if (channel === "runs" || channel === "all") {
          runsGen += 1
          if (runsController) {
            runsController.abort()
            runsController = null
          }
        }
        if (channel === "compare" || channel === "all") {
          clearCompareDebounce()
          compareGen += 1
          if (compareController) {
            compareController.abort()
            compareController = null
          }
        }
        if (channel === "logs" || channel === "all") {
          logsGen += 1
          if (logsController) {
            logsController.abort()
            logsController = null
          }
          inFlightLogSig = ""
          loadingLogs.value = false
        }
        if (channel === "all") {
          clearLogTailTimer()
        }
      }

      function setActiveLogRunId(nextRunId) {
        const cleanNext = typeof nextRunId === "string" ? nextRunId : ""
        if (cleanNext === logRunId.value) return false
        abortChannel("logs")
        clearLogTailTimer()
        logRunId.value = cleanNext
        logLines.value = []
        logTotal.value = 0
        logState.value = "empty"
        logsError.value = ""
        logsLastRefreshedAt.value = 0
        if (cleanNext && activeProject.value) {
          const cachedLogs = store.getCachedLogs(
            activeProjectSource.value,
            activeProject.value,
            cleanNext,
            logLevel.value,
          )
          if (cachedLogs) {
            logLines.value = cachedLogs.lines.slice()
            logTotal.value = cachedLogs.totalLines
            logState.value = cachedLogs.logState
            logsLastRefreshedAt.value = cachedLogs.updatedAt
          }
        }
        syncStudioPersistence()
        return true
      }

      function clearCrossProjectState() {
        abortChannel("runs")
        abortChannel("compare")
        abortChannel("logs")
        clearLogTailTimer()
        store.invalidateRunWorkCache()
        store.state.runs = []
        store.state.selectedRunIds = []
        store.applyCompareSnapshot(activeProjectSource.value, activeProject.value, [], null)
        store.state.error = ""
        selectedMetricKeys.value = []
        logRunId.value = ""
        logLines.value = []
        logTotal.value = 0
        logState.value = "empty"
        logsError.value = ""
        logsLastRefreshedAt.value = 0
      }

      function findProjectRecord(compositeOrRawKey) {
        const parsed = parseCompositeProjectKey(compositeOrRawKey)
        if (!parsed.projectKey) return null
        if (parsed.source) {
          return (
            store.state.projects.find(
              (p) =>
                resolveProjectSource(p) === parsed.source &&
                (resolveProjectKey(p) === parsed.projectKey ||
                  p.id === parsed.projectKey ||
                  p.path === parsed.projectKey ||
                  p.name === parsed.projectKey),
            ) || null
          )
        }
        return (
          store.state.projects.find(
            (p) =>
              resolveProjectKey(p) === parsed.projectKey ||
              p.id === parsed.projectKey ||
              p.path === parsed.projectKey ||
              p.name === parsed.projectKey,
          ) || null
        )
      }

      function pickPreferredProject(list, filterMode, currentSource, currentProject, savedProject) {
        if (!Array.isArray(list) || list.length === 0) return null
        if (currentProject) {
          const exactMatch = list.find(
            (p) => resolveProjectSource(p) === currentSource && resolveProjectKey(p) === currentProject,
          )
          if (exactMatch) return exactMatch
        }
        if (savedProject) {
          const preferredSource =
            filterMode === "cloud"
              ? "cloud"
              : filterMode === "local"
                ? "local"
                : store.state.settings.active_source === "cloud"
                  ? "cloud"
                  : "local"
          const savedSameSource = list.find(
            (p) =>
              resolveProjectSource(p) === preferredSource &&
              (resolveProjectKey(p) === savedProject || p.name === savedProject),
          )
          if (savedSameSource) return savedSameSource
          const savedAny = list.find(
            (p) => resolveProjectKey(p) === savedProject || p.name === savedProject,
          )
          if (savedAny) return savedAny
        }
        return list[0]
      }

      function hydrateCachedProjectSlice(source, project) {
        const cachedRuns = store.getCachedRuns(source, project)
        if (!cachedRuns || !Array.isArray(cachedRuns.runs)) return false
        store.state.runs = cachedRuns.runs.slice()
        store.state.selectedRunIds = []
        logRunId.value = ""
        store.applyCompareSnapshot(source, project, [], null)
        return true
      }

      function switchProjectContext(nextSource, nextProject) {
        clearCrossProjectState()
        activeProjectSource.value = nextSource === "cloud" ? "cloud" : "local"
        activeProject.value = nextProject || ""
        if (activeProject.value) {
          hydrateCachedProjectSlice(activeProjectSource.value, activeProject.value)
        }
        syncStudioPersistence()
      }

      function consumePendingRunTarget(target) {
        if (!target || !target.project || !target.runId) return false
        store.state.pendingRunTarget = null
        const targetSource = target.source === "cloud" ? "cloud" : "local"
        if (sourceFilter.value !== "auto" && sourceFilter.value !== targetSource) {
          sourceFilter.value = "auto"
        }
        if (activeProjectSource.value !== targetSource || activeProject.value !== target.project) {
          switchProjectContext(targetSource, target.project)
        }
        void loadRunsForProject(true, target.runId)
        return true
      }

      async function loadProjectsAndRuns(projectHint, forceRefresh) {
        const pending = store.state.pendingRunTarget
        if (pending && pending.project && pending.runId) {
          consumePendingRunTarget(pending)
          void store.fetchProjects(sourceFilter.value).catch(() => {})
          return
        }
        abortChannel("projects")
        const myGen = projectsGen
        const reqEpoch = store.state.scopeEpoch
        const controller = new AbortController()
        projectsController = controller
        const requestedFilter = sourceFilter.value
        const startSource = activeProjectSource.value
        const startProject = activeProject.value
        const initialHint = typeof projectHint === "string" ? projectHint : startProject
        try {
          const list = await store.fetchProjects(requestedFilter, controller.signal)
          if (
            viewUnmounted ||
            controller.signal.aborted ||
            myGen !== projectsGen ||
            reqEpoch !== store.state.scopeEpoch
          ) {
            return
          }
          const compatibleList =
            requestedFilter === "auto"
              ? list
              : list.filter((p) => resolveProjectSource(p) === requestedFilter)
          if (compatibleList.length === 0) {
            activeProject.value = ""
            activeProjectSource.value = requestedFilter === "cloud" ? "cloud" : "local"
            clearCrossProjectState()
            syncStudioPersistence()
            return
          }
          const currentSource = activeProjectSource.value
          const currentProject = activeProject.value
          const userSwitchedProject = Boolean(
            currentProject && (currentProject !== startProject || currentSource !== startSource),
          )
          const effectiveHint = userSwitchedProject ? currentProject : initialHint
          const hintSource = userSwitchedProject
            ? currentSource
            : requestedFilter === "cloud"
              ? "cloud"
              : requestedFilter === "local"
                ? "local"
                : startSource
          const preferred = pickPreferredProject(
            compatibleList,
            requestedFilter,
            hintSource,
            effectiveHint,
            store.state.settings.active_project,
          )
          const nextProject = resolveProjectKey(preferred)
          const nextSource = resolveProjectSource(preferred)
          if (nextSource !== currentSource || nextProject !== currentProject) {
            switchProjectContext(nextSource, nextProject)
          } else {
            activeProjectSource.value = nextSource
            activeProject.value = nextProject
            syncStudioPersistence()
          }
          await loadRunsForProject(Boolean(forceRefresh), "")
        } catch (_err) {
          // Non-abort errors recorded in store.state.error.
        } finally {
          if (projectsController === controller) {
            projectsController = null
          }
        }
      }

      async function loadRunsForProject(forceRefresh, targetRunId) {
        const snapSource = activeProjectSource.value
        const snapProject = activeProject.value
        if (!snapProject) return
        const cached = !forceRefresh ? store.getCachedRuns(snapSource, snapProject) : null
        const isFreshCache =
          Boolean(cached && Array.isArray(cached.runs)) &&
          Date.now() - Number(cached.updatedAt || 0) < FRESH_RUNS_CACHE_TTL_MS
        if (isFreshCache) {
          const runs = cached.runs.slice()
          store.state.runs = runs
          const nextSelected = targetRunId
            ? runs.some((r) => r.run_id === targetRunId)
              ? [targetRunId]
              : []
            : store.state.selectedRunIds.filter((id) => runs.some((r) => r.run_id === id))
          applyRunSelectionAndSync(nextSelected, false)
          return
        }
        abortChannel("runs")
        const myGen = runsGen
        const reqEpoch = store.state.scopeEpoch
        const controller = new AbortController()
        runsController = controller
        try {
          const runs = await store.fetchRuns(snapSource, snapProject, 50, controller.signal)
          if (
            viewUnmounted ||
            controller.signal.aborted ||
            myGen !== runsGen ||
            reqEpoch !== store.state.scopeEpoch ||
            activeProjectSource.value !== snapSource ||
            activeProject.value !== snapProject
          ) {
            return
          }
          const nextSelected = targetRunId
            ? runs.some((r) => r.run_id === targetRunId)
              ? [targetRunId]
              : []
            : store.state.selectedRunIds.filter((id) => runs.some((r) => r.run_id === id))
          store.state.selectedRunIds = nextSelected

          const nextLogRunId = nextSelected.includes(logRunId.value)
            ? logRunId.value
            : nextSelected[0] || ""
          setActiveLogRunId(nextLogRunId)
          store.setCachedRuns(snapSource, snapProject, runs, nextSelected, nextLogRunId, false)
          syncStudioPersistence()

          if (nextSelected.length === 0) {
            abortChannel("compare")
            abortChannel("logs")
            clearLogTailTimer()
            store.applyCompareSnapshot(snapSource, snapProject, [], null)
            return
          }

          const requestedKeys =
            selectedMetricKeys.value.length > 0 ? selectedMetricKeys.value.slice() : undefined
          const tasks = [runCompare(requestedKeys)]
          if (activeTab.value === "diagnostics" && nextLogRunId) {
            tasks.push(loadLogs(false, false))
          } else {
            clearLogTailTimer()
          }
          await Promise.all(tasks)
        } catch (_err) {
          // Non-abort errors recorded in store.state.error.
        } finally {
          if (runsController === controller) {
            runsController = null
          }
        }
      }

      async function runCompare(requestedKeys) {
        const snapSource = activeProjectSource.value
        const snapProject = activeProject.value
        const snapRunIds = store.state.selectedRunIds.slice()
        if (!snapProject || snapRunIds.length === 0) {
          abortChannel("compare")
          store.applyCompareSnapshot(snapSource, snapProject, [], null)
          selectedMetricKeys.value = []
          syncStudioPersistence()
          return
        }
        abortChannel("compare")
        const myGen = compareGen
        const reqEpoch = store.state.scopeEpoch
        const controller = new AbortController()
        compareController = controller
        try {
          const data = await store.fetchCompare(
            snapSource,
            snapProject,
            snapRunIds,
            requestedKeys,
            400,
            "step",
            controller.signal,
          )
          if (
            viewUnmounted ||
            controller.signal.aborted ||
            myGen !== compareGen ||
            reqEpoch !== store.state.scopeEpoch ||
            activeProjectSource.value !== snapSource ||
            activeProject.value !== snapProject
          ) {
            return
          }
          if (data) {
            const avail = Array.isArray(data.available_scalar_keys) ? data.available_scalar_keys : []
            const validSel = selectedMetricKeys.value.filter((k) => avail.includes(k))
            if (validSel.length > 0) {
              selectedMetricKeys.value = validSel
            } else if (Array.isArray(data.selected_keys) && data.selected_keys.length > 0) {
              selectedMetricKeys.value = data.selected_keys.slice(0, 4)
            } else {
              selectedMetricKeys.value = selectDefaultMetricKeys(avail, 4)
            }
          }
          syncStudioPersistence()
        } catch (_err) {
          // Non-abort errors recorded in store.state.error.
        } finally {
          if (compareController === controller) {
            compareController = null
          }
        }
      }

      async function loadLogs(isBackgroundTail, force) {
        if (viewUnmounted) return
        const snapSource = activeProjectSource.value
        const snapProject = activeProject.value
        const snapRunId = logRunId.value
        const snapLevel = logLevel.value
        if (!snapProject || !snapRunId) {
          abortChannel("logs")
          logLines.value = []
          logTotal.value = 0
          logState.value = "empty"
          logsError.value = ""
          syncStudioPersistence()
          scheduleLogTailPoll()
          return
        }
        const sig = `${snapSource}:${snapProject}|${snapRunId}|${snapLevel}`
        if (!force && loadingLogs.value && inFlightLogSig === sig) {
          return
        }
        const cached = store.getCachedLogs(snapSource, snapProject, snapRunId, snapLevel)
        if (!isBackgroundTail && cached && logLines.value.length === 0) {
          logLines.value = cached.lines.slice()
          logTotal.value = cached.totalLines
          logState.value = cached.logState
          logsLastRefreshedAt.value = cached.updatedAt
        }

        abortChannel("logs")
        clearLogTailTimer()
        const myGen = logsGen
        const reqEpoch = store.state.scopeEpoch
        const controller = new AbortController()
        logsController = controller
        inFlightLogSig = sig
        logsError.value = ""
        loadingLogs.value = true

        try {
          const res = await store.fetchLogs(
            snapSource,
            snapProject,
            snapRunId,
            snapLevel,
            120,
            controller.signal,
          )
          if (
            viewUnmounted ||
            controller.signal.aborted ||
            myGen !== logsGen ||
            reqEpoch !== store.state.scopeEpoch ||
            activeProjectSource.value !== snapSource ||
            activeProject.value !== snapProject ||
            logRunId.value !== snapRunId ||
            logLevel.value !== snapLevel
          ) {
            return
          }
          const lines = res && Array.isArray(res.lines) ? res.lines : []
          const total =
            res && Number.isFinite(Number(res.total_lines)) ? Number(res.total_lines) : lines.length
          const nextState =
            res && typeof res.logState === "string" && res.logState
              ? res.logState
              : lines.length > 0
                ? "ready"
                : "empty"
          logLines.value = lines
          logTotal.value = total
          logState.value = nextState
          logsLastRefreshedAt.value = Date.now()
          logsError.value = ""
          syncStudioPersistence()
        } catch (err) {
          if (
            viewUnmounted ||
            isAbortError(err) ||
            myGen !== logsGen ||
            reqEpoch !== store.state.scopeEpoch ||
            controller.signal.aborted ||
            activeProjectSource.value !== snapSource ||
            activeProject.value !== snapProject ||
            logRunId.value !== snapRunId ||
            logLevel.value !== snapLevel
          ) {
            return
          }
          if (!cached || !isBackgroundTail) {
            logLines.value = []
            logTotal.value = 0
            logState.value = "empty"
          }
          logsError.value = extractApiError(err, tr("diag.logsLoadFailed", {}))
          syncStudioPersistence()
        } finally {
          if (logsController === controller) {
            logsController = null
            inFlightLogSig = ""
          }
          if (myGen === logsGen) {
            loadingLogs.value = false
          }
          if (!viewUnmounted) {
            scheduleLogTailPoll()
          }
        }
      }

      function applyRunSelectionAndSync(nextIds, debounceCompare) {
        abortChannel("compare")
        store.state.selectedRunIds = nextIds
        const nextLogRunId = nextIds.includes(logRunId.value) ? logRunId.value : nextIds[0] || ""
        const logRunChanged = setActiveLogRunId(nextLogRunId)
        store.setCachedRuns(
          activeProjectSource.value,
          activeProject.value,
          store.state.runs,
          nextIds,
          nextLogRunId,
          true,
        )
        syncStudioPersistence()
        if (nextIds.length === 0) {
          abortChannel("logs")
          clearLogTailTimer()
          store.applyCompareSnapshot(activeProjectSource.value, activeProject.value, [], null)
          selectedMetricKeys.value = []
          syncStudioPersistence()
          return
        }
        const requestedKeys =
          selectedMetricKeys.value.length > 0 ? selectedMetricKeys.value.slice() : undefined
        const cachedCompare = store.getCachedCompare(
          activeProjectSource.value,
          activeProject.value,
          nextIds,
          requestedKeys,
        )
        if (cachedCompare && cachedCompare.data) {
          store.applyCompareSnapshot(
            activeProjectSource.value,
            activeProject.value,
            nextIds,
            cachedCompare.data,
          )
        } else {
          store.applyCompareSnapshot(activeProjectSource.value, activeProject.value, [], null)
        }
        if (debounceCompare) {
          compareDebounceTimer = setTimeout(() => {
            compareDebounceTimer = null
            if (viewUnmounted) return
            const keysNow =
              selectedMetricKeys.value.length > 0 ? selectedMetricKeys.value.slice() : undefined
            void runCompare(keysNow)
          }, RUN_SELECT_DEBOUNCE_MS)
        } else {
          void runCompare(requestedKeys)
        }
        if (activeTab.value === "diagnostics") {
          if (logRunChanged) {
            void loadLogs(false, false)
          } else {
            scheduleLogTailPoll()
          }
        }
      }

      function toggleRunSelection(runId) {
        const current = store.state.selectedRunIds.slice()
        const idx = current.indexOf(runId)
        if (idx >= 0) {
          current.splice(idx, 1)
        } else if (current.length < MAX_COMPARE_RUNS) {
          current.push(runId)
        }
        applyRunSelectionAndSync(current, true)
      }

      function selectLatestRun() {
        const first = filteredRuns.value[0] || store.state.runs[0]
        if (!first) return
        applyRunSelectionAndSync([first.run_id], false)
      }

      function selectTopRuns() {
        applyRunSelectionAndSync(filteredRuns.value.slice(0, 4).map((r) => r.run_id), false)
      }

      function clearSelectedRuns() {
        applyRunSelectionAndSync([], false)
      }

      function toggleMetricKey(metricKey) {
        const cur = selectedMetricKeys.value.slice()
        const idx = cur.indexOf(metricKey)
        if (idx >= 0) {
          cur.splice(idx, 1)
        } else {
          cur.push(metricKey)
        }
        selectedMetricKeys.value = cur
        syncStudioPersistence()
        if (
          cur.length > 0 &&
          currentCompareData.value &&
          currentCompareData.value.curves &&
          !Object.prototype.hasOwnProperty.call(currentCompareData.value.curves, metricKey)
        ) {
          void runCompare(cur)
        }
      }

      async function handleCopyBrief() {
        const text = buildDiagnosticBrief(currentCompareData.value, store.state.overview)
        try {
          if (typeof navigator !== "undefined" && navigator.clipboard && navigator.clipboard.writeText) {
            await navigator.clipboard.writeText(text)
          }
          copiedBrief.value = true
          notify(tr("studio.copiedBrief", {}), "success")
          setTimeout(() => {
            copiedBrief.value = false
          }, 1800)
        } catch (_err) {
          notify("Clipboard unavailable", "warning")
        }
      }

      function handleOpenSettings() {
        const pkg = kt && kt.package ? kt.package : "kohaku-swanlab"
        openTab({
          kind: "settings",
          id: "settings",
          section: `ext:${pkg}/swanlab-settings`,
        })
      }

      function onVisibilityChange() {
        if (viewUnmounted) return
        if (!isPageVisible()) {
          clearLogTailTimer()
        } else if (shouldLivePollLogs()) {
          void loadLogs(true, false)
        }
      }

      function switchStudioTab(nextTab) {
        if (activeTab.value === nextTab) return
        activeTab.value = nextTab
        syncStudioPersistence()
        if (nextTab === "diagnostics") {
          if (logRunId.value) {
            void loadLogs(false, false)
          } else {
            scheduleLogTailPoll()
          }
        } else {
          abortChannel("logs")
          clearLogTailTimer()
        }
      }

      function handleSourceFilterChange(nextFilter) {
        if (sourceFilter.value === nextFilter) return
        const projectHint = activeProject.value
        sourceFilter.value = nextFilter
        abortChannel("projects")
        clearCrossProjectState()
        store.state.projects = []
        activeProject.value = ""
        activeProjectSource.value = nextFilter === "cloud" ? "cloud" : "local"
        const cachedProjects = store.getCachedProjects(nextFilter)
        if (cachedProjects && Array.isArray(cachedProjects.projects) && cachedProjects.projects.length > 0) {
          const matching =
            nextFilter === "auto"
              ? cachedProjects.projects
              : cachedProjects.projects.filter((p) => resolveProjectSource(p) === nextFilter)
          if (matching.length > 0) {
            store.state.projects = matching.slice()
            const target = pickPreferredProject(
              matching,
              nextFilter,
              nextFilter === "cloud" ? "cloud" : "local",
              projectHint,
              store.state.settings.active_project,
            )
            if (target) {
              switchProjectContext(resolveProjectSource(target), resolveProjectKey(target))
            }
          }
        }
        syncStudioPersistence()
        void loadProjectsAndRuns(projectHint)
      }

      watch(isLogRunRunning, (running) => {
        if (!running) {
          clearLogTailTimer()
        } else if (shouldLivePollLogs() && !loadingLogs.value && logPollTimer === null) {
          scheduleLogTailPoll()
        }
      })

      watch(
        () => store.state.pendingRunTarget,
        (target) => {
          if (!target || viewUnmounted) return
          consumePendingRunTarget(target)
        },
      )

      watch(
        () => store.state.scopeEpoch,
        (nextEpoch, prevEpoch) => {
          if (nextEpoch === prevEpoch || viewUnmounted) return
          abortChannel("all")
          clearLogTailTimer()
          activeProject.value = ""
          activeProjectSource.value = sourceFilter.value === "cloud" ? "cloud" : "local"
          logRunId.value = ""
          logLines.value = []
          logTotal.value = 0
          logState.value = "empty"
          logsError.value = ""
          logsLastRefreshedAt.value = 0
          selectedMetricKeys.value = []
          syncStudioPersistence()
          void loadProjectsAndRuns("")
        },
      )

      onMounted(() => {
        if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
          document.addEventListener("visibilitychange", onVisibilityChange)
          visibilityBound = true
        }
        void loadProjectsAndRuns(activeProject.value)
      })

      onBeforeUnmount(() => {
        viewUnmounted = true
        syncStudioPersistence()
        abortChannel("all")
        if (visibilityBound && typeof document !== "undefined" && typeof document.removeEventListener === "function") {
          document.removeEventListener("visibilitychange", onVisibilityChange)
          visibilityBound = false
        }
        unregisterOwner()
      })

      function renderCurvesTab() {
        if (availableScalarKeys.value.length === 0) {
          return h("div", { class: "ksl-empty-panel", "data-testid": "ksl-curves-empty" }, tr("curves.empty", {}))
        }
        const activeKeys =
          selectedMetricKeys.value.length > 0
            ? selectedMetricKeys.value
            : selectDefaultMetricKeys(availableScalarKeys.value, 4)

        return h("div", { class: "ksl-curves-pane", "data-testid": "ksl-curves-pane" }, [
          h("div", { class: "ksl-curves-controls" }, [
            h("div", { class: "ksl-metric-chips" }, [
              h("span", { class: "ksl-control-label" }, tr("curves.metricsLabel", {})),
              ...availableScalarKeys.value.map((k) => {
                const on = activeKeys.includes(k)
                return h(
                  "button",
                  {
                    key: k,
                    type: "button",
                    class: ["ksl-chip", on ? "ksl-chip--active" : ""],
                    "data-testid": `ksl-metric-chip-${k}`,
                    onClick: () => toggleMetricKey(k),
                  },
                  k,
                )
              }),
            ]),
            h("div", { class: "ksl-curve-opts" }, [
              h("label", { class: "ksl-inline-field" }, [
                h("span", null, `${tr("curves.smoothing", {})}: ${smoothing.value.toFixed(2)}`),
                h("input", {
                  type: "range",
                  min: "0",
                  max: "0.99",
                  step: "0.01",
                  value: smoothing.value,
                  class: "ksl-slider",
                  "data-testid": "ksl-ema-slider",
                  onInput: (ev) => {
                    smoothing.value = clampNumber(ev.target.value, 0, 0.99, 0.6)
                    syncStudioPersistence()
                  },
                }),
              ]),
              h(
                "button",
                {
                  type: "button",
                  class: ["ksl-btn ksl-btn--sm", logY.value ? "ksl-btn--active" : ""],
                  "data-testid": "ksl-logy-toggle",
                  onClick: () => {
                    logY.value = !logY.value
                    syncStudioPersistence()
                  },
                },
                tr("curves.logY", {}),
              ),
            ]),
          ]),
          h(
            "div",
            { class: "ksl-chart-grid" },
            activeKeys.map((k) =>
              h(MetricChart, {
                key: k,
                metricKey: k,
                seriesList: seriesByMetric.value.get(k) || [],
                smoothing: smoothing.value,
                logY: logY.value,
                stepLabel: tr("curves.step", {}),
                rawLabel: tr("curves.raw", {}),
                emaLabel: tr("curves.smoothed", {}),
              }),
            ),
          ),
        ])
      }

      function renderConfigDiffTab() {
        return h("div", { class: "ksl-config-pane", "data-testid": "ksl-config-pane" }, [
          h("div", { class: "ksl-config-toolbar" }, [
            h(
              "button",
              {
                type: "button",
                class: ["ksl-btn ksl-btn--sm", diffOnly.value ? "ksl-btn--active" : ""],
                "data-testid": "ksl-config-diff-only",
                onClick: () => {
                  diffOnly.value = !diffOnly.value
                  syncStudioPersistence()
                },
              },
              tr("config.diffOnly", {}),
            ),
            h("input", {
              type: "search",
              class: "ksl-input ksl-input--sm",
              value: configSearch.value,
              placeholder: tr("config.searchPlaceholder", {}),
              "data-testid": "ksl-config-search",
              onInput: (ev) => {
                configSearch.value = ev.target.value
                syncStudioPersistence()
              },
            }),
          ]),
          h("h4", { class: "ksl-section-title" }, tr("config.sectionHyperparams", {})),
          configDiffRows.value.length === 0
            ? h("div", { class: "ksl-empty-panel" }, tr("config.noDiff", {}))
            : h("div", { class: "ksl-table-wrap" }, [
                h("table", { class: "ksl-table", "data-testid": "ksl-config-table" }, [
                  h("thead", null, [
                    h("tr", null, [
                      h("th", null, tr("config.colParam", {})),
                      ...comparedRuns.value.map((r) =>
                        h("th", { key: r.run_id }, [
                          h("span", {
                            class: "ksl-dot",
                            style: { backgroundColor: runColorMap.value.get(r.run_id) || RUN_PALETTE[0] },
                          }),
                          ` ${r.name || r.run_id}`,
                        ]),
                      ),
                    ]),
                  ]),
                  h(
                    "tbody",
                    null,
                    configDiffRows.value.map((row) =>
                      h(
                        "tr",
                        { key: row.key, class: row.isChanged ? "ksl-row--diff" : "" },
                        [
                          h("td", { class: "ksl-mono ksl-cell-key" }, row.key),
                          ...row.values.map((val, idx) =>
                            h("td", { key: `${row.key}-${idx}`, class: "ksl-mono" }, val),
                          ),
                        ],
                      ),
                    ),
                  ),
                ]),
              ]),
          h("h4", { class: "ksl-section-title" }, tr("config.sectionSummary", {})),
          summaryMetricRows.value.length === 0
            ? h("div", { class: "ksl-empty-panel" }, tr("config.noSummary", {}))
            : h("div", { class: "ksl-table-wrap" }, [
                h("table", { class: "ksl-table", "data-testid": "ksl-summary-table" }, [
                  h("thead", null, [
                    h("tr", null, [
                      h("th", null, tr("config.colMetric", {})),
                      ...comparedRuns.value.map((r) =>
                        h("th", { key: r.run_id }, r.name || r.run_id),
                      ),
                    ]),
                  ]),
                  h(
                    "tbody",
                    null,
                    summaryMetricRows.value.map((row) =>
                      h("tr", { key: row.key }, [
                        h("td", { class: "ksl-mono ksl-cell-key" }, row.key),
                        ...row.cells.map((cell, idx) =>
                          h(
                            "td",
                            { key: `${row.key}-${idx}`, class: "ksl-mono" },
                            `${cell.latest} (${cell.min} / ${cell.max})`,
                          ),
                        ),
                      ]),
                    ),
                  ),
                ]),
              ]),
        ])
      }

      function renderDiagnosticsTab() {
        return h("div", { class: "ksl-diag-pane", "data-testid": "ksl-diag-pane" }, [
          h("h4", { class: "ksl-section-title" }, tr("diag.sectionHealth", {})),
          diagnosticsList.value.length === 0
            ? h("div", { class: "ksl-health-ok", "data-testid": "ksl-diag-healthy" }, [
                h("span", { class: "ksl-status-dot ksl-status-dot--ok" }),
                h("div", null, [
                  h("strong", null, tr("diag.healthyTitle", {})),
                  h("p", { class: "ksl-muted-text" }, tr("diag.healthyDesc", {})),
                ]),
              ])
            : h(
                "div",
                { class: "ksl-diag-grid", "data-testid": "ksl-diag-list" },
                diagnosticsList.value.map((item, idx) =>
                  h(
                    "article",
                    {
                      key: idx,
                      class: [
                        "ksl-diag-card",
                        `ksl-diag-card--${item.severity || item.level || "warn"}`,
                      ],
                    },
                    [
                      h("header", { class: "ksl-diag-head" }, [
                        h(
                          "span",
                          { class: ["ksl-badge", `ksl-badge--${item.severity || item.level || "warn"}`] },
                          item.kind || item.type || "ALERT",
                        ),
                        h("strong", null, item.run_name || item.run_id || ""),
                        item.metric_key ? h("span", { class: "ksl-mono" }, item.metric_key) : null,
                        item.step !== undefined && item.step !== null
                          ? h("span", { class: "ksl-muted-text" }, `Step ${item.step}`)
                          : null,
                      ]),
                      h("p", { class: "ksl-diag-msg" }, item.message || item.summary || ""),
                    ],
                  ),
                ),
              ),

          h("div", { class: "ksl-logs-header" }, [
            h("h4", { class: "ksl-section-title" }, tr("diag.logsHeader", {})),
            h("div", { class: "ksl-logs-controls" }, [
              h(
                "select",
                {
                  class: "ksl-select",
                  value: logRunId.value,
                  "data-testid": "ksl-log-run-select",
                  onChange: (ev) => {
                    const nextRunId = ev.target.value
                    if (!setActiveLogRunId(nextRunId)) return
                    if (activeTab.value === "diagnostics") {
                      void loadLogs(false, false)
                    }
                  },
                },
                comparedRuns.value.map((r) =>
                  h("option", { key: r.run_id, value: r.run_id }, r.name || r.run_id),
                ),
              ),
              h("div", { class: "ksl-segmented" }, [
                h(
                  "button",
                  {
                    type: "button",
                    class: ["ksl-seg-btn", logLevel.value === "ALL" ? "ksl-seg-btn--active" : ""],
                    "data-testid": "ksl-log-level-all",
                    onClick: () => {
                      if (logLevel.value === "ALL") return
                      logLevel.value = "ALL"
                      logLines.value = []
                      logTotal.value = 0
                      logsError.value = ""
                      syncStudioPersistence()
                      if (activeTab.value === "diagnostics") {
                        void loadLogs(false, false)
                      }
                    },
                  },
                  tr("diag.logsAll", {}),
                ),
                h(
                  "button",
                  {
                    type: "button",
                    class: ["ksl-seg-btn", logLevel.value === "ERROR" ? "ksl-seg-btn--active" : ""],
                    "data-testid": "ksl-log-level-error",
                    onClick: () => {
                      if (logLevel.value === "ERROR") return
                      logLevel.value = "ERROR"
                      logLines.value = []
                      logTotal.value = 0
                      logsError.value = ""
                      syncStudioPersistence()
                      if (activeTab.value === "diagnostics") {
                        void loadLogs(false, false)
                      }
                    },
                  },
                  tr("diag.logsError", {}),
                ),
              ]),
              h(
                "button",
                {
                  type: "button",
                  class: "ksl-btn ksl-btn--sm",
                  disabled: loadingLogs.value,
                  "data-testid": "ksl-log-refresh",
                  onClick: () => void loadLogs(false, true),
                },
                tr("diag.logsRefresh", {}),
              ),
              isLogRunRunning.value
                ? h("span", { class: "ksl-live-pill", "data-testid": "ksl-logs-live-badge" }, [
                    h("span", { class: "ksl-live-dot" }),
                    tr("diag.logsLiveBadge", {}),
                  ])
                : null,
              logsLastRefreshedAt.value > 0
                ? h(
                    "span",
                    { class: "ksl-muted-text", "data-testid": "ksl-logs-updated-at" },
                    tr("diag.logsUpdatedAt", { time: formatRefreshTime(logsLastRefreshedAt.value) }),
                  )
                : null,
              h("span", { class: "ksl-muted-text" }, tr("diag.logsLinesCount", { count: logTotal.value })),
            ]),
          ]),
          logsError.value
            ? h("div", { class: "ksl-error-banner", role: "alert", "data-testid": "ksl-logs-error" }, logsError.value)
            : null,
          logLines.value.length === 0
            ? h("div", { class: "ksl-empty-panel", "data-testid": "ksl-logs-empty" }, tr("diag.logsEmpty", {}))
            : h(
                "pre",
                { class: "ksl-log-viewer", "data-testid": "ksl-log-viewer" },
                logLines.value.map((entry, idx) =>
                  h(
                    "div",
                    {
                      key: idx,
                      class: [
                        "ksl-log-line",
                        entry.level === "ERROR" ? "ksl-log-line--error" : "",
                      ],
                    },
                    entry.timestamp ? `[${entry.timestamp}] ${entry.line}` : entry.line,
                  ),
                ),
              ),
        ])
      }

      return () =>
        h("div", { class: "ksl-studio", "data-testid": "ksl-studio-root" }, [
          h("header", { class: "ksl-topbar" }, [
            h("div", { class: "ksl-topbar-left" }, [
              h("h2", { class: "ksl-studio-title" }, tr("studio.title", {})),
              h("div", { class: "ksl-segmented" }, [
                h(
                  "button",
                  {
                    type: "button",
                    class: ["ksl-seg-btn", sourceFilter.value === "auto" ? "ksl-seg-btn--active" : ""],
                    "data-testid": "ksl-source-all",
                    onClick: () => handleSourceFilterChange("auto"),
                  },
                  tr("studio.sourceAll", {}),
                ),
                h(
                  "button",
                  {
                    type: "button",
                    class: ["ksl-seg-btn", sourceFilter.value === "local" ? "ksl-seg-btn--active" : ""],
                    "data-testid": "ksl-source-local",
                    onClick: () => handleSourceFilterChange("local"),
                  },
                  tr("studio.sourceLocal", {}),
                ),
                h(
                  "button",
                  {
                    type: "button",
                    class: ["ksl-seg-btn", sourceFilter.value === "cloud" ? "ksl-seg-btn--active" : ""],
                    "data-testid": "ksl-source-cloud",
                    onClick: () => handleSourceFilterChange("cloud"),
                  },
                  tr("studio.sourceCloud", {}),
                ),
              ]),
              h(
                "select",
                {
                  class: "ksl-select",
                  value: activeCompositeProject.value,
                  "aria-label": tr("studio.projectLabel", {}),
                  "data-testid": "ksl-project-select",
                  onChange: (ev) => {
                    const chosenComposite = ev.target.value
                    if (chosenComposite === activeCompositeProject.value) return
                    const found = findProjectRecord(chosenComposite)
                    const parsed = parseCompositeProjectKey(chosenComposite)
                    const nextSource = found ? resolveProjectSource(found) : parsed.source || "local"
                    const nextProject = found ? resolveProjectKey(found) : parsed.projectKey
                    switchProjectContext(nextSource, nextProject)
                    void loadRunsForProject(false, "")
                  },
                },
                store.state.projects.length === 0
                  ? [h("option", { value: "" }, tr("studio.projectEmpty", {}))]
                  : store.state.projects.map((p) => {
                      const compositeKey = resolveCompositeProjectKey(p)
                      const projectKey = resolveProjectKey(p)
                      const sourceLabel =
                        resolveProjectSource(p) === "cloud"
                          ? tr("studio.sourceCloud", {})
                          : tr("studio.sourceLocal", {})
                      return h(
                        "option",
                        { key: compositeKey, value: compositeKey },
                        `${p.name || projectKey} [${sourceLabel}] (${p.run_count ?? 0})`,
                      )
                    }),
              ),
            ]),
            h("div", { class: "ksl-topbar-right" }, [
              store.state.overviewState === "loading"
                ? h(
                    "span",
                    { class: "ksl-sync-pill", "data-testid": "ksl-overview-loading" },
                    tr("studio.overviewLoading", {}),
                  )
                : store.state.overviewState === "degraded"
                  ? h(
                      "span",
                      { class: "ksl-sync-pill ksl-sync-pill--warn", "data-testid": "ksl-overview-degraded" },
                      tr("studio.overviewDegraded", {}),
                    )
                  : null,
              h(
                "button",
                {
                  type: "button",
                  class: ["ksl-btn ksl-btn--sm", store.state.autoPoll ? "ksl-btn--active" : ""],
                  "data-testid": "ksl-autopoll-toggle",
                  onClick: () => store.setAutoPoll(!store.state.autoPoll),
                },
                tr("studio.autoPoll", {}),
              ),
              h(
                "button",
                {
                  type: "button",
                  class: "ksl-btn ksl-btn--sm",
                  disabled: store.state.loadingProjects || store.state.loadingRuns,
                  "data-testid": "ksl-refresh-btn",
                  onClick: () => void loadProjectsAndRuns(activeProject.value, true),
                },
                [iconRefresh(), h("span", null, tr("studio.refresh", {}))],
              ),
              h(
                "button",
                {
                  type: "button",
                  class: "ksl-btn ksl-btn--sm ksl-btn--primary",
                  "data-testid": "ksl-copy-brief-btn",
                  onClick: () => void handleCopyBrief(),
                },
                [
                  iconCopy(),
                  h("span", null, copiedBrief.value ? tr("studio.copiedBrief", {}) : tr("studio.copyBrief", {})),
                ],
              ),
              h(
                "button",
                {
                  type: "button",
                  class: "ksl-btn ksl-btn--sm",
                  "data-testid": "ksl-open-settings-btn",
                  onClick: handleOpenSettings,
                },
                [iconSliders(), h("span", null, tr("studio.openSettings", {}))],
              ),
            ]),
          ]),

          store.state.error
            ? h("div", { class: "ksl-error-banner", role: "alert", "data-testid": "ksl-studio-error" }, store.state.error)
            : null,

          h("div", { class: "ksl-workspace" }, [
            h("aside", { class: "ksl-sidebar", "data-testid": "ksl-run-sidebar" }, [
              h("div", { class: "ksl-sidebar-head" }, [
                h("strong", null, tr("studio.runsHeader", {})),
                h(
                  "span",
                  { class: "ksl-muted-text" },
                  tr("studio.runsSelected", {
                    count: store.state.selectedRunIds.length,
                    max: MAX_COMPARE_RUNS,
                  }),
                ),
              ]),
              h("input", {
                type: "search",
                class: "ksl-input ksl-input--sm",
                value: runSearch.value,
                placeholder: tr("studio.runsSearchPlaceholder", {}),
                "data-testid": "ksl-run-search",
                onInput: (ev) => {
                  runSearch.value = ev.target.value
                  syncStudioPersistence()
                },
              }),
              h("div", { class: "ksl-sidebar-actions" }, [
                h(
                  "button",
                  {
                    type: "button",
                    class: "ksl-btn ksl-btn--xs",
                    "data-testid": "ksl-runs-select-top",
                    onClick: selectTopRuns,
                  },
                  tr("studio.runsSelectTop", {}),
                ),
                h(
                  "button",
                  {
                    type: "button",
                    class: "ksl-btn ksl-btn--xs",
                    "data-testid": "ksl-runs-clear",
                    onClick: clearSelectedRuns,
                  },
                  tr("studio.runsClear", {}),
                ),
              ]),
              filteredRuns.value.length === 0
                ? h("div", { class: "ksl-empty-panel" }, tr("studio.runsEmpty", {}))
                : h(
                    "ul",
                    { class: "ksl-run-list" },
                    filteredRuns.value.map((run) => {
                      const checked = selectedRunIdSet.value.has(run.run_id)
                      const color = runColorMap.value.get(run.run_id) || "transparent"
                      return h(
                        "li",
                        {
                          key: run.run_id,
                          class: ["ksl-run-item", checked ? "ksl-run-item--selected" : ""],
                          "data-testid": `ksl-run-item-${run.run_id}`,
                          onClick: () => toggleRunSelection(run.run_id),
                        },
                        [
                          h("input", {
                            type: "checkbox",
                            checked,
                            class: "ksl-run-check",
                            "data-testid": `ksl-run-check-${run.run_id}`,
                            onClick: (ev) => ev.stopPropagation(),
                            onChange: () => toggleRunSelection(run.run_id),
                          }),
                          h("span", {
                            class: "ksl-dot",
                            style: {
                              backgroundColor: checked ? color : "var(--ksl-border)",
                            },
                          }),
                          h("div", { class: "ksl-run-meta" }, [
                            h("div", { class: "ksl-run-name" }, run.name || run.run_id),
                            h("div", { class: "ksl-run-sub" }, [
                              h(
                                "span",
                                {
                                  class: [
                                    "ksl-badge",
                                    `ksl-badge--${resolveRunBadgeTone(run.alert_level, run.state)}`,
                                  ],
                                },
                                formatRunState(run.state),
                              ),
                              h("span", { class: "ksl-mono" }, `Step ${formatRunStep(run.latest_step)}`),
                            ]),
                          ]),
                        ],
                      )
                    }),
                  ),
            ]),

            h("main", { class: "ksl-main" }, [
              h("nav", { class: "ksl-tabs", role: "tablist" }, [
                h(
                  "button",
                  {
                    type: "button",
                    role: "tab",
                    "aria-selected": String(activeTab.value === "curves"),
                    class: ["ksl-tab", activeTab.value === "curves" ? "ksl-tab--active" : ""],
                    "data-testid": "ksl-tab-curves",
                    onClick: () => switchStudioTab("curves"),
                  },
                  tr("studio.tabCurves", {}),
                ),
                h(
                  "button",
                  {
                    type: "button",
                    role: "tab",
                    "aria-selected": String(activeTab.value === "samples"),
                    class: ["ksl-tab", activeTab.value === "samples" ? "ksl-tab--active" : ""],
                    "data-testid": "ksl-tab-samples",
                    onClick: () => switchStudioTab("samples"),
                  },
                  tr("studio.tabSamples", {}),
                ),
                h(
                  "button",
                  {
                    type: "button",
                    role: "tab",
                    "aria-selected": String(activeTab.value === "config"),
                    class: ["ksl-tab", activeTab.value === "config" ? "ksl-tab--active" : ""],
                    "data-testid": "ksl-tab-config",
                    onClick: () => switchStudioTab("config"),
                  },
                  tr("studio.tabConfig", {}),
                ),
                h(
                  "button",
                  {
                    type: "button",
                    role: "tab",
                    "aria-selected": String(activeTab.value === "diagnostics"),
                    class: ["ksl-tab", activeTab.value === "diagnostics" ? "ksl-tab--active" : ""],
                    "data-testid": "ksl-tab-diagnostics",
                    onClick: () => switchStudioTab("diagnostics"),
                  },
                  tr("studio.tabDiagnostics", {}),
                ),
              ]),

              store.state.selectedRunIds.length === 0
                ? h("div", { class: "ksl-empty-panel", "data-testid": "ksl-select-prompt" }, [
                    h("div", null, tr("studio.selectRunsPrompt", {})),
                    store.state.runs.length > 0
                      ? h(
                          "div",
                          {
                            class: "ksl-sidebar-actions",
                            style: { justifyContent: "center", marginTop: "12px" },
                          },
                          [
                            h(
                              "button",
                              {
                                type: "button",
                                class: "ksl-btn ksl-btn--sm ksl-btn--primary",
                                "data-testid": "ksl-empty-select-latest",
                                onClick: selectLatestRun,
                              },
                              tr("studio.runsSelectLatest", {}),
                            ),
                            h(
                              "button",
                              {
                                type: "button",
                                class: "ksl-btn ksl-btn--sm",
                                "data-testid": "ksl-empty-select-top4",
                                onClick: selectTopRuns,
                              },
                              tr("studio.runsSelectTop", {}),
                            ),
                          ],
                        )
                      : null,
                  ])
                : activeTab.value === "curves"
                  ? renderCurvesTab()
                  : activeTab.value === "samples"
                    ? h(SampleGallery, {
                        store,
                        source: activeProjectSource.value,
                        project: activeProject.value,
                        runs: comparedRuns.value,
                        availableMediaKeys: availableMediaKeys.value,
                        tr,
                      })
                    : activeTab.value === "config"
                      ? renderConfigDiffTab()
                      : renderDiagnosticsTab(),
            ]),
          ]),
        ])
    },
  })
}
