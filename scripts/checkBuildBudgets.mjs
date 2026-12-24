#!/usr/bin/env node
// 用途：保留现有构建入口，核对启动文件并报告体积。代码大小不阻断构建。
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { reportBundleSizes } from '@velaros-ai/host-build/bundleSizes'

export function checkBuildBudgets(root = process.cwd()) {
  return reportBundleSizes(resolve(root, 'build/electron'), 'index.js')
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  checkBuildBudgets().catch((error) => {
    console.error(error instanceof Error ? error.message : error)
    process.exit(1)
  })
}
