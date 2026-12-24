import { defineConfig } from "vitest/config"

export default defineConfig({
  plugins: [
    {
      name: "vitest-siyuan-virtual-stub",
      enforce: "pre",
      resolveId(id) {
        if (id === "siyuan") {
          return "\0virtual:siyuan"
        }
      },
      load(id) {
        if (id === "\0virtual:siyuan") {
          return "export const showMessage = () => {}; export class Plugin {} export class Dialog {}"
        }
      },
    },
  ],
})
