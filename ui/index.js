/**
 * KohakuTerrarium UI extension entry for kohaku-swanlab.
 * Registers the SwanLab Studio tab, Settings section, Statusbar item, and Command.
 */

import { defineAsyncComponent } from "vue"
import { defineExtension } from "@kohakuterrarium/ui-sdk"

import { createSwanLabStore, disposeSwanLabStore, importUiModule } from "./src/api.js"
import { createDockStageOverlay, createStatusBarItem } from "./src/StatusBarItem.js"

export default defineExtension((kt) => {
  const store = createSwanLabStore(kt)

  const LazyStudioView = defineAsyncComponent(() =>
    importUiModule(kt, "src/StudioView.js", () => import("./src/StudioView.js")).then(
      (mod) => mod.createStudioView(store),
    ),
  )
  const LazySettingsView = defineAsyncComponent(() =>
    importUiModule(kt, "src/SettingsView.js", () => import("./src/SettingsView.js")).then(
      (mod) => mod.createSettingsView(store),
    ),
  )

  kt.registerTab("swanlab-studio", LazyStudioView, {})
  kt.registerSettingsSection("swanlab-settings", LazySettingsView, {})
  kt.registerStatusItem("swanlab-status", createStatusBarItem(store), {})
  kt.registerOverlay("stage", createDockStageOverlay(store), {})
  kt.registerCommand("open-swanlab", () => {
    store.openStudio()
  })

  kt.onDispose(() => {
    disposeSwanLabStore(store)
  })
})
