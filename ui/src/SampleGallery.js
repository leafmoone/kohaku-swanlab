/**
 * Sample Step-Evolution Gallery for kohaku-swanlab.
 *
 * Allows scrubbing across training steps (Prev / Slider / Next) for image, audio,
 * and text samples, with optional side-by-side Run A vs Run B comparison and a
 * fullscreen ESC-dismissible image Lightbox.
 */

import { Teleport, computed, defineComponent, h, onBeforeUnmount, onMounted, ref, watch } from "vue"

import {
  extractApiError,
  isAbortError,
  resolveSampleMediaUrl,
  resolveStepIndex,
  stepAtOffset,
} from "./utils.js"

export const SampleGallery = defineComponent({
  name: "SwanLabSampleGallery",
  props: {
    store: { type: Object, required: true },
    source: { type: String, required: true },
    project: { type: String, required: true },
    runs: { type: Array, required: true },
    availableMediaKeys: { type: Array, required: true },
    tr: { type: Function, required: true },
  },
  setup(props) {
    const selectedKey = ref("")
    const runAId = ref("")
    const runBId = ref("")
    const currentStep = ref(null)
    const availableSteps = ref([])
    const itemsA = ref([])
    const itemsB = ref([])
    const stepB = ref(null)
    const loading = ref(false)
    const errorMessage = ref("")
    const lightboxItem = ref(null)

    let samplesGen = 0
    let activeController = null
    let unmounted = false
    let lastLoadedSelectionSig = ""

    function abortActiveFetch() {
      samplesGen += 1
      if (activeController) {
        activeController.abort()
        activeController = null
      }
    }

    function resetDisplayedSamples() {
      availableSteps.value = []
      currentStep.value = null
      stepB.value = null
      itemsA.value = []
      itemsB.value = []
      errorMessage.value = ""
    }

    const apiBase = computed(() => props.store.apiBase())

    const stepIndex = computed(() => resolveStepIndex(availableSteps.value, currentStep.value))

    const runAName = computed(() => {
      const found = props.runs.find((r) => r.run_id === runAId.value)
      return found ? found.name || found.run_id : runAId.value
    })

    const runBName = computed(() => {
      const found = props.runs.find((r) => r.run_id === runBId.value)
      return found ? found.name || found.run_id : runBId.value
    })

    function ensureSelections() {
      const keys = Array.isArray(props.availableMediaKeys) ? props.availableMediaKeys : []
      if (keys.length === 0) {
        selectedKey.value = ""
      } else if (!keys.includes(selectedKey.value)) {
        selectedKey.value = keys[0]
      }

      const runList = Array.isArray(props.runs) ? props.runs : []
      if (runList.length === 0) {
        runAId.value = ""
        runBId.value = ""
      } else {
        if (!runList.some((r) => r.run_id === runAId.value)) {
          runAId.value = runList[0].run_id
        }
        if (runBId.value && (runBId.value === runAId.value || !runList.some((r) => r.run_id === runBId.value))) {
          runBId.value = ""
        }
      }
    }

    function applyPrimaryResponse(resA) {
      const steps = resA && Array.isArray(resA.available_steps) ? resA.available_steps : []
      const resolvedStep =
        resA && resA.step !== null && resA.step !== undefined
          ? resA.step
          : steps.length > 0
            ? steps[steps.length - 1]
            : null
      availableSteps.value = steps
      currentStep.value = resolvedStep
      itemsA.value = resA && Array.isArray(resA.items) ? resA.items : []
      return resolvedStep
    }

    function applySecondaryResponse(resB) {
      stepB.value = resB && resB.step !== null && resB.step !== undefined ? resB.step : null
      itemsB.value = resB && Array.isArray(resB.items) ? resB.items : []
    }

    function hydrateSamplesFromCache(snap) {
      if (typeof props.store.getCachedSamples !== "function") return false
      const cachedA = props.store.getCachedSamples(
        snap.source,
        snap.project,
        snap.runAId,
        snap.mediaKey,
        snap.requestedStep,
      )
      if (!cachedA || !cachedA.data) return false
      const resolvedStep = applyPrimaryResponse(cachedA.data)
      if (snap.runBId) {
        const cachedB = props.store.getCachedSamples(
          snap.source,
          snap.project,
          snap.runBId,
          snap.mediaKey,
          snap.requestedStep !== null && snap.requestedStep !== undefined ? snap.requestedStep : resolvedStep,
        )
        if (cachedB && cachedB.data) {
          applySecondaryResponse(cachedB.data)
        } else {
          stepB.value = null
          itemsB.value = []
        }
      } else {
        stepB.value = null
        itemsB.value = []
      }
      return true
    }

    async function loadSamples(requestedStep) {
      const normalizedCompareId = runBId.value && runBId.value !== runAId.value ? runBId.value : ""
      if (!selectedKey.value || !runAId.value || !props.project) {
        abortActiveFetch()
        resetDisplayedSamples()
        loading.value = false
        return
      }

      abortActiveFetch()
      const controller = new AbortController()
      activeController = controller
      const snap = Object.freeze({
        gen: samplesGen,
        epoch: props.store.state.scopeEpoch,
        source: props.source,
        project: props.project,
        mediaKey: selectedKey.value,
        runAId: runAId.value,
        runBId: normalizedCompareId,
        requestedStep,
      })

      function isSnapshotValid() {
        if (unmounted || controller.signal.aborted || snap.gen !== samplesGen) return false
        if (props.store.state.scopeEpoch !== snap.epoch) return false
        const currentCompareId = runBId.value && runBId.value !== runAId.value ? runBId.value : ""
        return (
          props.source === snap.source &&
          props.project === snap.project &&
          selectedKey.value === snap.mediaKey &&
          runAId.value === snap.runAId &&
          currentCompareId === snap.runBId
        )
      }

      errorMessage.value = ""
      const hadCache = hydrateSamplesFromCache(snap)
      if (!hadCache) {
        itemsA.value = []
        itemsB.value = []
        stepB.value = null
      }
      loading.value = true

      let resolvedStep = null
      try {
        const knownStep = snap.requestedStep !== null && snap.requestedStep !== undefined
        if (knownStep && snap.runBId) {
          const [resA, resB] = await Promise.all([
            props.store.fetchSamples(
              snap.source,
              snap.project,
              snap.runAId,
              snap.mediaKey,
              snap.requestedStep,
              controller.signal,
            ),
            props.store.fetchSamples(
              snap.source,
              snap.project,
              snap.runBId,
              snap.mediaKey,
              snap.requestedStep,
              controller.signal,
            ),
          ])
          if (!isSnapshotValid()) return
          applyPrimaryResponse(resA)
          applySecondaryResponse(resB)
        } else {
          const resA = await props.store.fetchSamples(
            snap.source,
            snap.project,
            snap.runAId,
            snap.mediaKey,
            snap.requestedStep,
            controller.signal,
          )
          if (!isSnapshotValid()) return
          resolvedStep = applyPrimaryResponse(resA)

          if (snap.runBId) {
            // Clear stale Run B items immediately before fetching new B for resolvedStep.
            stepB.value = null
            itemsB.value = []
            const resB = await props.store.fetchSamples(
              snap.source,
              snap.project,
              snap.runBId,
              snap.mediaKey,
              resolvedStep,
              controller.signal,
            )
            if (!isSnapshotValid()) return
            applySecondaryResponse(resB)
          } else {
            stepB.value = null
            itemsB.value = []
          }
        }
      } catch (err) {
        if (isAbortError(err) || !isSnapshotValid()) return
        itemsA.value = []
        itemsB.value = []
        stepB.value = null
        errorMessage.value = extractApiError(err, props.tr("samples.loadFailed", {}))
      } finally {
        if (activeController === controller) {
          activeController = null
        }
        if (snap.gen === samplesGen) {
          loading.value = false
        }
      }
    }

    function onScrubInput(ev) {
      const idx = Number(ev.target.value)
      if (Number.isInteger(idx) && idx >= 0 && idx < availableSteps.value.length) {
        const nextStep = availableSteps.value[idx]
        currentStep.value = nextStep
        void loadSamples(nextStep)
      }
    }

    function moveStep(delta) {
      const nextStep = stepAtOffset(availableSteps.value, currentStep.value, delta)
      if (nextStep !== null && nextStep !== currentStep.value) {
        currentStep.value = nextStep
        void loadSamples(nextStep)
      }
    }

    function onWindowKeydown(ev) {
      if (ev && ev.key === "Escape" && lightboxItem.value) {
        ev.preventDefault()
        lightboxItem.value = null
      }
    }

    onMounted(() => {
      if (typeof window !== "undefined") {
        window.addEventListener("keydown", onWindowKeydown)
      }
    })

    onBeforeUnmount(() => {
      unmounted = true
      abortActiveFetch()
      if (typeof window !== "undefined") {
        window.removeEventListener("keydown", onWindowKeydown)
      }
    })

    watch(
      () => props.store.state.scopeEpoch,
      (nextEpoch, prevEpoch) => {
        if (nextEpoch === prevEpoch) return
        abortActiveFetch()
        resetDisplayedSamples()
        lastLoadedSelectionSig = ""
        loading.value = false
      },
    )

    watch(
      () => [
        props.source,
        props.project,
        props.availableMediaKeys,
        props.runs,
        selectedKey.value,
        runAId.value,
        runBId.value,
      ],
      (nextTuple, prevTuple) => {
        const prevSource = prevTuple ? prevTuple[0] : nextTuple[0]
        const prevProject = prevTuple ? prevTuple[1] : nextTuple[1]
        if (prevTuple && (prevSource !== nextTuple[0] || prevProject !== nextTuple[1])) {
          abortActiveFetch()
          resetDisplayedSamples()
          lastLoadedSelectionSig = ""
        }
        ensureSelections()
        const compareId = runBId.value && runBId.value !== runAId.value ? runBId.value : ""
        if (!selectedKey.value || !runAId.value || !props.project) {
          lastLoadedSelectionSig = ""
          abortActiveFetch()
          resetDisplayedSamples()
          loading.value = false
          return
        }
        const sig = `${props.source}|${props.project}|${selectedKey.value}|${runAId.value}|${compareId}`
        if (sig === lastLoadedSelectionSig) return
        const preserveStep =
          prevTuple &&
          prevSource === props.source &&
          prevProject === props.project &&
          prevTuple[4] === selectedKey.value &&
          prevTuple[5] === runAId.value &&
          currentStep.value !== null &&
          currentStep.value !== undefined
            ? currentStep.value
            : null
        lastLoadedSelectionSig = sig
        void loadSamples(preserveStep)
      },
      { immediate: true },
    )

    function renderArtifactCard(item, idx, runTag) {
      const mediaUrl = resolveSampleMediaUrl(apiBase.value, item.url || "")
      if (item.kind === "image") {
        return h(
          "figure",
          {
            key: `${runTag}-img-${idx}`,
            class: "ksl-sample-card ksl-sample-card--image",
            "data-testid": `ksl-sample-img-${idx}`,
            onClick: () => {
              lightboxItem.value = {
                url: mediaUrl,
                caption: item.caption || item.filename || "",
              }
            },
          },
          [
            h("img", {
              src: mediaUrl,
              alt: item.caption || item.filename || selectedKey.value,
              class: "ksl-sample-img",
              loading: "lazy",
            }),
            h(
              "figcaption",
              { class: "ksl-sample-caption" },
              item.caption || item.filename || `#${idx + 1}`,
            ),
          ],
        )
      }

      if (item.kind === "audio") {
        return h(
          "div",
          {
            key: `${runTag}-audio-${idx}`,
            class: "ksl-sample-card ksl-sample-card--audio",
            "data-testid": `ksl-sample-audio-${idx}`,
          },
          [
            h("div", { class: "ksl-sample-meta" }, item.caption || item.filename || `Audio #${idx + 1}`),
            h("audio", {
              src: mediaUrl,
              controls: true,
              preload: "metadata",
              class: "ksl-sample-audio",
            }),
          ],
        )
      }

      return h(
        "div",
        {
          key: `${runTag}-text-${idx}`,
          class: "ksl-sample-card ksl-sample-card--text",
          "data-testid": `ksl-sample-text-${idx}`,
        },
        [
          item.caption ? h("div", { class: "ksl-sample-meta" }, item.caption) : null,
          h("pre", { class: "ksl-sample-text" }, item.text || item.caption || ""),
        ],
      )
    }

    return () => {
      const keys = Array.isArray(props.availableMediaKeys) ? props.availableMediaKeys : []
      if (keys.length === 0) {
        return h("div", { class: "ksl-empty-panel", "data-testid": "ksl-samples-empty" }, props.tr("samples.noKeys", {}))
      }

      const comparing = Boolean(runBId.value && runBId.value !== runAId.value)

      return h("div", { class: "ksl-samples-root", "data-testid": "ksl-samples-root" }, [
        h("div", { class: "ksl-samples-toolbar" }, [
          h("label", { class: "ksl-inline-field" }, [
            h("span", null, props.tr("samples.mediaKey", {})),
            h(
              "select",
              {
                class: "ksl-select",
                value: selectedKey.value,
                "data-testid": "ksl-sample-key",
                onChange: (ev) => {
                  selectedKey.value = ev.target.value
                },
              },
              keys.map((k) => h("option", { key: k, value: k }, k)),
            ),
          ]),
          h("label", { class: "ksl-inline-field" }, [
            h("span", null, props.tr("samples.runPrimary", {})),
            h(
              "select",
              {
                class: "ksl-select",
                value: runAId.value,
                "data-testid": "ksl-sample-run-a",
                onChange: (ev) => {
                  runAId.value = ev.target.value
                },
              },
              props.runs.map((r) => h("option", { key: r.run_id, value: r.run_id }, r.name || r.run_id)),
            ),
          ]),
          h("label", { class: "ksl-inline-field" }, [
            h("span", null, props.tr("samples.runCompare", {})),
            h(
              "select",
              {
                class: "ksl-select",
                value: runBId.value,
                "data-testid": "ksl-sample-run-b",
                onChange: (ev) => {
                  runBId.value = ev.target.value
                },
              },
              [
                h("option", { value: "" }, props.tr("samples.noneCompare", {})),
                ...props.runs
                  .filter((r) => r.run_id !== runAId.value)
                  .map((r) => h("option", { key: r.run_id, value: r.run_id }, r.name || r.run_id)),
              ],
            ),
          ]),
        ]),

        availableSteps.value.length > 0
          ? h("div", { class: "ksl-scrubber-bar", "data-testid": "ksl-sample-scrubber-bar" }, [
              h(
                "button",
                {
                  type: "button",
                  class: "ksl-btn ksl-btn--sm",
                  disabled: stepIndex.value <= 0 || loading.value,
                  "data-testid": "ksl-sample-prev",
                  onClick: () => moveStep(-1),
                },
                props.tr("samples.stepPrev", {}),
              ),
              h("input", {
                type: "range",
                class: "ksl-scrubber-slider",
                min: 0,
                max: Math.max(0, availableSteps.value.length - 1),
                step: 1,
                value: Math.max(0, stepIndex.value),
                disabled: availableSteps.value.length <= 1 || loading.value,
                "data-testid": "ksl-sample-scrubber",
                onInput: onScrubInput,
              }),
              h(
                "button",
                {
                  type: "button",
                  class: "ksl-btn ksl-btn--sm",
                  disabled: stepIndex.value >= availableSteps.value.length - 1 || loading.value,
                  "data-testid": "ksl-sample-next",
                  onClick: () => moveStep(1),
                },
                props.tr("samples.stepNext", {}),
              ),
              h(
                "span",
                { class: "ksl-step-pill", "data-testid": "ksl-sample-step-label" },
                props.tr("samples.stepCounter", {
                  step: currentStep.value ?? "--",
                  index: stepIndex.value + 1,
                  total: availableSteps.value.length,
                }),
              ),
            ])
          : null,

        errorMessage.value
          ? h("div", { class: "ksl-error-banner", role: "alert", "data-testid": "ksl-samples-error" }, errorMessage.value)
          : null,

        loading.value && itemsA.value.length === 0
          ? h("div", { class: "ksl-empty-panel", "data-testid": "ksl-samples-loading" }, props.tr("samples.loading", {}))
          : comparing
            ? h("div", { class: "ksl-sample-compare-grid" }, [
                h("section", { class: "ksl-sample-pane" }, [
                  h("header", { class: "ksl-sample-pane-head" }, [
                    h("strong", null, runAName.value),
                    h("span", { class: "ksl-muted-text" }, `Step ${currentStep.value ?? "--"}`),
                  ]),
                  itemsA.value.length > 0
                    ? h("div", { class: "ksl-sample-grid" }, itemsA.value.map((it, i) => renderArtifactCard(it, i, "a")))
                    : h("div", { class: "ksl-empty-panel" }, props.tr("samples.noItems", {})),
                ]),
                h("section", { class: "ksl-sample-pane" }, [
                  h("header", { class: "ksl-sample-pane-head" }, [
                    h("strong", null, runBName.value),
                    h("span", { class: "ksl-muted-text" }, `Step ${stepB.value ?? "--"}`),
                  ]),
                  itemsB.value.length > 0
                    ? h("div", { class: "ksl-sample-grid" }, itemsB.value.map((it, i) => renderArtifactCard(it, i, "b")))
                    : h("div", { class: "ksl-empty-panel" }, props.tr("samples.noItems", {})),
                ]),
              ])
            : itemsA.value.length > 0
              ? h("div", { class: "ksl-sample-grid" }, itemsA.value.map((it, i) => renderArtifactCard(it, i, "a")))
              : h("div", { class: "ksl-empty-panel" }, props.tr("samples.noItems", {})),

        lightboxItem.value
          ? h(Teleport, { to: "body" }, [
              h(
                "div",
                {
                  class: "ksl-lightbox-backdrop",
                  "data-testid": "ksl-lightbox",
                  onClick: () => {
                    lightboxItem.value = null
                  },
                },
                [
                  h(
                    "div",
                    {
                      class: "ksl-lightbox-frame",
                      onClick: (ev) => ev.stopPropagation(),
                    },
                    [
                      h("img", {
                        src: lightboxItem.value.url,
                        alt: lightboxItem.value.caption,
                        class: "ksl-lightbox-img",
                      }),
                      h("div", { class: "ksl-lightbox-bar" }, [
                        h("span", null, lightboxItem.value.caption),
                        h(
                          "button",
                          {
                            type: "button",
                            class: "ksl-btn ksl-btn--sm",
                            "data-testid": "ksl-lightbox-close",
                            onClick: () => {
                              lightboxItem.value = null
                            },
                          },
                          props.tr("samples.lightboxClose", {}),
                        ),
                      ]),
                    ],
                  ),
                ],
              ),
            ])
          : null,
      ])
    }
  },
})
