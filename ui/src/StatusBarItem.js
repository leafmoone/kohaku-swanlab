/**
 * Statusbar pill ("swanlab-status"), v2 Shell floating dock overlay ("stage"),
 * and shared Quick Monitor popover for kohaku-swanlab.
 *
 * Displays live running/alert indicator, top 5 recent runs with inline SVG sparklines,
 * and quick actions to open Studio, refresh, or copy the diagnostic brief.
 */

import { Teleport, computed, defineComponent, h, onBeforeUnmount, onMounted, ref } from "vue"
import { notify, useLocale, useOwner } from "@kohakuterrarium/ui-sdk"

import { translateSwanLabText } from "./i18n.js"
import {
  buildDiagnosticBrief,
  buildSparklinePoints,
  formatCompactSwanLabDockBadge,
  formatMetricValue,
  formatRunState,
  formatRunStep,
  resolveRunBadgeTone,
} from "./utils.js"

const DOCK_SLOT_ATTR = "ksl-dock-slot"

function iconActivity() {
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
    [h("polyline", { points: "22 12 18 12 15 21 9 3 6 12 2 12" })],
  )
}

function isElementVisible(el) {
  if (!el || el.isConnected === false) return false
  if (el.style && el.style.display === "none") return false
  if (el.offsetParent !== undefined && el.offsetParent !== null) return true
  if (typeof el.getClientRects === "function") {
    const rects = el.getClientRects()
    if (!rects || rects.length === 0) return false
    if (typeof el.getBoundingClientRect === "function") {
      const box = el.getBoundingClientRect()
      if (box && box.width === 0 && box.height === 0) return false
    }
    return true
  }
  if (el.offsetParent === null) return false
  return true
}

function findDockPillBar(dockEl) {
  if (!dockEl || !dockEl.children) return null
  for (const child of dockEl.children) {
    const className = typeof child.className === "string" ? child.className : ""
    const hasFloat =
      (child.classList && child.classList.contains("kt-v2-float")) ||
      className.split(/\s+/).includes("kt-v2-float")
    const dataTest = typeof child.getAttribute === "function" ? child.getAttribute("data-test") : null
    if (hasFloat && dataTest !== "v2-dock-more-menu") {
      return child
    }
  }
  return null
}

function findVisibleDockPillBar(doc) {
  if (!doc || typeof doc.querySelectorAll !== "function") return null
  const docks = doc.querySelectorAll('[data-test="v2-dock"]')
  let fallbackBar = null
  for (const dock of docks) {
    const bar = findDockPillBar(dock)
    if (!bar) continue
    if (isElementVisible(dock)) return bar
    if (!fallbackBar) fallbackBar = bar
  }
  return fallbackBar
}

function createQuickMonitorState(store) {
  const owner = useOwner("package:kohaku-swanlab")
  const unregisterOwner = store.registerOwner(owner)
  let locale = ref("en")
  try {
    locale = useLocale()
  } catch (_err) {
    locale = ref("en")
  }
  const tr = (key, params) => translateSwanLabText(locale.value, key, params)

  const open = ref(false)
  const busy = ref(false)
  const copied = ref(false)
  const pillEl = ref(null)
  const popoverEl = ref(null)
  const popoverStyle = ref({ position: "fixed", right: "16px", bottom: "56px", zIndex: "2460" })

  const summary = computed(() => store.state.overview.status_summary)
  const recentRuns = computed(() => store.state.overview.recent_runs.slice(0, 5))

  const pillText = computed(() => {
    if (summary.value.headline) return summary.value.headline
    if (summary.value.crashed_count === null && summary.value.recent_crashed_count > 0) {
      return tr("status.recentCrashes", {
        count: summary.value.recent_crashed_count,
        size: summary.value.recent_sample_size,
      })
    }
    if (summary.value.crashed_count > 0) {
      return tr("status.crashed", { count: summary.value.crashed_count })
    }
    if (summary.value.running_count > 0) {
      return tr("status.running", { count: summary.value.running_count })
    }
    return tr("status.idle", {})
  })

  const dockBadgeText = computed(() => formatCompactSwanLabDockBadge(summary.value))

  function updatePopoverAnchor() {
    if (!pillEl.value || typeof window === "undefined" || typeof pillEl.value.getBoundingClientRect !== "function") {
      return
    }
    const rect = pillEl.value.getBoundingClientRect()
    const vw = window.innerWidth || 1280
    const vh = window.innerHeight || 800
    const width = Math.min(380, Math.max(260, vw - 24))
    const rightPx = Math.max(12, Math.min(vw - width - 12, Math.round(vw - rect.right)))
    const bottomPx = Math.max(28, Math.round(vh - rect.top + 8))
    popoverStyle.value = {
      position: "fixed",
      right: `${rightPx}px`,
      bottom: `${bottomPx}px`,
      zIndex: "2460",
    }
  }

  function togglePopover(ev) {
    if (ev && typeof ev.stopPropagation === "function") ev.stopPropagation()
    if (!open.value) {
      updatePopoverAnchor()
      open.value = true
    } else {
      open.value = false
    }
  }

  function onDocPointerDown(ev) {
    if (!open.value || !ev || !ev.target) return
    if (pillEl.value && pillEl.value.contains(ev.target)) return
    if (popoverEl.value && popoverEl.value.contains(ev.target)) return
    open.value = false
  }

  function onWinKeydown(ev) {
    if (open.value && ev && ev.key === "Escape") {
      open.value = false
    }
  }

  function onWinResize() {
    if (open.value) updatePopoverAnchor()
  }

  function bindGlobalListeners() {
    store.schedulePoll()
    if (typeof document !== "undefined") {
      document.addEventListener("pointerdown", onDocPointerDown, true)
    }
    if (typeof window !== "undefined") {
      window.addEventListener("keydown", onWinKeydown)
      window.addEventListener("resize", onWinResize)
    }
  }

  function unbindGlobalListeners() {
    if (typeof document !== "undefined") {
      document.removeEventListener("pointerdown", onDocPointerDown, true)
    }
    if (typeof window !== "undefined") {
      window.removeEventListener("keydown", onWinKeydown)
      window.removeEventListener("resize", onWinResize)
    }
    unregisterOwner()
  }

  async function handleRefresh() {
    busy.value = true
    try {
      await store.refreshOverview()
    } catch (_err) {
      // Error captured in store.state.error.
    } finally {
      busy.value = false
    }
  }

  async function handleCopyBrief() {
    const text = buildDiagnosticBrief(store.state.compareData, store.state.overview)
    try {
      if (typeof navigator !== "undefined" && navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(text)
      }
      copied.value = true
      notify(tr("status.copied", {}), "success")
      setTimeout(() => {
        copied.value = false
      }, 1600)
    } catch (_err) {
      notify("Clipboard unavailable", "warning")
    }
  }

  function renderPillButton(extraClass) {
    const isDockCompact = typeof extraClass === "string" && extraClass.includes("ksl-status-pill--dock")
    const children = [
      h("span", { class: ["ksl-status-dot", `ksl-status-dot--${summary.value.alert_level}`] }),
      iconActivity(),
    ]
    if (isDockCompact) {
      if (dockBadgeText.value) {
        children.push(
          h(
            "span",
            {
              class: [
                "ksl-dock-count",
                (summary.value.crashed_count ?? summary.value.recent_crashed_count) > 0 ? "ksl-dock-count--danger" : "",
              ],
            },
            dockBadgeText.value,
          ),
        )
      }
    } else {
      children.push(h("span", { class: "ksl-status-label" }, pillText.value))
    }

    return h(
      "button",
      {
        ref: pillEl,
        type: "button",
        class: [
          "ksl-status-pill",
          `ksl-status-pill--${summary.value.alert_level}`,
          isDockCompact ? "ksl-status-pill--compact" : "",
          extraClass,
        ],
        title: isDockCompact ? `${tr("status.title", {})} · ${pillText.value}` : tr("status.title", {}),
        "aria-label": isDockCompact ? `${tr("status.title", {})} · ${pillText.value}` : tr("status.title", {}),
        "aria-expanded": open.value ? "true" : "false",
        "data-testid": "ksl-status-pill",
        onClick: togglePopover,
      },
      children,
    )
  }

  function renderPopoverPortal() {
    if (!open.value) return null
    return h(Teleport, { to: "body" }, [
      h(
        "section",
        {
          ref: popoverEl,
          class: "ksl-status-popover",
          style: popoverStyle.value,
          "data-testid": "ksl-status-popover",
        },
        [
          h("header", { class: "ksl-popover-head" }, [
            h("div", { class: "ksl-popover-title-wrap" }, [
              h("span", { class: "ksl-popover-title" }, tr("status.popoverTitle", {})),
              h("span", { class: "ksl-popover-subline" }, pillText.value),
              store.state.overviewState === "loading"
                ? h(
                    "span",
                    { class: "ksl-sync-pill", "data-testid": "ksl-status-overview-loading" },
                    tr("studio.overviewLoading", {}),
                  )
                : store.state.overviewState === "degraded"
                  ? h(
                      "span",
                      { class: "ksl-sync-pill ksl-sync-pill--warn", "data-testid": "ksl-status-overview-degraded" },
                      tr("studio.overviewDegraded", {}),
                    )
                  : null,
            ]),
            h("div", { class: "ksl-popover-actions" }, [
              h(
                "button",
                {
                  type: "button",
                  class: "ksl-btn ksl-btn--sm",
                  disabled: busy.value,
                  "data-testid": "ksl-status-refresh",
                  onClick: () => void handleRefresh(),
                },
                tr("status.refresh", {}),
              ),
              h(
                "button",
                {
                  type: "button",
                  class: "ksl-btn ksl-btn--sm",
                  "data-testid": "ksl-status-copy-brief",
                  onClick: () => void handleCopyBrief(),
                },
                copied.value ? tr("status.copied", {}) : tr("status.copyBrief", {}),
              ),
            ]),
          ]),
          recentRuns.value.length === 0
            ? h("div", { class: "ksl-popover-empty" }, tr("status.recentEmpty", {}))
            : h(
                "ul",
                { class: "ksl-recent-list" },
                recentRuns.value.map((run) => {
                  const spark = buildSparklinePoints(run.sparkline, 68, 22, 2)
                  return h(
                    "li",
                    {
                      key: run.run_id,
                      class: "ksl-recent-item",
                      "data-testid": `ksl-recent-${run.run_id}`,
                      onClick: () => {
                        open.value = false
                        if (run && run.project && run.run_id && typeof store.openStudioForRun === "function") {
                          store.openStudioForRun(run.source === "cloud" ? "cloud" : "local", run.project, run.run_id)
                        } else {
                          store.openStudio()
                        }
                      },
                    },
                    [
                      h("div", { class: "ksl-recent-main" }, [
                        h("div", { class: "ksl-recent-top" }, [
                          h("span", { class: "ksl-recent-name" }, run.name || run.run_id),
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
                        ]),
                        h("div", { class: "ksl-recent-sub" }, [
                          h(
                            "span",
                            null,
                            `${run.project || "-"} · ${tr("status.stepLabel", { step: formatRunStep(run.latest_step) })}`,
                          ),
                          run.primary_metric_key
                            ? h(
                                "span",
                                { class: "ksl-mono" },
                                `${run.primary_metric_key}: ${formatMetricValue(run.primary_metric_latest)}`,
                              )
                            : null,
                        ]),
                        run.alert_summary
                          ? h("div", { class: "ksl-recent-alert" }, run.alert_summary)
                          : null,
                      ]),
                      spark
                        ? h(
                            "svg",
                            {
                              class: "ksl-sparkline",
                              viewBox: "0 0 68 22",
                              width: "68",
                              height: "22",
                              "aria-hidden": "true",
                            },
                            [
                              h("polyline", {
                                fill: "none",
                                stroke: "currentColor",
                                "stroke-width": "1.6",
                                "stroke-linecap": "round",
                                "stroke-linejoin": "round",
                                points: spark,
                              }),
                            ],
                          )
                        : null,
                    ],
                  )
                }),
              ),
          h("footer", { class: "ksl-popover-foot" }, [
            h(
              "button",
              {
                type: "button",
                class: "ksl-btn ksl-btn--primary ksl-btn--full",
                "data-testid": "ksl-status-open-studio",
                onClick: () => {
                  open.value = false
                  store.openStudio()
                },
              },
              tr("status.openStudio", {}),
            ),
          ]),
        ],
      ),
    ])
  }

  return {
    bindGlobalListeners,
    unbindGlobalListeners,
    renderPillButton,
    renderPopoverPortal,
  }
}

/**
 * Classic StatusBar item ("swanlab-status") for legacy shell compatibility.
 */
export function createStatusBarItem(store) {
  return defineComponent({
    name: "SwanLabStatusBarItem",
    setup() {
      const monitor = createQuickMonitorState(store)
      onMounted(() => {
        monitor.bindGlobalListeners()
      })
      onBeforeUnmount(() => {
        monitor.unbindGlobalListeners()
      })
      return () =>
        h("span", { class: "ksl-status-wrap" }, [
          monitor.renderPillButton(""),
          monitor.renderPopoverPortal(),
        ])
    },
  })
}

/**
 * v2 Shell floating dock overlay ("stage") that safely mounts the SwanLab status pill
 * inside [data-test="v2-dock"] > .kt-v2-float without touching Vue v-if anchors.
 */
export function createDockStageOverlay(store) {
  return defineComponent({
    name: "SwanLabDockStageOverlay",
    setup() {
      const monitor = createQuickMonitorState(store)
      const dockSlotEl = ref(null)
      let ownSlotEl = null
      let observer = null
      let observedPillBar = null
      let observedChain = []
      let observingBody = false
      let rafId = null

      function removeDockSlot() {
        const target = ownSlotEl || dockSlotEl.value
        ownSlotEl = null
        dockSlotEl.value = null
        if (target && target.parentNode) {
          target.parentNode.removeChild(target)
        }
      }

      function configureNarrowObserver(pillBar) {
        if (!observer || typeof document === "undefined") return
        if (!pillBar) {
          if (!observingBody && document.body) {
            observer.disconnect()
            observer.observe(document.body, { childList: true, subtree: true })
            observingBody = true
            observedPillBar = null
            observedChain = []
          }
          return
        }
        const chain = []
        let cur = pillBar
        while (cur && cur.nodeType === 1 && cur !== document.documentElement) {
          chain.push(cur)
          if (cur === document.body) break
          cur = cur.parentNode
        }
        if (
          !observingBody &&
          observedPillBar === pillBar &&
          chain.length === observedChain.length &&
          chain.every((node, idx) => node === observedChain[idx])
        ) {
          return
        }
        observer.disconnect()
        for (const node of chain) {
          if (node === document.body) {
            observer.observe(node, { childList: true, subtree: false })
          } else {
            observer.observe(node, {
              childList: true,
              subtree: false,
              attributes: true,
              attributeFilter: ["style", "class", "hidden", "aria-hidden"],
            })
          }
        }
        observedPillBar = pillBar
        observedChain = chain
        observingBody = false
      }

      function syncDockMount() {
        if (typeof document === "undefined") return
        const pillBar = findVisibleDockPillBar(document)
        if (!pillBar) {
          if (ownSlotEl && ownSlotEl.isConnected === false) {
            dockSlotEl.value = null
          }
          configureNarrowObserver(null)
          return
        }
        if (ownSlotEl && ownSlotEl.parentNode === pillBar) {
          if (dockSlotEl.value !== ownSlotEl) {
            dockSlotEl.value = ownSlotEl
          }
          configureNarrowObserver(pillBar)
          return
        }
        if (!ownSlotEl) {
          ownSlotEl = document.createElement("span")
          ownSlotEl.className = "ksl-dock-slot"
          ownSlotEl.setAttribute("data-test", DOCK_SLOT_ATTR)
        }
        if (ownSlotEl.parentNode && ownSlotEl.parentNode !== pillBar) {
          ownSlotEl.parentNode.removeChild(ownSlotEl)
        }
        if (pillBar.firstChild) {
          pillBar.insertBefore(ownSlotEl, pillBar.firstChild)
        } else {
          pillBar.appendChild(ownSlotEl)
        }
        dockSlotEl.value = ownSlotEl
        configureNarrowObserver(pillBar)
      }

      function scheduleSync() {
        if (rafId !== null) return
        if (typeof window !== "undefined" && typeof window.requestAnimationFrame === "function") {
          rafId = window.requestAnimationFrame(() => {
            rafId = null
            syncDockMount()
          })
        } else {
          syncDockMount()
        }
      }

      onMounted(() => {
        monitor.bindGlobalListeners()
        if (typeof MutationObserver !== "undefined") {
          observer = new MutationObserver(() => {
            const visibleBar = typeof document !== "undefined" ? findVisibleDockPillBar(document) : null
            if (
              ownSlotEl &&
              ownSlotEl.isConnected !== false &&
              observedPillBar &&
              ownSlotEl.parentNode === observedPillBar &&
              visibleBar === observedPillBar &&
              isElementVisible(observedPillBar)
            ) {
              return
            }
            scheduleSync()
          })
        }
        syncDockMount()
      })

      onBeforeUnmount(() => {
        if (rafId !== null && typeof window !== "undefined" && typeof window.cancelAnimationFrame === "function") {
          window.cancelAnimationFrame(rafId)
          rafId = null
        }
        if (observer) {
          observer.disconnect()
          observer = null
        }
        observedPillBar = null
        observedChain = []
        observingBody = false
        monitor.unbindGlobalListeners()
        removeDockSlot()
      })

      return () =>
        h("span", { class: "ksl-stage-anchor", "aria-hidden": "true" }, [
          dockSlotEl.value
            ? h(Teleport, { to: dockSlotEl.value }, [
                monitor.renderPillButton("ksl-status-pill--dock"),
              ])
            : null,
          monitor.renderPopoverPortal(),
        ])
    },
  })
}
