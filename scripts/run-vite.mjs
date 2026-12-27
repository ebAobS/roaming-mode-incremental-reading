/**
 * Cross-platform Vite launcher that isolates esbuild temp files inside
 * `node_modules/.tmp-vite` so Windows `C:\Temp\esbuild-...: Access is denied`
 * permission / AV-lock failures never break `npm run build` or `pnpm build`.
 */

import { spawn } from "node:child_process"
import { mkdirSync, rmSync } from "node:fs"
import { resolve } from "node:path"

const rootDir = process.cwd()
const tempDir = resolve(rootDir, "node_modules", ".tmp-vite")
const viteBin = resolve(rootDir, "node_modules", "vite", "bin", "vite.js")

mkdirSync(tempDir, { recursive: true })

const env = {
  ...process.env,
  TEMP: tempDir,
  TMP: tempDir,
  TMPDIR: tempDir,
}

const cleanup = () => {
  try {
    rmSync(tempDir, { recursive: true, force: true })
  } catch {
    // Non-fatal if OS still releases handle lazily
  }
}

const child = spawn(process.execPath, [viteBin, ...process.argv.slice(2)], {
  stdio: "inherit",
  env,
})

child.on("exit", (code, signal) => {
  cleanup()
  if (signal) {
    process.kill(process.pid, signal)
  } else {
    process.exit(code ?? 0)
  }
})

child.on("error", (err) => {
  cleanup()
  console.error(err)
  process.exit(1)
})
