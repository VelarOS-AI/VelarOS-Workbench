import { BrowserWindow, ipcMain } from 'electron'

import { isBoolean, isNumber, isString, isTrue, optionalWhen } from '@velaros-ai/velaros/core'
import type { ModelRuntimeCompositionApi } from '@velaros-ai/velaros/model'

import { isWorkbenchTextEncoding, isWorkbenchTextEol } from '@shared/workbenchTextFormat'

import {
  isWorkspaceGitOperationAction,
  isWorkspaceGitOperationKind,
  type WorkbenchChatRunChangesDeleteRequest,
  type WorkbenchChatRunChangesReadRequest,
  type WorkbenchGitBlameRequest,
  type WorkbenchGitCancelRemoteActionRequest,
  WorkbenchGitChannels,
  type WorkbenchGitCommitMessageRequest,
  type WorkbenchGitCommitRequest,
  type WorkbenchGitCreateBranchRequest,
  type WorkbenchGitDiffRequest,
  type WorkbenchGitEditBranchRequest,
  type WorkbenchGitFileActionRequest,
  type WorkbenchGitFileAtCommitRequest,
  type WorkbenchGitHunkActionRequest,
  type WorkbenchGitImageRequest,
  type WorkbenchGitLogRequest,
  type WorkbenchGitOperationRequest,
  type WorkbenchGitRemoteActionRequest,
  type WorkbenchGitRootRequest,
  type WorkbenchGitResetRequest,
  type WorkbenchGitStashActionRequest,
  type WorkbenchGitStashRequest,
  type WorkbenchGitSwitchBranchRequest,
} from '../../../shared/workbenchGit'
import { getWorkbenchSystemLanguage } from '../../i18n/workbenchMainLocale'
import type { WorkbenchWindowManager } from '../../projects/WorkbenchWindowManager'
import { callWithEnvelope, hasStringFields, invalidRequest, isRecord } from '../ipcBoundary'

import type { WorkbenchChatRunChangeStore } from './WorkbenchChatRunChanges'
import {
  canGenerateWorkbenchCommitMessage,
  generateWorkbenchCommitMessage,
} from './WorkbenchCommitMessageGenerator'
import type { WorkbenchGitService } from './WorkbenchGitService'

export function registerWorkbenchGitIpc(
  service: WorkbenchGitService,
  runChanges: WorkbenchChatRunChangeStore,
  refreshEnvironment: () => Promise<unknown>,
  windowManager?: Pick<WorkbenchWindowManager, 'assertProjectForWebContents'>,
  getModelComposition?: () => Promise<ModelRuntimeCompositionApi>
): void {
  let environmentReload: Promise<void> | undefined
  ipcMain.handle(WorkbenchGitChannels.reloadEnvironment, () =>
    callWithEnvelope(() => {
      environmentReload ??= refreshEnvironment()
        .then(() => {
          for (const window of BrowserWindow.getAllWindows()) {
            if (!window.isDestroyed())
              window.webContents.send(WorkbenchGitChannels.environmentReloaded)
          }
        })
        .finally(() => {
          environmentReload = undefined
        })
      return environmentReload
    })
  )

  ipcMain.handle(WorkbenchGitChannels.summary, (_event, input: unknown) =>
    callWithEnvelope(() => service.getSummary(parseRoot(input).workspaceRoot))
  )
  ipcMain.handle(WorkbenchGitChannels.lineStats, (_event, input: unknown) =>
    callWithEnvelope(() => service.getLineStats(parseRoot(input).workspaceRoot))
  )
  ipcMain.handle(WorkbenchGitChannels.diff, (_event, input: unknown) =>
    callWithEnvelope(() => {
      const request = parseDiff(input)
      const { workspaceRoot, ...options } = request
      return service.getDiff(workspaceRoot, options)
    })
  )
  ipcMain.handle(WorkbenchGitChannels.fileAtCommit, (_event, input: unknown) =>
    callWithEnvelope(() => {
      const request = parseFileAtCommit(input)
      return service.getFileAtCommit(request.workspaceRoot, request.commitSha, request.path)
    })
  )
  ipcMain.handle(WorkbenchGitChannels.image, (event, input: unknown) =>
    callWithEnvelope(() => {
      if (!windowManager) return invalidRequest()
      const request = parseImage(input)
      windowManager.assertProjectForWebContents(event.sender, request.workspaceRoot)
      return service.getImage(request)
    })
  )
  ipcMain.handle(WorkbenchGitChannels.blame, (_event, input: unknown) =>
    callWithEnvelope(() => {
      const { workspaceRoot, ...options } = parseBlame(input)
      return service.getBlame(workspaceRoot, options)
    })
  )
  ipcMain.handle(WorkbenchGitChannels.log, (_event, input: unknown) =>
    callWithEnvelope(() => {
      const request = parseLog(input)
      const { workspaceRoot, ...options } = request
      return service.getLog(workspaceRoot, options)
    })
  )
  ipcMain.handle(WorkbenchGitChannels.generateCommitMessage, (event, input: unknown) =>
    callWithEnvelope(() => {
      const request = parseCommitMessage(input)
      const { workspaceRoot, modelSelection, paths, staged, instructions = '' } = request
      const systemLanguage = getWorkbenchSystemLanguage()
      const simplifiedChinese = /^zh(?:-Hans(?:-|$)|-(?:CN|SG)$|$)/iu.test(systemLanguage)
      const fallbackSupported = simplifiedChinese || /^en(?:-|$)/iu.test(systemLanguage)
      const useModel =
        modelSelection && getModelComposition && canGenerateWorkbenchCommitMessage(modelSelection)
      if (useModel) windowManager?.assertProjectForWebContents(event.sender, workspaceRoot)
      return service.generateCommitMessage(
        workspaceRoot,
        simplifiedChinese ? 'zh-CN' : 'en-US',
        paths,
        {
          staged,
          useLocalDraft: !instructions && fallbackSupported,
          generate: useModel
            ? (context) =>
                generateWorkbenchCommitMessage(
                  getModelComposition,
                  modelSelection,
                  systemLanguage,
                  instructions,
                  context
                )
            : undefined,
        }
      )
    })
  )
  ipcMain.handle(WorkbenchGitChannels.commit, (_event, input: unknown) =>
    callWithEnvelope(() => {
      const request = parseCommit(input)
      return request.staged
        ? service.commitStaged(request.workspaceRoot, request.locale, request.message)
        : service.commit(request.workspaceRoot, request.locale, request.message, request.paths)
    })
  )
  ipcMain.handle(WorkbenchGitChannels.fileAction, (_event, input: unknown) =>
    callWithEnvelope(() => {
      const request = parseFileAction(input)
      return service.performFileAction(request.workspaceRoot, request.paths, request.action)
    })
  )
  ipcMain.handle(WorkbenchGitChannels.hunkAction, (_event, input: unknown) =>
    callWithEnvelope(() => {
      const { workspaceRoot, ...options } = parseHunkAction(input)
      return service.applyHunks(workspaceRoot, options)
    })
  )
  ipcMain.handle(WorkbenchGitChannels.reset, (_event, input: unknown) =>
    callWithEnvelope(() => {
      const request = parseReset(input)
      return service.reset(request.workspaceRoot, request.target, request.mode)
    })
  )
  ipcMain.handle(WorkbenchGitChannels.initialize, (_event, input: unknown) =>
    callWithEnvelope(() => service.initialize(parseRoot(input).workspaceRoot))
  )
  ipcMain.handle(WorkbenchGitChannels.switchBranch, (_event, input: unknown) =>
    callWithEnvelope(() => {
      const request = parseSwitchBranch(input)
      return service.switchBranch(request.workspaceRoot, request.branch, {
        create: request.create,
        startPoint: request.startPoint,
      })
    })
  )
  ipcMain.handle(WorkbenchGitChannels.createBranch, (_event, input: unknown) =>
    callWithEnvelope(() => {
      const request = parseCreateBranch(input)
      return service.createBranch(request.workspaceRoot, request.branch, request.startPoint)
    })
  )
  ipcMain.handle(WorkbenchGitChannels.editBranch, (_event, input: unknown) =>
    callWithEnvelope(() => {
      const { workspaceRoot, branch, ...edit } = parseEditBranch(input)
      return service.editLocalBranch(workspaceRoot, branch, edit)
    })
  )
  ipcMain.handle(WorkbenchGitChannels.remoteAction, (_event, input: unknown) =>
    callWithEnvelope(() => {
      const request = parseRemoteAction(input)
      return service.performRemoteAction(request.workspaceRoot, request.action, request)
    })
  )
  ipcMain.handle(WorkbenchGitChannels.cancelRemoteAction, (_event, input: unknown) =>
    callWithEnvelope(async () => ({
      cancelled: service.cancelRemoteAction(parseCancelRemoteAction(input).operationId),
    }))
  )
  ipcMain.handle(WorkbenchGitChannels.stashList, (_event, input: unknown) =>
    callWithEnvelope(() => service.listStashes(parseRoot(input).workspaceRoot))
  )
  ipcMain.handle(WorkbenchGitChannels.stash, (_event, input: unknown) =>
    callWithEnvelope(() => {
      const { workspaceRoot, ...options } = parseStash(input)
      return service.stash(workspaceRoot, options)
    })
  )
  ipcMain.handle(WorkbenchGitChannels.stashAction, (_event, input: unknown) =>
    callWithEnvelope(() => {
      const request = parseStashAction(input)
      return service.performStashAction(request.workspaceRoot, request.sha, request.action)
    })
  )
  ipcMain.handle(WorkbenchGitChannels.operation, (_event, input: unknown) =>
    callWithEnvelope(() => {
      const { workspaceRoot, ...request } = parseOperation(input)
      return service.performOperation(workspaceRoot, request)
    })
  )
  // 检查点经由改动记录区拍：拍的同时为这一轮开改动归属账本。
  ipcMain.handle(WorkbenchGitChannels.readChatRunChanges, (_event, input: unknown) =>
    callWithEnvelope(() => runChanges.read(parseRunChangesRead(input)))
  )
  ipcMain.handle(WorkbenchGitChannels.deleteChatRunChanges, (_event, input: unknown) =>
    callWithEnvelope(() => runChanges.delete(parseRunChangesDelete(input)))
  )
}

function parseRoot(input: unknown): WorkbenchGitRootRequest {
  if (!hasStringFields(input, ['workspaceRoot'])) return invalidRequest()
  return { workspaceRoot: input['workspaceRoot'] as string }
}

function parseDiff(input: unknown): WorkbenchGitDiffRequest {
  const root = parseRoot(input)
  const record = input as Record<string, unknown>
  const side = record['side']
  if (side !== undefined && side !== 'staged' && side !== 'unstaged') return invalidRequest()
  // 看的是一个提交，或者一条贮藏：不能两样都给。
  if (isString(record['commitSha']) && isString(record['stashSha'])) return invalidRequest()
  return {
    ...root,
    commitSha: optionalWhen(isString, record['commitSha']),
    stashSha: optionalWhen(isString, record['stashSha']),
    side,
    path: optionalWhen(isString, record['path']),
    originalPath: optionalWhen(isString, record['originalPath']),
    maxChars: optionalWhen(isNumber, record['maxChars']),
  }
}

function parseFileAtCommit(input: unknown): WorkbenchGitFileAtCommitRequest {
  if (!hasStringFields(input, ['workspaceRoot', 'commitSha', 'path'])) return invalidRequest()
  return {
    workspaceRoot: input['workspaceRoot'] as string,
    commitSha: input['commitSha'] as string,
    path: input['path'] as string,
  }
}

function parseImage(input: unknown): WorkbenchGitImageRequest {
  if (!hasStringFields(input, ['workspaceRoot', 'path'])) return invalidRequest()
  const { source } = input
  if (source !== 'head' && source !== 'index') return invalidRequest()
  return { workspaceRoot: input['workspaceRoot'] as string, path: input['path'] as string, source }
}

function parseBlame(input: unknown): WorkbenchGitBlameRequest {
  if (!hasStringFields(input, ['workspaceRoot', 'path'])) return invalidRequest()
  const { encoding, eol } = input
  return {
    workspaceRoot: input['workspaceRoot'] as string,
    path: input['path'] as string,
    commitSha: optionalWhen(isString, input['commitSha']),
    ignoreWhitespace: input['ignoreWhitespace'] === true,
    detectMoves: input['detectMoves'] === true,
    detectCopies: input['detectCopies'] === true,
    content: optionalWhen(isString, input['content']),
    encoding: isWorkbenchTextEncoding(encoding) ? encoding : undefined,
    eol: isWorkbenchTextEol(eol) ? eol : undefined,
  }
}

function parseLog(input: unknown): WorkbenchGitLogRequest {
  const root = parseRoot(input)
  const record = input as Record<string, unknown>
  return {
    ...root,
    branch: optionalWhen(isString, record['branch']),
    limit: optionalWhen(isNumber, record['limit']),
    skip: optionalWhen(isNumber, record['skip']),
    path: optionalWhen(isString, record['path']),
  }
}

function parseCommitScope(
  input: unknown
): Pick<WorkbenchGitCommitRequest, 'workspaceRoot' | 'locale' | 'paths'> {
  const root = parseRoot(input)
  const record = input as Record<string, unknown>
  const locale = record['locale']
  const paths = record['paths']
  if (locale !== undefined && locale !== 'en-US' && locale !== 'zh-CN') return invalidRequest()
  if (
    paths !== undefined &&
    (!Array.isArray(paths) || !paths.every((path) => typeof path === 'string'))
  )
    return invalidRequest()
  return {
    ...root,
    locale,
    paths,
  }
}

function parseCommitMessage(input: unknown): WorkbenchGitCommitMessageRequest {
  const scope = parseCommitScope(input)
  const record = input as Record<string, unknown>
  const staged = record['staged']
  const instructions = record['instructions']
  const model = record['modelSelection']
  if (staged !== undefined && typeof staged !== 'boolean') return invalidRequest()
  if (staged && scope.paths !== undefined) return invalidRequest()
  if (instructions !== undefined && typeof instructions !== 'string') return invalidRequest()
  if (
    model !== undefined &&
    (!isRecord(model) ||
      typeof model.provider !== 'string' ||
      !model.provider.trim() ||
      typeof model.model !== 'string' ||
      !model.model.trim() ||
      (model.apiKey !== undefined && typeof model.apiKey !== 'string') ||
      (model.baseURL !== undefined && typeof model.baseURL !== 'string'))
  )
    return invalidRequest()
  const modelSelection = model as WorkbenchGitCommitMessageRequest['modelSelection']
  return {
    ...scope,
    staged,
    instructions: instructions?.trim(),
    modelSelection: modelSelection && {
      provider: modelSelection.provider,
      model: modelSelection.model,
      apiKey: modelSelection.apiKey,
      baseURL: modelSelection.baseURL,
    },
  }
}

function parseCommit(input: unknown): WorkbenchGitCommitRequest {
  const request = parseCommitScope(input)
  const record = input as Record<string, unknown>
  const message = record['message']
  const staged = record['staged']
  if (message !== undefined && typeof message !== 'string') return invalidRequest()
  if (staged !== undefined && typeof staged !== 'boolean') return invalidRequest()
  // 提交暂存区时提交的就是暂存区，不能再挑路径。
  if (staged && request.paths !== undefined) return invalidRequest()
  return { ...request, message, staged: optionalWhen(isTrue, staged) }
}

function parseFileAction(input: unknown): WorkbenchGitFileActionRequest {
  if (!hasStringFields(input, ['workspaceRoot', 'action'])) return invalidRequest()
  const action = input['action']
  const paths = input['paths']
  if (action !== 'discard' && action !== 'stage' && action !== 'unstage' && action !== 'resolve')
    return invalidRequest()
  if (!Array.isArray(paths) || paths.length === 0 || !paths.every((path) => isString(path)))
    return invalidRequest()
  return {
    workspaceRoot: input['workspaceRoot'] as string,
    paths,
    action,
  }
}

function parseHunkAction(input: unknown): WorkbenchGitHunkActionRequest {
  if (!hasStringFields(input, ['workspaceRoot', 'path', 'action'])) return invalidRequest()
  const action = input['action']
  const originalPath = input['originalPath']
  const hunks = input['hunks']
  if (action !== 'stage' && action !== 'unstage' && action !== 'discard') return invalidRequest()
  if (originalPath !== undefined && !isString(originalPath)) return invalidRequest()
  if (
    !Array.isArray(hunks) ||
    hunks.length === 0 ||
    !hunks.every(
      (hunk) =>
        hasStringFields(hunk, ['header']) &&
        Array.isArray(hunk['lines']) &&
        hunk['lines'].every((line) => isString(line))
    )
  )
    return invalidRequest()
  return {
    workspaceRoot: input['workspaceRoot'] as string,
    path: input['path'] as string,
    originalPath,
    action,
    hunks: hunks.map((hunk: Record<string, unknown>) => ({
      header: hunk['header'] as string,
      lines: hunk['lines'] as string[],
    })),
  }
}

function parseReset(input: unknown): WorkbenchGitResetRequest {
  if (!hasStringFields(input, ['workspaceRoot', 'target', 'mode'])) return invalidRequest()
  const mode = input['mode']
  if (mode !== 'soft' && mode !== 'mixed' && mode !== 'hard') return invalidRequest()
  return {
    workspaceRoot: input['workspaceRoot'] as string,
    target: input['target'] as string,
    mode,
  }
}

function parseSwitchBranch(input: unknown): WorkbenchGitSwitchBranchRequest {
  if (!hasStringFields(input, ['workspaceRoot', 'branch'])) return invalidRequest()
  const record = input as Record<string, unknown>
  if (record['create'] !== undefined && typeof record['create'] !== 'boolean')
    return invalidRequest()
  if (record['startPoint'] !== undefined && typeof record['startPoint'] !== 'string')
    return invalidRequest()
  return {
    workspaceRoot: record['workspaceRoot'] as string,
    branch: record['branch'] as string,
    create: optionalWhen(isBoolean, record['create']),
    startPoint: optionalWhen(isString, record['startPoint']),
  }
}

function parseCreateBranch(input: unknown): WorkbenchGitCreateBranchRequest {
  if (!hasStringFields(input, ['workspaceRoot', 'branch'])) return invalidRequest()
  if (input['startPoint'] !== undefined && typeof input['startPoint'] !== 'string')
    return invalidRequest()
  return {
    workspaceRoot: input['workspaceRoot'] as string,
    branch: input['branch'] as string,
    startPoint: optionalWhen(isString, input['startPoint']),
  }
}

function parseEditBranch(input: unknown): WorkbenchGitEditBranchRequest {
  if (!hasStringFields(input, ['workspaceRoot', 'branch'])) return invalidRequest()
  const { workspaceRoot, branch, action, name } = input
  if (action === 'delete')
    return { workspaceRoot: workspaceRoot as string, branch: branch as string, action }
  if (action === 'rename' && typeof name === 'string')
    return { workspaceRoot: workspaceRoot as string, branch: branch as string, action, name }
  return invalidRequest()
}

function parseRemoteAction(input: unknown): WorkbenchGitRemoteActionRequest {
  if (!hasStringFields(input, ['workspaceRoot', 'action'])) return invalidRequest()
  const action = input['action']
  if (action !== 'fetch' && action !== 'pull' && action !== 'sync' && action !== 'upload')
    return invalidRequest()
  const record = input as Record<string, unknown>
  for (const key of ['branch', 'githubToken', 'privateKeyPath', 'operationId']) {
    if (record[key] !== undefined && typeof record[key] !== 'string') return invalidRequest()
  }
  if (record['operationId'] !== undefined && !isOperationId(record['operationId']))
    return invalidRequest()
  return {
    workspaceRoot: record['workspaceRoot'] as string,
    action,
    // 分支菜单里推送别的分支时带着它；丢了就会推成当前分支。
    branch: optionalWhen(isString, record['branch']),
    githubToken: optionalWhen(isString, record['githubToken']),
    privateKeyPath: optionalWhen(isString, record['privateKeyPath']),
    // 没带编号的操作照常跑，只是取消不了。
    operationId: optionalWhen(isString, record['operationId']),
  }
}

/** 操作编号是发起方起的，只拿来对号：不空、不太长就行。 */
function isOperationId(value: unknown): value is string {
  return isString(value) && value.length > 0 && value.length <= 128
}

function parseCancelRemoteAction(input: unknown): WorkbenchGitCancelRemoteActionRequest {
  if (!hasStringFields(input, ['operationId']) || !isOperationId(input['operationId']))
    return invalidRequest()
  return { operationId: input['operationId'] }
}

function parseStash(input: unknown): WorkbenchGitStashRequest {
  const root = parseRoot(input)
  const record = input as Record<string, unknown>
  const message = record['message']
  const includeUntracked = record['includeUntracked']
  if (message !== undefined && !isString(message)) return invalidRequest()
  if (includeUntracked !== undefined && !isBoolean(includeUntracked)) return invalidRequest()
  return { ...root, message, includeUntracked: optionalWhen(isTrue, includeUntracked) }
}

function parseStashAction(input: unknown): WorkbenchGitStashActionRequest {
  if (!hasStringFields(input, ['workspaceRoot', 'sha', 'action'])) return invalidRequest()
  const action = input['action']
  if (action !== 'apply' && action !== 'pop' && action !== 'drop') return invalidRequest()
  return {
    workspaceRoot: input['workspaceRoot'] as string,
    sha: input['sha'] as string,
    action,
  }
}

function parseOperation(input: unknown): WorkbenchGitOperationRequest {
  if (!hasStringFields(input, ['workspaceRoot', 'action'])) return invalidRequest()
  const action = input['action']
  const target = input['target']
  if (!isWorkspaceGitOperationAction(action)) return invalidRequest()
  // 开始一个操作要说对象；继续、放弃、跳过说的是进行到一半的那个，带了对象就是发错了请求。
  if (
    isWorkspaceGitOperationKind(action) ? !isString(target) || !target.trim() : target !== undefined
  )
    return invalidRequest()
  return {
    workspaceRoot: input['workspaceRoot'] as string,
    action,
    target: optionalWhen(isString, target),
  }
}

function parseRunChangesRead(input: unknown): WorkbenchChatRunChangesReadRequest {
  if (!hasStringFields(input, ['workspaceRoot', 'sessionId', 'recordId'])) return invalidRequest()
  return {
    workspaceRoot: input['workspaceRoot'] as string,
    sessionId: input['sessionId'] as string,
    recordId: input['recordId'] as string,
  }
}

function parseRunChangesDelete(input: unknown): WorkbenchChatRunChangesDeleteRequest {
  if (!hasStringFields(input, ['workspaceRoot', 'sessionId'])) return invalidRequest()
  const recordIds = input['recordIds']
  if (
    recordIds !== undefined &&
    (!Array.isArray(recordIds) || !recordIds.every((id) => typeof id === 'string'))
  )
    return invalidRequest()
  return {
    workspaceRoot: input['workspaceRoot'] as string,
    sessionId: input['sessionId'] as string,
    recordIds,
  }
}
