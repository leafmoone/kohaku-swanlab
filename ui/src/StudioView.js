/**
 * Main SwanLab Experiment Comparison Studio ("swanlab-studio").
 *
 * Layout:
 * - Top bar: source switcher (All / Local / Cloud), project selector, auto-poll, refresh,
 *   Copy Markdown Brief, and Connection Settings shortcut
 * - Left sidebar: searchable Run Selector supporting 1-6 multi-run selection with color dots
 * - Right workspace: 4 analysis tabs (Curves, Samples, Config Diff, Diagnostics & Logs)
 */

import { computed, defineComponent, h, onMounted, ref, watch } from "vue"
import { notify, openTab, useExtension, useLocale, useOwner } from "@kohakuterrarium/ui-sdk"

import { translateSwanLabText } from "./i18n.js"
import { MetricChart } from "./MetricChart.js"
import { SampleGallery } from "./SampleGallery.js"
import {
  buildConfigDiffRows,
  buildDiagnosticBrief,
  buildSummaryMetricRows,
  clampNumber,
  flattenDiagnostics,
  formatRunState,
  MAX_COMPARE_RUNS,
  resolveProjectKey,
  resolveRunBadgeTone,
  RUN_PALETTE,
  selectDefaultMetricKeys,
} from "./utils.js"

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
  return defineComponent({
    name: "SwanLabStudioView",
    setup() {
      const kt = useExtension()
      const owner = useOwner()
      let locale = ref("en")
      try {
        locale = useLocale()
      } catch (_err) {
        locale = ref("en")
      }
      const tr = (key, params) => translateSwanLabText(locale.value, key, params)

      const sourceFilter = ref("auto")
      const activeProject = ref("")
      const activeProjectSource = ref("local")
      const runSearch = ref("")
      const activeTab = ref("curves")
      const selectedMetricKeys = ref([])
      const smoothing = ref(0.6)
      const logY = ref(false)
      const diffOnly = ref(true)
      const configSearch = ref("")
      const copiedBrief = ref(false)

      const logRunId = ref("")
      const logLevel = ref("ALL")
      const logLines = ref([])
      const logTotal = ref(0)
      const loadingLogs = ref(false)

      watch(
        () => owner.state.value,
        (next) => {
          store.attachOwner(owner)
          if (next) store.applyOwnerState(next)
        },
        { immediate: true },
      )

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

      const comparedRuns = computed(() => {
        if (store.state.compareData && Array.isArray(store.state.compareData.runs)) {
          return store.state.compareData.runs
        }
        return store.state.runs.filter((r) => selectedRunIdSet.value.has(r.run_id))
      })

      const availableScalarKeys = computed(() =>
        store.state.compareData && Array.isArray(store.state.compareData.available_scalar_keys)
          ? store.state.compareData.available_scalar_keys
          : [],
      )

      const availableMediaKeys = computed(() =>
        store.state.compareData && Array.isArray(store.state.compareData.available_media_keys)
          ? store.state.compareData.available_media_keys
          : [],
      )

      const configDiffRows = computed(() =>
        buildConfigDiffRows(
          comparedRuns.value,
          store.state.compareData ? store.state.compareData.config_diff : null,
          diffOnly.value,
          configSearch.value,
        ),
      )

      const summaryMetricRows = computed(() =>
        buildSummaryMetricRows(
          comparedRuns.value,
          availableScalarKeys.value,
          store.state.compareData ? store.state.compareData.curves : null,
          store.state.runs,
          configSearch.value,
        ),
      )

      const diagnosticsList = computed(() =>
        flattenDiagnostics(
          store.state.compareData ? store.state.compareData.diagnostics : null,
          comparedRuns.value,
        ),
      )

      function findProjectRecord(projectKey) {
        return (
          store.state.projects.find(
            (p) =>
              resolveProjectKey(p) === projectKey ||
              p.id === projectKey ||
              p.path === projectKey ||
              p.name === projectKey,
          ) || null
        )
      }

      async function loadProjectsAndRuns() {
        try {
          const list = await store.fetchProjects(sourceFilter.value)
          if (list.length === 0) {
            activeProject.value = ""
            store.state.runs = []
            store.state.selectedRunIds = []
            store.state.compareData = null
            return
          }
          const existing = list.find((p) => resolveProjectKey(p) === activeProject.value)
          const savedProject = store.state.settings.active_project
          const preferred =
            existing ||
            list.find(
              (p) => resolveProjectKey(p) === savedProject || p.name === savedProject,
            ) ||
            list[0]
          activeProject.value = resolveProjectKey(preferred)
          activeProjectSource.value = preferred.source === "cloud" ? "cloud" : "local"
          await loadRunsForProject()
        } catch (_err) {
          // Error stored on store.state.error.
        }
      }

      async function loadRunsForProject() {
        if (!activeProject.value) return
        try {
          const runs = await store.fetchRuns(activeProjectSource.value, activeProject.value, 50)
          const validIds = store.state.selectedRunIds.filter((id) =>
            runs.some((r) => r.run_id === id),
          )
          if (validIds.length > 0) {
            store.state.selectedRunIds = validIds
          } else {
            store.state.selectedRunIds = runs.slice(0, 4).map((r) => r.run_id)
          }
          selectedMetricKeys.value = []
          await runCompare(undefined)
        } catch (_err) {
          // Error stored on store.state.error.
        }
      }

      async function runCompare(requestedKeys) {
        if (!activeProject.value || store.state.selectedRunIds.length === 0) {
          store.state.compareData = null
          selectedMetricKeys.value = []
          return
        }
        try {
          const data = await store.fetchCompare(
            activeProjectSource.value,
            activeProject.value,
            store.state.selectedRunIds,
            requestedKeys,
            400,
            "step",
          )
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
          if (
            store.state.selectedRunIds.length > 0 &&
            !store.state.selectedRunIds.includes(logRunId.value)
          ) {
            logRunId.value = store.state.selectedRunIds[0]
          }
          if (activeTab.value === "diagnostics") {
            await loadLogs()
          }
        } catch (_err) {
          // Error stored on store.state.error.
        }
      }

      async function loadLogs() {
        if (!activeProject.value || !logRunId.value) {
          logLines.value = []
          logTotal.value = 0
          return
        }
        loadingLogs.value = true
        try {
          const res = await store.fetchLogs(
            activeProjectSource.value,
            activeProject.value,
            logRunId.value,
            logLevel.value,
            120,
          )
          logLines.value = res && Array.isArray(res.lines) ? res.lines : []
          logTotal.value = res && Number.isFinite(Number(res.total_lines)) ? Number(res.total_lines) : logLines.value.length
        } catch (_err) {
          logLines.value = []
          logTotal.value = 0
        } finally {
          loadingLogs.value = false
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
        store.state.selectedRunIds = current
        void runCompare(undefined)
      }

      function selectTopRuns() {
        store.state.selectedRunIds = filteredRuns.value.slice(0, 4).map((r) => r.run_id)
        void runCompare(undefined)
      }

      function clearSelectedRuns() {
        store.state.selectedRunIds = []
        store.state.compareData = null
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
        if (
          cur.length > 0 &&
          store.state.compareData &&
          store.state.compareData.curves &&
          !Object.prototype.hasOwnProperty.call(store.state.compareData.curves, metricKey)
        ) {
          void runCompare(cur)
        }
      }

      async function handleCopyBrief() {
        const text = buildDiagnosticBrief(store.state.compareData, store.state.overview)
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

      function seriesForMetric(metricKey) {
        const curves =
          store.state.compareData && store.state.compareData.curves
            ? store.state.compareData.curves[metricKey]
            : null
        if (!curves || typeof curves !== "object") return []
        const list = []
        for (const run of comparedRuns.value) {
          const entry = curves[run.run_id]
          const pts = Array.isArray(entry)
            ? entry
            : entry && Array.isArray(entry.points)
              ? entry.points
              : null
          if (!pts) continue
          list.push({
            runId: run.run_id,
            name: run.name || run.run_id,
            color: runColorMap.value.get(run.run_id) || RUN_PALETTE[0],
            points: pts,
            stats: entry && !Array.isArray(entry) && entry.stats ? entry.stats : null,
          })
        }
        return list
      }

      watch(activeTab, (tab) => {
        if (tab === "diagnostics") {
          void loadLogs()
        }
      })

      watch([logRunId, logLevel], () => {
        if (activeTab.value === "diagnostics") {
          void loadLogs()
        }
      })

      onMounted(() => {
        store.attachOwner(owner)
        void loadProjectsAndRuns()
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
                seriesList: seriesForMetric(k),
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
                    logRunId.value = ev.target.value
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
                      logLevel.value = "ALL"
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
                      logLevel.value = "ERROR"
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
                  onClick: () => void loadLogs(),
                },
                tr("diag.logsRefresh", {}),
              ),
              h("span", { class: "ksl-muted-text" }, tr("diag.logsLinesCount", { count: logTotal.value })),
            ]),
          ]),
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
                    onClick: () => {
                      sourceFilter.value = "auto"
                      void loadProjectsAndRuns()
                    },
                  },
                  tr("studio.sourceAll", {}),
                ),
                h(
                  "button",
                  {
                    type: "button",
                    class: ["ksl-seg-btn", sourceFilter.value === "local" ? "ksl-seg-btn--active" : ""],
                    "data-testid": "ksl-source-local",
                    onClick: () => {
                      sourceFilter.value = "local"
                      void loadProjectsAndRuns()
                    },
                  },
                  tr("studio.sourceLocal", {}),
                ),
                h(
                  "button",
                  {
                    type: "button",
                    class: ["ksl-seg-btn", sourceFilter.value === "cloud" ? "ksl-seg-btn--active" : ""],
                    "data-testid": "ksl-source-cloud",
                    onClick: () => {
                      sourceFilter.value = "cloud"
                      void loadProjectsAndRuns()
                    },
                  },
                  tr("studio.sourceCloud", {}),
                ),
              ]),
              h(
                "select",
                {
                  class: "ksl-select",
                  value: activeProject.value,
                  "aria-label": tr("studio.projectLabel", {}),
                  "data-testid": "ksl-project-select",
                  onChange: (ev) => {
                    activeProject.value = ev.target.value
                    const found = findProjectRecord(activeProject.value)
                    activeProjectSource.value = found && found.source === "cloud" ? "cloud" : "local"
                    void loadRunsForProject()
                  },
                },
                store.state.projects.length === 0
                  ? [h("option", { value: "" }, tr("studio.projectEmpty", {}))]
                  : store.state.projects.map((p) => {
                      const projectKey = resolveProjectKey(p)
                      return h(
                        "option",
                        { key: `${p.source}-${projectKey}`, value: projectKey },
                        `${p.name || projectKey} (${p.run_count ?? 0})`,
                      )
                    }),
              ),
            ]),
            h("div", { class: "ksl-topbar-right" }, [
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
                  onClick: () => void loadProjectsAndRuns(),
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
                              h("span", { class: "ksl-mono" }, `Step ${run.latest_step ?? 0}`),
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
                    onClick: () => {
                      activeTab.value = "curves"
                    },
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
                    onClick: () => {
                      activeTab.value = "samples"
                    },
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
                    onClick: () => {
                      activeTab.value = "config"
                    },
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
                    onClick: () => {
                      activeTab.value = "diagnostics"
                    },
                  },
                  tr("studio.tabDiagnostics", {}),
                ),
              ]),

              store.state.selectedRunIds.length === 0
                ? h("div", { class: "ksl-empty-panel", "data-testid": "ksl-select-prompt" }, tr("studio.selectRunsPrompt", {}))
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
