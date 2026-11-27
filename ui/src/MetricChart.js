/**
 * High-DPI native 2D Canvas multi-run scalar curve chart for kohaku-swanlab.
 *
 * Features:
 * - Adaptive devicePixelRatio scaling + ResizeObserver responsiveness
 * - Dual-layer EMA smoothing (translucent noisy raw curve + bold EMA curve)
 * - Optional Log-Y axis mode (safely skips non-positive values)
 * - Interactive vertical crosshair snapping to nearest step with per-run tooltip
 */

import { computed, defineComponent, h, onBeforeUnmount, onMounted, ref, watch } from "vue"

import { computeEmaSeries, formatMetricValue } from "./utils.js"

const PAD_LEFT = 58
const PAD_RIGHT = 16
const PAD_TOP = 14
const PAD_BOTTOM = 26

function resolveThemeColor(el, varName, fallback) {
  if (!el || typeof window === "undefined" || typeof window.getComputedStyle !== "function") {
    return fallback
  }
  const val = window.getComputedStyle(el).getPropertyValue(varName).trim()
  return val || fallback
}

function findNearestPoint(seriesPoints, targetStep) {
  if (!seriesPoints || seriesPoints.length === 0) return null
  let best = seriesPoints[0]
  let bestDist = Math.abs(best.step - targetStep)
  for (let i = 1; i < seriesPoints.length; i += 1) {
    const dist = Math.abs(seriesPoints[i].step - targetStep)
    if (dist < bestDist) {
      best = seriesPoints[i]
      bestDist = dist
    }
  }
  return best
}

export const MetricChart = defineComponent({
  name: "SwanLabMetricChart",
  props: {
    metricKey: { type: String, required: true },
    seriesList: { type: Array, required: true },
    smoothing: { type: Number, required: true },
    logY: { type: Boolean, required: true },
    stepLabel: { type: String, required: true },
    rawLabel: { type: String, required: true },
    emaLabel: { type: String, required: true },
  },
  setup(props) {
    const wrapEl = ref(null)
    const canvasEl = ref(null)
    const hoverInfo = ref(null)
    let resizeObserver = null
    let layoutBounds = null

    const processedSeries = computed(() => {
      const list = Array.isArray(props.seriesList) ? props.seriesList : []
      return list.map((s) => ({
        runId: s.runId,
        name: s.name,
        color: s.color,
        points: computeEmaSeries(s.points, props.smoothing),
      }))
    })

    function transformY(val) {
      if (!props.logY) return val
      if (!(val > 0)) return null
      return Math.log10(val)
    }

    function drawChart() {
      const canvas = canvasEl.value
      const wrap = wrapEl.value
      if (!canvas || !wrap) return
      const rect = typeof wrap.getBoundingClientRect === "function"
        ? wrap.getBoundingClientRect()
        : { width: 420, height: 220 }
      const cssW = Math.max(220, Math.round(rect.width || 420))
      const cssH = Math.max(160, Math.round(rect.height || 220))
      const dpr = typeof window !== "undefined" ? Math.min(2, Number(window.devicePixelRatio) || 1) : 1

      if (canvas.width !== Math.round(cssW * dpr)) canvas.width = Math.round(cssW * dpr)
      if (canvas.height !== Math.round(cssH * dpr)) canvas.height = Math.round(cssH * dpr)
      canvas.style.width = `${cssW}px`
      canvas.style.height = `${cssH}px`

      const ctx = typeof canvas.getContext === "function" ? canvas.getContext("2d") : null
      if (!ctx) return
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
      ctx.clearRect(0, 0, cssW, cssH)

      const gridColor = resolveThemeColor(wrap, "--ksl-grid", "rgba(128, 128, 128, 0.18)")
      const axisText = resolveThemeColor(wrap, "--ksl-muted", "#767676")
      const crossColor = resolveThemeColor(wrap, "--ksl-crosshair", "rgba(128, 128, 128, 0.45)")

      const plotW = Math.max(40, cssW - PAD_LEFT - PAD_RIGHT)
      const plotH = Math.max(40, cssH - PAD_TOP - PAD_BOTTOM)

      let minX = Infinity
      let maxX = -Infinity
      let minY = Infinity
      let maxY = -Infinity

      for (const s of processedSeries.value) {
        for (const pt of s.points) {
          const tyRaw = transformY(pt.raw)
          const tySmooth = transformY(pt.smoothed)
          if (tySmooth === null && tyRaw === null) continue
          if (pt.step < minX) minX = pt.step
          if (pt.step > maxX) maxX = pt.step
          if (tyRaw !== null) {
            if (tyRaw < minY) minY = tyRaw
            if (tyRaw > maxY) maxY = tyRaw
          }
          if (tySmooth !== null) {
            if (tySmooth < minY) minY = tySmooth
            if (tySmooth > maxY) maxY = tySmooth
          }
        }
      }

      if (!Number.isFinite(minX) || !Number.isFinite(minY)) {
        layoutBounds = null
        ctx.fillStyle = axisText
        ctx.font = "12px ui-monospace, SFMono-Regular, Menlo, monospace"
        ctx.textAlign = "center"
        ctx.fillText("--", cssW / 2, cssH / 2)
        return
      }

      if (maxX === minX) {
        minX -= 1
        maxX += 1
      }
      if (maxY === minY) {
        const pad = Math.abs(minY) * 0.1 || 1
        minY -= pad
        maxY += pad
      } else {
        const yPad = (maxY - minY) * 0.08
        minY -= yPad
        maxY += yPad
      }

      layoutBounds = { cssW, cssH, plotW, plotH, minX, maxX, minY, maxY }

      const toX = (step) => PAD_LEFT + ((step - minX) / (maxX - minX)) * plotW
      const toY = (tVal) => PAD_TOP + (1 - (tVal - minY) / (maxY - minY)) * plotH

      ctx.strokeStyle = gridColor
      ctx.lineWidth = 1
      ctx.fillStyle = axisText
      ctx.font = "10.5px ui-monospace, SFMono-Regular, Menlo, monospace"
      ctx.textAlign = "right"
      ctx.textBaseline = "middle"

      const yTicks = 4
      for (let i = 0; i <= yTicks; i += 1) {
        const frac = i / yTicks
        const tVal = minY + (maxY - minY) * frac
        const y = toY(tVal)
        ctx.beginPath()
        ctx.moveTo(PAD_LEFT, y)
        ctx.lineTo(PAD_LEFT + plotW, y)
        ctx.stroke()

        const displayVal = props.logY ? Math.pow(10, tVal) : tVal
        ctx.fillText(formatMetricValue(displayVal), PAD_LEFT - 6, y)
      }

      ctx.textAlign = "center"
      ctx.textBaseline = "top"
      const xTicks = 4
      for (let i = 0; i <= xTicks; i += 1) {
        const step = Math.round(minX + ((maxX - minX) * i) / xTicks)
        const x = toX(step)
        ctx.fillText(String(step), x, PAD_TOP + plotH + 6)
      }

      const showRawShadow = props.smoothing > 0.01

      for (const s of processedSeries.value) {
        if (s.points.length === 0) continue

        if (showRawShadow) {
          ctx.save()
          ctx.strokeStyle = s.color
          ctx.globalAlpha = 0.25
          ctx.lineWidth = 1.2
          ctx.beginPath()
          let started = false
          for (const pt of s.points) {
            const ty = transformY(pt.raw)
            if (ty === null) {
              started = false
              continue
            }
            const x = toX(pt.step)
            const y = toY(ty)
            if (!started) {
              ctx.moveTo(x, y)
              started = true
            } else {
              ctx.lineTo(x, y)
            }
          }
          ctx.stroke()
          ctx.restore()
        }

        ctx.save()
        ctx.strokeStyle = s.color
        ctx.globalAlpha = 0.96
        ctx.lineWidth = 2.0
        ctx.lineJoin = "round"
        ctx.lineCap = "round"
        ctx.beginPath()
        let started = false
        for (const pt of s.points) {
          const ty = transformY(pt.smoothed)
          if (ty === null) {
            started = false
            continue
          }
          const x = toX(pt.step)
          const y = toY(ty)
          if (!started) {
            ctx.moveTo(x, y)
            started = true
          } else {
            ctx.lineTo(x, y)
          }
        }
        ctx.stroke()
        ctx.restore()
      }

      const hover = hoverInfo.value
      if (hover && Number.isFinite(hover.step)) {
        const cx = toX(hover.step)
        if (cx >= PAD_LEFT && cx <= PAD_LEFT + plotW) {
          ctx.save()
          ctx.strokeStyle = crossColor
          ctx.lineWidth = 1
          ctx.setLineDash([4, 3])
          ctx.beginPath()
          ctx.moveTo(cx, PAD_TOP)
          ctx.lineTo(cx, PAD_TOP + plotH)
          ctx.stroke()
          ctx.restore()

          for (const item of hover.items) {
            const ty = transformY(item.smoothed)
            if (ty === null) continue
            const px = toX(item.step)
            const py = toY(ty)
            ctx.save()
            ctx.fillStyle = item.color
            ctx.beginPath()
            ctx.arc(px, py, 3.6, 0, Math.PI * 2)
            ctx.fill()
            ctx.strokeStyle = "#ffffff"
            ctx.lineWidth = 1.2
            ctx.stroke()
            ctx.restore()
          }
        }
      }
    }

    function onPointerMove(ev) {
      if (!layoutBounds || !canvasEl.value) return
      const rect = canvasEl.value.getBoundingClientRect()
      const relX = ev.clientX - rect.left
      const { plotW, minX, maxX, cssW } = layoutBounds
      if (relX < PAD_LEFT || relX > PAD_LEFT + plotW) {
        if (hoverInfo.value !== null) {
          hoverInfo.value = null
          drawChart()
        }
        return
      }
      const frac = (relX - PAD_LEFT) / plotW
      const targetStep = minX + frac * (maxX - minX)
      const items = []
      let snappedStep = Math.round(targetStep)
      let minSnapDist = Infinity

      for (const s of processedSeries.value) {
        const pt = findNearestPoint(s.points, targetStep)
        if (!pt) continue
        const dist = Math.abs(pt.step - targetStep)
        if (dist < minSnapDist) {
          minSnapDist = dist
          snappedStep = pt.step
        }
        items.push({
          runId: s.runId,
          name: s.name,
          color: s.color,
          step: pt.step,
          raw: pt.raw,
          smoothed: pt.smoothed,
        })
      }

      hoverInfo.value = {
        step: snappedStep,
        alignRight: relX > cssW * 0.58,
        items,
      }
      drawChart()
    }

    function onPointerLeave() {
      if (hoverInfo.value !== null) {
        hoverInfo.value = null
        drawChart()
      }
    }

    onMounted(() => {
      drawChart()
      if (typeof ResizeObserver !== "undefined" && wrapEl.value) {
        resizeObserver = new ResizeObserver(() => {
          drawChart()
        })
        resizeObserver.observe(wrapEl.value)
      }
    })

    onBeforeUnmount(() => {
      if (resizeObserver) {
        resizeObserver.disconnect()
        resizeObserver = null
      }
    })

    watch(
      [processedSeries, () => props.smoothing, () => props.logY],
      () => {
        drawChart()
      },
      { deep: false },
    )

    return () =>
      h("article", { class: "ksl-chart-card", "data-testid": `ksl-chart-${props.metricKey}` }, [
        h("header", { class: "ksl-chart-head" }, [
          h("span", { class: "ksl-chart-title" }, props.metricKey),
          props.logY ? h("span", { class: "ksl-badge ksl-badge--info" }, "LOG10") : null,
        ]),
        h("div", { ref: wrapEl, class: "ksl-chart-canvas-wrap" }, [
          h("canvas", {
            ref: canvasEl,
            class: "ksl-chart-canvas",
            onPointermove: onPointerMove,
            onPointerleave: onPointerLeave,
          }),
          hoverInfo.value && hoverInfo.value.items.length > 0
            ? h(
                "div",
                {
                  class: [
                    "ksl-chart-tooltip",
                    hoverInfo.value.alignRight ? "ksl-chart-tooltip--left" : "",
                  ],
                },
                [
                  h(
                    "div",
                    { class: "ksl-tooltip-step" },
                    `${props.stepLabel} ${hoverInfo.value.step}`,
                  ),
                  ...hoverInfo.value.items.map((item) =>
                    h("div", { key: item.runId, class: "ksl-tooltip-row" }, [
                      h("span", {
                        class: "ksl-dot",
                        style: { backgroundColor: item.color },
                      }),
                      h("span", { class: "ksl-tooltip-name" }, item.name),
                      h(
                        "span",
                        { class: "ksl-tooltip-val" },
                        props.smoothing > 0.01
                          ? `${formatMetricValue(item.smoothed)} (${props.rawLabel} ${formatMetricValue(item.raw)})`
                          : formatMetricValue(item.raw),
                      ),
                    ]),
                  ),
                ],
              )
            : null,
        ]),
      ])
  },
})
