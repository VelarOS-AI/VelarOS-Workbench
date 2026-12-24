#!/usr/bin/env node
// 用途：按仓库登记的分区顺序调用共享类型检查器。
import { fileURLToPath } from 'node:url'
import { runTypecheckPartitions } from '@velaros-ai/engineering/typecheck'
import { TypecheckPartitions } from './partitions.mjs'

process.exitCode = runTypecheckPartitions(
  fileURLToPath(new URL('../..', import.meta.url)),
  TypecheckPartitions
)
