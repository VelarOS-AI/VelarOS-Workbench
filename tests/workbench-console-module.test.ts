import { test } from 'bun:test'
import { consoleContracts } from '@velaros-ai/engineering/hostContracts'
import { createWorkbenchConsoleModule } from '../src/main/conversation/WorkbenchConsoleModule'

consoleContracts(test, 'workbench', createWorkbenchConsoleModule)
