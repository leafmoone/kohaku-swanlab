/**
 * Settings section ("swanlab-settings") for kohaku-swanlab.
 * Configures SwanLab Cloud API Key (masked, never echoed plaintext), API/Web hosts,
 * default source, local scan directories, and auto-poll interval via PackageUI ui_call.
 */

import { computed, defineComponent, h, onBeforeUnmount, ref, watch } from "vue"
import {
  ActionButton,
  SettingsGroup,
  SettingsRow,
  notify,
  useLocale,
  useOwner,
} from "@kohakuterrarium/ui-sdk"

import { DEFAULT_SETTINGS } from "./api.js"
import { translateSwanLabText } from "./i18n.js"
import { clampNumber, extractApiError } from "./utils.js"

export function createSettingsView(store) {
  return defineComponent({
    name: "SwanLabSettingsView",
    setup() {
      const owner = useOwner("package:kohaku-swanlab")
      const unregisterOwner = store.registerOwner(owner)
      let locale = ref("en")
      try {
        locale = useLocale()
      } catch (_err) {
        locale = ref("en")
      }
      const tr = (key, params) => translateSwanLabText(locale.value, key, params)

      const apiKeyDraft = ref("")
      const apiHostDraft = ref(DEFAULT_SETTINGS.api_host)
      const webHostDraft = ref(DEFAULT_SETTINGS.web_host)
      const defaultSourceDraft = ref("local")
      const localRootsDraft = ref([])
      const newRootDraft = ref("")
      const pollIntervalDraft = ref(15)
      const busy = ref(false)
      const isDirty = ref(false)
      const testStatus = ref(null)

      function syncDraftsFromSettings(s) {
        if (!s || typeof s !== "object") return
        apiHostDraft.value = s.api_host || DEFAULT_SETTINGS.api_host
        webHostDraft.value = s.web_host || DEFAULT_SETTINGS.web_host
        defaultSourceDraft.value = s.default_source === "cloud" ? "cloud" : "local"
        localRootsDraft.value = Array.isArray(s.local_roots) ? s.local_roots.slice() : []
        pollIntervalDraft.value = clampNumber(s.poll_interval_sec, 5, 120, 15)
      }

      watch(
        () => store.state.settings,
        (next) => {
          if (!isDirty.value) {
            syncDraftsFromSettings(next)
          }
        },
        { immediate: true },
      )

      onBeforeUnmount(() => {
        unregisterOwner()
      })

      const keyStatusText = computed(() => {
        const s = store.state.settings
        const masked = s.api_key_masked || "****"
        const suffix = s.cloud_username ? ` · @${s.cloud_username}` : ""
        if (s.api_key_source === "saved") return `${tr("settings.statusSaved", { masked })}${suffix}`
        if (s.api_key_source === "env") return `${tr("settings.statusEnv", { masked })}${suffix}`
        if (s.api_key_source === "netrc") return `${tr("settings.statusNetrc", { masked })}${suffix}`
        return tr("settings.statusNone", {})
      })

      function addLocalRoot() {
        const trimmed = newRootDraft.value.trim()
        if (!trimmed) return
        if (!localRootsDraft.value.includes(trimmed)) {
          localRootsDraft.value = [...localRootsDraft.value, trimmed]
          isDirty.value = true
        }
        newRootDraft.value = ""
      }

      function removeLocalRoot(idx) {
        localRootsDraft.value = localRootsDraft.value.filter((_item, i) => i !== idx)
        isDirty.value = true
      }

      async function handleSaveSettings() {
        if (store.state.settingsPending) return
        busy.value = true
        try {
          const payload = {
            api_host: apiHostDraft.value.trim() || DEFAULT_SETTINGS.api_host,
            web_host: webHostDraft.value.trim() || DEFAULT_SETTINGS.web_host,
            default_source: defaultSourceDraft.value,
            local_roots: localRootsDraft.value,
            poll_interval_sec: clampNumber(pollIntervalDraft.value, 5, 120, 15),
          }
          if (apiKeyDraft.value.trim()) {
            payload.api_key = apiKeyDraft.value.trim()
          }
          await store.saveSettings(payload)
          apiKeyDraft.value = ""
          isDirty.value = false
          syncDraftsFromSettings(store.state.settings)
          notify(tr("settings.toastSaved", {}), "success")
        } catch (err) {
          notify(extractApiError(err, "Save settings failed"), "error")
        } finally {
          busy.value = false
        }
      }

      async function handleSaveAndTestCloud() {
        if (store.state.settingsPending) return
        busy.value = true
        testStatus.value = null
        try {
          const cleanHost = apiHostDraft.value.trim() || DEFAULT_SETTINGS.api_host
          const savePayload = {
            api_host: cleanHost,
            web_host: webHostDraft.value.trim() || DEFAULT_SETTINGS.web_host,
            default_source: defaultSourceDraft.value,
            local_roots: localRootsDraft.value,
            poll_interval_sec: clampNumber(pollIntervalDraft.value, 5, 120, 15),
          }
          const enteredKey = apiKeyDraft.value.trim()
          if (enteredKey) {
            savePayload.api_key = enteredKey
          }
          await store.saveSettings(savePayload)

          const testPayload = { api_host: cleanHost }
          if (enteredKey) {
            testPayload.api_key = enteredKey
          }
          const result = await store.testCloudConnection(testPayload)
          apiKeyDraft.value = ""
          isDirty.value = false
          syncDraftsFromSettings(store.state.settings)
          if (result && result.ok) {
            testStatus.value = {
              ok: true,
              text: tr("settings.testOk", {
                host: result.api_host || cleanHost,
                username: result.username || "user",
              }),
            }
          } else {
            testStatus.value = {
              ok: false,
              text: tr("settings.testFailed", {
                message: (result && result.message) || "Unauthorized",
              }),
            }
          }
        } catch (err) {
          testStatus.value = {
            ok: false,
            text: tr("settings.testFailed", {
              message: extractApiError(err, "Request failed"),
            }),
          }
        } finally {
          busy.value = false
        }
      }

      async function handleClearKey() {
        if (store.state.settingsPending) return
        busy.value = true
        testStatus.value = null
        try {
          await store.saveSettings({ clear_api_key: true })
          apiKeyDraft.value = ""
          isDirty.value = false
          syncDraftsFromSettings(store.state.settings)
          notify(tr("settings.toastKeyCleared", {}), "success")
        } catch (err) {
          notify(extractApiError(err, "Failed to clear key"), "error")
        } finally {
          busy.value = false
        }
      }

      return () =>
        h("div", { class: "ksl-settings", "data-testid": "ksl-settings-root" }, [
          store.state.settingsPending
            ? h(
                "div",
                { class: "ksl-sync-pill", "data-testid": "ksl-settings-pending" },
                tr("settings.loadingSaved", {}),
              )
            : null,
          h(
            SettingsGroup,
            {
              title: tr("settings.groupCloudTitle", {}),
              description: tr("settings.groupCloudDesc", {}),
            },
            {
              default: () => [
                h(
                  SettingsRow,
                  {
                    title: tr("settings.apiKeyTitle", {}),
                    hint: tr("settings.apiKeyHint", {}),
                    status: keyStatusText.value,
                    tone: store.state.settings.has_api_key ? "ok" : "muted",
                  },
                  {
                    default: () =>
                      h("div", { class: "ksl-settings-actions" }, [
                        h(
                          ActionButton,
                          {
                            variant: "primary",
                            size: "sm",
                            disabled: busy.value || store.state.settingsPending,
                            "data-testid": "ksl-settings-test-cloud",
                            onClick: () => void handleSaveAndTestCloud(),
                          },
                          () => tr("settings.btnSaveAndTest", {}),
                        ),
                        h(
                          ActionButton,
                          {
                            variant: "danger",
                            size: "sm",
                            disabled: busy.value || store.state.settingsPending || store.state.settings.api_key_source !== "saved",
                            "data-testid": "ksl-settings-clear-key",
                            onClick: () => void handleClearKey(),
                          },
                          () => tr("settings.btnClearKey", {}),
                        ),
                      ]),
                    detail: () =>
                      h("div", { class: "ksl-settings-detail-stack" }, [
                        h("input", {
                          type: "password",
                          autocomplete: "off",
                          class: "ksl-input",
                          value: apiKeyDraft.value,
                          placeholder: tr("settings.apiKeyPlaceholder", {}),
                          "data-testid": "ksl-settings-api-key",
                          onInput: (ev) => {
                            apiKeyDraft.value = ev.target.value
                            isDirty.value = true
                          },
                        }),
                        testStatus.value
                          ? h(
                              "div",
                              {
                                class: [
                                  "ksl-test-banner",
                                  testStatus.value.ok ? "ksl-test-banner--ok" : "ksl-test-banner--err",
                                ],
                                "data-testid": "ksl-settings-test-result",
                              },
                              testStatus.value.text,
                            )
                          : null,
                      ]),
                  },
                ),

                h(
                  SettingsRow,
                  {
                    title: tr("settings.apiHostTitle", {}),
                    hint: tr("settings.apiHostHint", {}),
                  },
                  {
                    default: () =>
                      h("input", {
                        type: "url",
                        class: "ksl-input ksl-input--wide",
                        value: apiHostDraft.value,
                        "data-testid": "ksl-settings-api-host",
                        onInput: (ev) => {
                          apiHostDraft.value = ev.target.value
                          isDirty.value = true
                        },
                      }),
                  },
                ),

                h(
                  SettingsRow,
                  {
                    title: tr("settings.webHostTitle", {}),
                    hint: tr("settings.webHostHint", {}),
                  },
                  {
                    default: () =>
                      h("input", {
                        type: "url",
                        class: "ksl-input ksl-input--wide",
                        value: webHostDraft.value,
                        "data-testid": "ksl-settings-web-host",
                        onInput: (ev) => {
                          webHostDraft.value = ev.target.value
                          isDirty.value = true
                        },
                      }),
                  },
                ),

                h(
                  SettingsRow,
                  {
                    title: tr("settings.defaultSourceTitle", {}),
                    hint: tr("settings.defaultSourceHint", {}),
                  },
                  {
                    default: () =>
                      h(
                        "select",
                        {
                          class: "ksl-select",
                          value: defaultSourceDraft.value,
                          "data-testid": "ksl-settings-default-source",
                          onChange: (ev) => {
                            defaultSourceDraft.value = ev.target.value
                            isDirty.value = true
                          },
                        },
                        [
                          h("option", { value: "local" }, tr("studio.sourceLocal", {})),
                          h("option", { value: "cloud" }, tr("studio.sourceCloud", {})),
                        ],
                      ),
                  },
                ),
              ],
            },
          ),

          h(
            SettingsGroup,
            {
              title: tr("settings.groupLocalTitle", {}),
              description: tr("settings.groupLocalDesc", {}),
            },
            {
              action: () =>
                h(
                  ActionButton,
                  {
                    variant: "primary",
                    size: "sm",
                    disabled: busy.value || store.state.settingsPending,
                    "data-testid": "ksl-settings-save",
                    onClick: () => void handleSaveSettings(),
                  },
                  () => tr("settings.btnSave", {}),
                ),
              default: () => [
                h(
                  SettingsRow,
                  {
                    title: tr("settings.localRootsTitle", {}),
                    hint: tr("settings.localRootsHint", {}),
                  },
                  {
                    detail: () =>
                      h("div", { class: "ksl-roots-editor" }, [
                        h("div", { class: "ksl-roots-add-row" }, [
                          h("input", {
                            type: "text",
                            class: "ksl-input",
                            value: newRootDraft.value,
                            placeholder: tr("settings.addRootPlaceholder", {}),
                            "data-testid": "ksl-settings-add-root-input",
                            onInput: (ev) => {
                              newRootDraft.value = ev.target.value
                            },
                            onKeyup: (ev) => {
                              if (ev.key === "Enter") addLocalRoot()
                            },
                          }),
                          h(
                            "button",
                            {
                              type: "button",
                              class: "ksl-btn ksl-btn--sm",
                              "data-testid": "ksl-settings-add-root-btn",
                              onClick: addLocalRoot,
                            },
                            tr("settings.btnAddRoot", {}),
                          ),
                        ]),
                        localRootsDraft.value.length === 0
                          ? h("div", { class: "ksl-muted-text" }, tr("settings.rootsEmpty", {}))
                          : h(
                              "ul",
                              { class: "ksl-roots-list", "data-testid": "ksl-settings-roots-list" },
                              localRootsDraft.value.map((rootPath, idx) =>
                                h("li", { key: `${rootPath}-${idx}`, class: "ksl-root-item" }, [
                                  h("span", { class: "ksl-mono" }, rootPath),
                                  h(
                                    "button",
                                    {
                                      type: "button",
                                      class: "ksl-btn ksl-btn--xs",
                                      "data-testid": `ksl-settings-remove-root-${idx}`,
                                      onClick: () => removeLocalRoot(idx),
                                    },
                                    tr("settings.btnRemove", {}),
                                  ),
                                ]),
                              ),
                            ),
                      ]),
                  },
                ),

                h(
                  SettingsRow,
                  {
                    title: tr("settings.pollTitle", {}),
                    hint: tr("settings.pollHint", {}),
                  },
                  {
                    default: () =>
                      h("input", {
                        type: "number",
                        min: "5",
                        max: "120",
                        step: "1",
                        class: "ksl-input ksl-input--num",
                        value: pollIntervalDraft.value,
                        "data-testid": "ksl-settings-poll-interval",
                        onInput: (ev) => {
                          pollIntervalDraft.value = clampNumber(ev.target.value, 5, 120, 15)
                          isDirty.value = true
                        },
                      }),
                  },
                ),
              ],
            },
          ),
        ])
    },
  })
}
