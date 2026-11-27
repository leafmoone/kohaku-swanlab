/**
 * KohakuTerrarium UI extension entry for kohaku-swanlab.
 * Registers the SwanLab Studio tab, Settings section, Statusbar item, and Command.
 */

import { defineExtension } from "@kohakuterrarium/ui-sdk"

import { createSwanLabStore, disposeSwanLabStore } from "./src/api.js"
import { createSettingsView } from "./src/SettingsView.js"
import { createDockStageOverlay, createStatusBarItem } from "./src/StatusBarItem.js"
import { createStudioView } from "./src/StudioView.js"

export default defineExtension((kt) => {
  const store = createSwanLabStore(kt)

  kt.registerTab("swanlab-studio", createStudioView(store), {})
  kt.registerSettingsSection("swanlab-settings", createSettingsView(store), {})
  kt.registerStatusItem("swanlab-status", createStatusBarItem(store), {})
  kt.registerOverlay("stage", createDockStageOverlay(store), {})
  kt.registerCommand("open-swanlab", () => {
    store.openStudio()
  })

  kt.onDispose(() => {
    disposeSwanLabStore()
  })
})
