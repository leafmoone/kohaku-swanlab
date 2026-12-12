import { computed, h, onBeforeUnmount, onMounted, ref, watch } from "vue"
import { extractApiError, formatRefreshTime, isAbortError, resolveProjectSource } from "./utils.js"

const LOG_LIVE_POLL_INTERVAL_MS = 4000

export function createLogsPanel({
  store, tr, activeProjectSource, activeProject, activeTab, comparedRuns, syncStudioPersistence,
}) {
  const persisted = store.studio
  const logRunId = ref(persisted.logRunId || "")
  const logLevel = ref(persisted.logLevel === "ERROR" ? "ERROR" : "ALL")
  const logLines = ref(Array.isArray(persisted.logLines) ? persisted.logLines.slice() : [])
  const logTotal = ref(Number(persisted.logTotal) || 0)
  const logState = ref(persisted.logState || "empty")
  const logsError = ref(persisted.logsError || "")
  const logsLastRefreshedAt = ref(Number(persisted.logsLastRefreshedAt) || 0)
  const loadingLogs = ref(false)
  let logsGen = 0
  let logsController = null
  let inFlightLogSig = ""
  let logPollTimer = null
  let viewUnmounted = false

  function persist() {
    persisted.logRunId = logRunId.value
    persisted.logLevel = logLevel.value
    persisted.logLines = logLines.value.slice()
    persisted.logTotal = logTotal.value
    persisted.logState = logState.value
    persisted.logsError = logsError.value
    persisted.logsLastRefreshedAt = logsLastRefreshedAt.value
  }

  function populate(cached) {
    logLines.value = cached ? cached.lines.slice() : []
    logTotal.value = cached ? cached.totalLines : 0
    logState.value = cached ? cached.logState : "empty"
    logsError.value = ""
    logsLastRefreshedAt.value = cached ? cached.updatedAt : 0
  }

  function restore(validSelected, preferredId) {
    if (!validSelected.includes(logRunId.value)) {
      logRunId.value = validSelected.includes(preferredId) ? preferredId : validSelected[0] || ""
      populate(null)
    }
    if (logRunId.value && !logLines.value.length) {
      const cached = store.getCachedLogs(
        activeProjectSource.value, activeProject.value, logRunId.value, logLevel.value,
      )
      if (cached) populate(cached)
    }
  }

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

  function resume(refresh) {
    if (!logRunId.value) return
    if (refresh || !logsLastRefreshedAt.value) {
      void loadLogs(false, false)
    } else {
      scheduleLogTailPoll()
    }
  }

  function stop() {
    clearLogTailTimer()
    logsGen += 1
    if (logsController) {
      logsController.abort()
      logsController = null
    }
    inFlightLogSig = ""
    loadingLogs.value = false
  }

  function reset() {
    stop()
    logRunId.value = ""
    populate(null)
  }

  function setActiveLogRunId(nextRunId) {
    if (nextRunId === logRunId.value) return false
    stop()
    logRunId.value = nextRunId
    const cached = nextRunId && activeProject.value && store.getCachedLogs(
      activeProjectSource.value, activeProject.value, nextRunId, logLevel.value,
    )
    populate(cached)
    syncStudioPersistence()
    return true
  }

  function selectLevel(level) {
    if (level === logLevel.value) return
    logLevel.value = level
    populate(null)
    syncStudioPersistence()
    void loadLogs(false, false)
  }

  async function loadLogs(isBackgroundTail, force) {
    if (viewUnmounted) return
    const snapSource = activeProjectSource.value
    const snapProject = activeProject.value
    const snapRunId = logRunId.value
    const snapLevel = logLevel.value
    if (!snapProject || !snapRunId) {
      stop()
      populate(null)
      syncStudioPersistence()
      scheduleLogTailPoll()
      return
    }
    const sig = `${snapSource}:${snapProject}|${snapRunId}|${snapLevel}`
    if (!force && loadingLogs.value && inFlightLogSig === sig) {
      return
    }
    const cached = store.getCachedLogs(snapSource, snapProject, snapRunId, snapLevel)
    if (!isBackgroundTail && cached && !logLines.value.length) populate(cached)

    stop()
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

  function onVisibilityChange() {
    if (viewUnmounted) return
    if (!isPageVisible()) {
      clearLogTailTimer()
    } else if (shouldLivePollLogs()) {
      void loadLogs(true, false)
    }
  }

  watch(isLogRunRunning, (running) => {
    if (!running) {
      clearLogTailTimer()
    } else if (shouldLivePollLogs() && !loadingLogs.value && logPollTimer === null) {
      scheduleLogTailPoll()
    }
  })

  onMounted(() => {
    if (typeof document !== "undefined") document.addEventListener("visibilitychange", onVisibilityChange)
  })

  onBeforeUnmount(() => {
    viewUnmounted = true
    stop()
    if (typeof document !== "undefined") document.removeEventListener("visibilitychange", onVisibilityChange)
  })

  function renderLogs() {
    return [
      h("div", { class: "ksl-logs-header" }, [
        h("h4", { class: "ksl-section-title" }, tr("diag.logsHeader", {})),
        h("div", { class: "ksl-logs-controls" }, [
          h(
            "select",
            {
              class: "ksl-select",
              value: logRunId.value,
              "aria-label": tr("diag.logsRunLabel", {}),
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
                onClick: () => selectLevel("ALL"),
              },
              tr("diag.logsAll", {}),
            ),
            h(
              "button",
              {
                type: "button",
                class: ["ksl-seg-btn", logLevel.value === "ERROR" ? "ksl-seg-btn--active" : ""],
                "data-testid": "ksl-log-level-error",
                onClick: () => selectLevel("ERROR"),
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
    ]
  }

  return {
    logRunId, persist, restore, reset, stop, setActiveLogRunId,
    loadLogs, resume, clearLogTailTimer, renderLogs,
  }
}
