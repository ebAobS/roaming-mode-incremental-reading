/**
 * 顶栏入口：触发侧边栏漫游或打开设置。
 */

import RandomDocPlugin from "./index"
import { icons } from "./utils/svg"
import { Dialog, showMessage } from "siyuan"
import RandomDocSetting from "./libs/RandomDocSetting.svelte"

const openSidebar = (pluginInstance: RandomDocPlugin) => {
  const dockType = `${pluginInstance.name}plugin_sidebar`
  const dockItem = document.querySelector(`span[data-type="${dockType}"]`) as HTMLElement | null
  dockItem?.click()
}

export async function initTopbar(pluginInstance: RandomDocPlugin) {
  const topBarElement = pluginInstance.addTopBar({
    icon: icons.iconTopbar,
    title: pluginInstance.i18n.randomDoc,
    position: "right",
    callback: () => {},
  })

  topBarElement.addEventListener("click", () => {
    openSidebar(pluginInstance)
  })

  topBarElement.addEventListener("contextmenu", () => {
    showSettingMenu(pluginInstance)
  })
}

export const showSettingMenu = (pluginInstance: RandomDocPlugin) => {
  const settingId = "siyuan-random-doc-setting"
  const d = new Dialog({
    title: `${pluginInstance.i18n.setting} - ${pluginInstance.i18n.randomDoc}`,
    content: `<div id="${settingId}"></div>`,
    width: pluginInstance.isMobile ? "92vw" : "720px",
  })

  setTimeout(() => {
    const dialogElement = d.element
    if (dialogElement) {
      dialogElement.style.zIndex = "10000"
      const backdrop = dialogElement.previousElementSibling
      if (backdrop && backdrop.classList.contains("b3-dialog__backdrop")) {
        ;(backdrop as HTMLElement).style.zIndex = "9999"
      }
    }
  }, 50)

  new RandomDocSetting({
    target: document.getElementById(settingId) as HTMLElement,
    props: {
      pluginInstance: pluginInstance,
      dialog: d,
    },
  })
}

export async function registerCommand(pluginInstance: RandomDocPlugin) {
  pluginInstance.addCommand({
    langKey: "startRandomDoc",
    hotkey: "⌥⌘M",
    callback: async () => {
      pluginInstance.dockContentInstance?.triggerRoam?.()
    },
  })

  pluginInstance.addCommand({
    langKey: "continueRandomDoc",
    hotkey: "⌥⌘C",
    callback: async () => {
      pluginInstance.dockContentInstance?.triggerRoam?.()
    },
  })

  pluginInstance.addCommand({
    langKey: "resetAllVisits",
    hotkey: "⌥⌘V",
    callback: async () => {
      if (pluginInstance.dockContentInstance?.resetVisitedFromOutside) {
        await pluginInstance.dockContentInstance.resetVisitedFromOutside()
      } else {
        showMessage("请先打开侧边栏面板再操作", 3000, "info")
      }
    },
  })

  pluginInstance.addCommand({
    langKey: "openVibeLearning",
    langText: "打开 Vibe Learning 工作台",
    hotkey: "⌥⌘L",
    callback: () => {
      pluginInstance.openVibeLearningTab()
    },
  })

  pluginInstance.addCommand({
    langKey: "quickSummarize",
    langText: "极速总结选中文本",
    hotkey: "⌥⌘S",
    callback: () => {
      const selected = window.getSelection?.()?.toString?.()?.trim() || ""
      if (selected.length >= 4) {
        pluginInstance.openSummarizePopover({ sourceText: selected, isFullDoc: false })
      } else {
        showMessage("请先在编辑器中选中一段文字，或在侧边栏点击「✨ 总结本文」", 3000, "info")
      }
    },
  })

  pluginInstance.addCommand({
    langKey: "openFlashcardStudio",
    langText: "打开 AI 审核制卡工作台",
    hotkey: "⌥⌘F",
    callback: () => {
      const selected = window.getSelection?.()?.toString?.()?.trim() || ""
      pluginInstance.openFlashcardStudio({
        scopeLabel: selected.length >= 4 ? "编辑器选中片段" : "当前内容",
        sourceText: selected.length >= 4 ? selected : "",
      })
    },
  })
}
