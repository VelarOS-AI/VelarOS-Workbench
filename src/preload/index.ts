/**
 * 独立 Workbench 应用 preload：把项目枢纽与项目文件系统 IPC 面桥接为
 * `window.velarosWorkbenchProjectHub` / `window.velarosWorkbenchFs`。
 *
 * 只做通道转发，不含业务逻辑；桥面形状的单一权威是 shared/projectHub.ts 的
 * `WorkbenchProjectHubBridge` 与 shared/workbenchFs.ts 的 `WorkbenchFsBridge` 契约。
 */
import { contextBridge, ipcRenderer, type IpcRendererEvent, webUtils } from 'electron'

import { type WorkbenchProjectHubBridge, WorkbenchProjectHubChannels } from '../shared/projectHub'
import { type WorkbenchAccountBridge, WorkbenchAccountChannels } from '../shared/workbenchAccount'
import { type WorkbenchAgentBridge, WorkbenchAgentChannels } from '../shared/workbenchAgent'
import {
  type WorkbenchAgentProcessesBridge,
  WorkbenchAgentProcessesChannels,
} from '../shared/workbenchAgentProcesses'
import { type WorkbenchBrowserBridge, WorkbenchBrowserChannels } from '../shared/workbenchBrowser'
import {
  type WorkbenchConversationBridge,
  WorkbenchConversationChannels,
} from '../shared/workbenchConversation'
import {
  type WorkbenchDebuggerBridge,
  WorkbenchDebuggerChannels,
} from '../shared/workbenchDebugger'
import { type WorkbenchFsBridge, WorkbenchFsChannels } from '../shared/workbenchFs'
import { type WorkbenchGitBridge, WorkbenchGitChannels } from '../shared/workbenchGit'
import {
  type WorkbenchHistoryWindowBridge,
  WorkbenchHistoryWindowChannels,
} from '../shared/workbenchHistoryWindow'
import {
  type WorkbenchLanguageBridge,
  WorkbenchLanguageChannels,
} from '../shared/workbenchLanguage'
import {
  type WorkbenchLightWindowBridge,
  WorkbenchLightWindowChannels,
} from '../shared/workbenchLightWindow'
import { type WorkbenchMemoryBridge, WorkbenchMemoryChannels } from '../shared/workbenchMemory'
import { type WorkbenchModelBridge, WorkbenchModelChannels } from '../shared/workbenchModel'
import {
  type WorkbenchProductAnalyticsBridge,
  WorkbenchProductAnalyticsChannels,
} from '../shared/workbenchProductAnalytics'
import {
  type WorkbenchSessionPeersBridge,
  WorkbenchSessionPeersChannels,
} from '../shared/workbenchSessionPeers'
import {
  type WorkbenchSettingsWindowBridge,
  WorkbenchSettingsWindowChannels,
} from '../shared/workbenchSettingsWindow'
import {
  type WorkbenchTerminalBridge,
  WorkbenchTerminalChannels,
} from '../shared/workbenchTerminal'
import { type WorkbenchUpdateBridge, WorkbenchUpdateChannels } from '../shared/workbenchUpdate'
import { type WorkbenchWatchBridge, WorkbenchWatchChannels } from '../shared/workbenchWatch'
import {
  type WorkbenchWindowCloseBridge,
  WorkbenchWindowCloseChannels,
} from '../shared/workbenchWindowClose'
import {
  type WorkbenchWindowStateBridge,
  WorkbenchWindowStateChannels,
} from '../shared/workbenchWindowState'
import {
  type WorkbenchWorkspaceBridge,
  WorkbenchWorkspaceChannels,
} from '../shared/workbenchWorkspace'

const projectHubBridge: WorkbenchProjectHubBridge = {
  resolveRegistration: (legacyProjects) =>
    ipcRenderer.invoke(WorkbenchProjectHubChannels.resolveRegistration, legacyProjects),
  getState: () => ipcRenderer.invoke(WorkbenchProjectHubChannels.getState),
  openProjectDialog: () => ipcRenderer.invoke(WorkbenchProjectHubChannels.openProjectDialog),
  openProjectPath: (path) => ipcRenderer.invoke(WorkbenchProjectHubChannels.openProjectPath, path),
  switchProjectPath: (path) =>
    ipcRenderer.invoke(WorkbenchProjectHubChannels.switchProjectPath, path),
  openProjectDialogInNewWindow: () =>
    ipcRenderer.invoke(WorkbenchProjectHubChannels.openProjectDialogInNewWindow),
  openProjectPathInNewWindow: (path) =>
    ipcRenderer.invoke(WorkbenchProjectHubChannels.openProjectPathInNewWindow, path),
  cloneProjectInNewWindow: (remoteUrl) =>
    ipcRenderer.invoke(WorkbenchProjectHubChannels.cloneProjectInNewWindow, remoteUrl),
  openDroppedPaths: (paths) =>
    ipcRenderer.invoke(WorkbenchProjectHubChannels.openDroppedPaths, paths),
  acknowledgeFileOpen: (id) =>
    ipcRenderer.invoke(WorkbenchProjectHubChannels.acknowledgeFileOpen, id),
  getPathForFile: (file) => webUtils.getPathForFile(file),
  openSystemPath: (path) => ipcRenderer.invoke(WorkbenchProjectHubChannels.openSystemPath, path),
  revealSystemPath: (path) =>
    ipcRenderer.invoke(WorkbenchProjectHubChannels.revealSystemPath, path),
  pickNewProjectLocation: () =>
    ipcRenderer.invoke(WorkbenchProjectHubChannels.pickNewProjectLocation),
  createProject: (locationPath, name) =>
    ipcRenderer.invoke(WorkbenchProjectHubChannels.createProject, locationPath, name),
  renameProject: (path, name) =>
    ipcRenderer.invoke(WorkbenchProjectHubChannels.renameProject, path, name),
  removeRecentProject: (path) =>
    ipcRenderer.invoke(WorkbenchProjectHubChannels.removeRecentProject, path),
  returnToEntry: () => ipcRenderer.invoke(WorkbenchProjectHubChannels.returnToEntry),
  onStateChanged: (listener) => subscribe(WorkbenchProjectHubChannels.stateChanged, listener),
  onMenuCommand: (listener) => subscribe(WorkbenchProjectHubChannels.menuCommand, listener),
  setLocale: (locale) => ipcRenderer.send(WorkbenchProjectHubChannels.setLocale, locale),
}

const accountBridge: WorkbenchAccountBridge = {
  getState: () => ipcRenderer.invoke(WorkbenchAccountChannels.getState),
  ensureSignedIn: () => ipcRenderer.invoke(WorkbenchAccountChannels.ensureSignedIn),
  signIn: () => ipcRenderer.invoke(WorkbenchAccountChannels.signIn),
  signOut: () => ipcRenderer.invoke(WorkbenchAccountChannels.signOut),
  onChanged: (listener) => subscribe(WorkbenchAccountChannels.changed, listener),
  getModelPricing: () => ipcRenderer.invoke(WorkbenchAccountChannels.getModelPricing),
}

const agentBridge: WorkbenchAgentBridge = {
  onRequest: (listener) => subscribe(WorkbenchAgentChannels.request, listener),
  onCancel: (listener) => subscribe(WorkbenchAgentChannels.cancel, listener),
  onControl: (listener) => subscribe(WorkbenchAgentChannels.control, listener),
  onWorkspaceReleased: (listener) => subscribe(WorkbenchAgentChannels.workspaceReleased, listener),
  reply: (token, response) => ipcRenderer.send(WorkbenchAgentChannels.reply, token, response),
  resume: (leaseId) => ipcRenderer.send(WorkbenchAgentChannels.resume, leaseId),
  editUndone: (notice) => ipcRenderer.send(WorkbenchAgentChannels.editUndone, notice),
}
contextBridge.exposeInMainWorld('velarosWorkbenchAgent', agentBridge)

const fsBridge: WorkbenchFsBridge = {
  listDirectory: (request) => ipcRenderer.invoke(WorkbenchFsChannels.listDirectory, request),
  readFile: (request) => ipcRenderer.invoke(WorkbenchFsChannels.readFile, request),
  readImageFile: (request) => ipcRenderer.invoke(WorkbenchFsChannels.readImageFile, request),
  findExistingFiles: (request) =>
    ipcRenderer.invoke(WorkbenchFsChannels.findExistingFiles, request),
  saveFile: (request) => ipcRenderer.invoke(WorkbenchFsChannels.saveFile, request),
  // beforeunload 兜底：同步落盘，走 sendSync（main 侧 event.returnValue 信封）。
  saveFileSync: (request) => ipcRenderer.sendSync(WorkbenchFsChannels.saveFileSync, request),
  createEntry: (request) => ipcRenderer.invoke(WorkbenchFsChannels.createEntry, request),
  renameEntry: (request) => ipcRenderer.invoke(WorkbenchFsChannels.renameEntry, request),
  moveEntry: (request) => ipcRenderer.invoke(WorkbenchFsChannels.moveEntry, request),
  copyEntry: (request) => ipcRenderer.invoke(WorkbenchFsChannels.copyEntry, request),
  inspectDeleteEntry: (request) =>
    ipcRenderer.invoke(WorkbenchFsChannels.inspectDeleteEntry, request),
  deleteEntry: (request) => ipcRenderer.invoke(WorkbenchFsChannels.deleteEntry, request),
  restoreDeletedEntry: (request) =>
    ipcRenderer.invoke(WorkbenchFsChannels.restoreDeletedEntry, request),
  restoreMissingFile: (request) =>
    ipcRenderer.invoke(WorkbenchFsChannels.restoreMissingFile, request),
  listLocalHistory: (request) => ipcRenderer.invoke(WorkbenchFsChannels.listLocalHistory, request),
  listDirectoryLocalHistory: (request) =>
    ipcRenderer.invoke(WorkbenchFsChannels.listDirectoryLocalHistory, request),
  captureLocalHistoryDraft: (request) =>
    ipcRenderer.invoke(WorkbenchFsChannels.captureLocalHistoryDraft, request),
  readLocalHistorySnapshot: (request) =>
    ipcRenderer.invoke(WorkbenchFsChannels.readLocalHistorySnapshot, request),
  searchEntries: (request) => ipcRenderer.invoke(WorkbenchFsChannels.searchEntries, request),
  searchContent: (request) => ipcRenderer.invoke(WorkbenchFsChannels.searchContent, request),
  cancelSearchContent: (request) =>
    ipcRenderer.invoke(WorkbenchFsChannels.cancelSearchContent, request),
  replaceContent: (request) => ipcRenderer.invoke(WorkbenchFsChannels.replaceContent, request),
  onSearchContentProgress: (listener) =>
    subscribe(WorkbenchFsChannels.searchContentProgress, listener),
  listProjectFiles: (request) => ipcRenderer.invoke(WorkbenchFsChannels.listProjectFiles, request),
  runCommand: (request) => ipcRenderer.invoke(WorkbenchFsChannels.runCommand, request),
  onRunCommandOutput: (listener) => subscribe(WorkbenchFsChannels.runCommandOutput, listener),
}

const languageBridge: WorkbenchLanguageBridge = {
  getDefinition: (request) => ipcRenderer.invoke(WorkbenchLanguageChannels.definition, request),
  getCompletions: (request) => ipcRenderer.invoke(WorkbenchLanguageChannels.completions, request),
  resolveCompletion: (request) =>
    ipcRenderer.invoke(WorkbenchLanguageChannels.completionResolve, request),
  getDiagnostics: (request) => ipcRenderer.invoke(WorkbenchLanguageChannels.diagnostics, request),
  getProjectDiagnostics: (request) =>
    ipcRenderer.invoke(WorkbenchLanguageChannels.projectDiagnostics, request),
  getRename: (request) => ipcRenderer.invoke(WorkbenchLanguageChannels.rename, request),
  getHover: (request) => ipcRenderer.invoke(WorkbenchLanguageChannels.hover, request),
  getReferences: (request) => ipcRenderer.invoke(WorkbenchLanguageChannels.references, request),
  getSignatureHelp: (request) =>
    ipcRenderer.invoke(WorkbenchLanguageChannels.signatureHelp, request),
  getFormat: (request) => ipcRenderer.invoke(WorkbenchLanguageChannels.format, request),
  getDocumentSymbols: (request) =>
    ipcRenderer.invoke(WorkbenchLanguageChannels.documentSymbols, request),
  getWorkspaceSymbols: (request) =>
    ipcRenderer.invoke(WorkbenchLanguageChannels.workspaceSymbols, request),
  getDocumentHighlights: (request) =>
    ipcRenderer.invoke(WorkbenchLanguageChannels.documentHighlights, request),
  getInlayHints: (request) => ipcRenderer.invoke(WorkbenchLanguageChannels.inlayHints, request),
  getSemanticTokens: (request) =>
    ipcRenderer.invoke(WorkbenchLanguageChannels.semanticTokens, request),
  getCodeActions: (request) => ipcRenderer.invoke(WorkbenchLanguageChannels.codeActions, request),
  resolveCodeAction: (request) =>
    ipcRenderer.invoke(WorkbenchLanguageChannels.codeActionResolve, request),
  getOrganizeImports: (request) =>
    ipcRenderer.invoke(WorkbenchLanguageChannels.organizeImports, request),
  getFileRenameEdits: (request) =>
    ipcRenderer.invoke(WorkbenchLanguageChannels.fileRenameEdits, request),
  getCallHierarchy: (request) =>
    ipcRenderer.invoke(WorkbenchLanguageChannels.callHierarchy, request),
  requestExtension: (request) => ipcRenderer.invoke(WorkbenchLanguageChannels.extension, request),
  getInlineCompletion: (request) =>
    ipcRenderer.invoke(WorkbenchLanguageChannels.inlineCompletion, request),
}

const watchBridge: WorkbenchWatchBridge = {
  start: (request) => ipcRenderer.invoke(WorkbenchWatchChannels.start, request),
  stop: (request) => ipcRenderer.invoke(WorkbenchWatchChannels.stop, request),
  onChanged: (listener) => subscribe(WorkbenchWatchChannels.changed, listener),
  onStatus: (listener) => subscribe(WorkbenchWatchChannels.status, listener),
}

const terminalBridge: WorkbenchTerminalBridge = {
  startSession: (request) => ipcRenderer.invoke(WorkbenchTerminalChannels.start, request),
  writeInput: (request) => ipcRenderer.invoke(WorkbenchTerminalChannels.write, request),
  resizeSession: (request) => ipcRenderer.invoke(WorkbenchTerminalChannels.resize, request),
  stopSession: (request) => ipcRenderer.invoke(WorkbenchTerminalChannels.stop, request),
  readCwd: (request) => ipcRenderer.invoke(WorkbenchTerminalChannels.cwd, request),
  onOutput: (listener) => subscribe(WorkbenchTerminalChannels.output, listener),
  acknowledgeOutput: (request) => ipcRenderer.send(WorkbenchTerminalChannels.acknowledge, request),
}

const debuggerBridge: WorkbenchDebuggerBridge = {
  start: (request) => ipcRenderer.invoke(WorkbenchDebuggerChannels.start, request),
  stop: (request) => ipcRenderer.invoke(WorkbenchDebuggerChannels.stop, request),
  control: (request) => ipcRenderer.invoke(WorkbenchDebuggerChannels.control, request),
  setBreakpoints: (request) =>
    ipcRenderer.invoke(WorkbenchDebuggerChannels.setBreakpoints, request),
  setExceptionPause: (request) =>
    ipcRenderer.invoke(WorkbenchDebuggerChannels.setExceptionPause, request),
  getVariables: (request) => ipcRenderer.invoke(WorkbenchDebuggerChannels.variables, request),
  evaluate: (request) => ipcRenderer.invoke(WorkbenchDebuggerChannels.evaluate, request),
  onEvent: (listener) => subscribe(WorkbenchDebuggerChannels.event, listener),
}

const gitBridge: WorkbenchGitBridge = {
  reloadEnvironment: () => ipcRenderer.invoke(WorkbenchGitChannels.reloadEnvironment),
  onEnvironmentReloaded: (listener) =>
    subscribe(WorkbenchGitChannels.environmentReloaded, listener),
  getSummary: (request) => ipcRenderer.invoke(WorkbenchGitChannels.summary, request),
  getLineStats: (request) => ipcRenderer.invoke(WorkbenchGitChannels.lineStats, request),
  getDiff: (request) => ipcRenderer.invoke(WorkbenchGitChannels.diff, request),
  getFileAtCommit: (request) => ipcRenderer.invoke(WorkbenchGitChannels.fileAtCommit, request),
  getImage: (request) => ipcRenderer.invoke(WorkbenchGitChannels.image, request),
  getBlame: (request) => ipcRenderer.invoke(WorkbenchGitChannels.blame, request),
  getLog: (request) => ipcRenderer.invoke(WorkbenchGitChannels.log, request),
  generateCommitMessage: (request) =>
    ipcRenderer.invoke(WorkbenchGitChannels.generateCommitMessage, request),
  commit: (request) => ipcRenderer.invoke(WorkbenchGitChannels.commit, request),
  performFileAction: (request) => ipcRenderer.invoke(WorkbenchGitChannels.fileAction, request),
  performHunkAction: (request) => ipcRenderer.invoke(WorkbenchGitChannels.hunkAction, request),
  reset: (request) => ipcRenderer.invoke(WorkbenchGitChannels.reset, request),
  initialize: (request) => ipcRenderer.invoke(WorkbenchGitChannels.initialize, request),
  switchBranch: (request) => ipcRenderer.invoke(WorkbenchGitChannels.switchBranch, request),
  createBranch: (request) => ipcRenderer.invoke(WorkbenchGitChannels.createBranch, request),
  editBranch: (request) => ipcRenderer.invoke(WorkbenchGitChannels.editBranch, request),
  performRemoteAction: (request) => ipcRenderer.invoke(WorkbenchGitChannels.remoteAction, request),
  cancelRemoteAction: (request) =>
    ipcRenderer.invoke(WorkbenchGitChannels.cancelRemoteAction, request),
  listStashes: (request) => ipcRenderer.invoke(WorkbenchGitChannels.stashList, request),
  stash: (request) => ipcRenderer.invoke(WorkbenchGitChannels.stash, request),
  performStashAction: (request) => ipcRenderer.invoke(WorkbenchGitChannels.stashAction, request),
  performOperation: (request) => ipcRenderer.invoke(WorkbenchGitChannels.operation, request),
  readChatRunChanges: (request) =>
    ipcRenderer.invoke(WorkbenchGitChannels.readChatRunChanges, request),
  deleteChatRunChanges: (request) =>
    ipcRenderer.invoke(WorkbenchGitChannels.deleteChatRunChanges, request),
}

const agentProcessesBridge: WorkbenchAgentProcessesBridge = {
  list: (request) => ipcRenderer.invoke(WorkbenchAgentProcessesChannels.list, request),
  stop: (request) => ipcRenderer.invoke(WorkbenchAgentProcessesChannels.stop, request),
  input: (request) => ipcRenderer.invoke(WorkbenchAgentProcessesChannels.input, request),
  interrupt: (request) => ipcRenderer.invoke(WorkbenchAgentProcessesChannels.interrupt, request),
  onChanged: (listener) => subscribe(WorkbenchAgentProcessesChannels.changed, listener),
}

const sessionPeersBridge: WorkbenchSessionPeersBridge = {
  catalog: (request) => ipcRenderer.invoke(WorkbenchSessionPeersChannels.catalog, request),
  acknowledge: (request) => ipcRenderer.invoke(WorkbenchSessionPeersChannels.acknowledge, request),
  onEvent: (listener) => subscribe(WorkbenchSessionPeersChannels.event, listener),
}

const conversationBridge: WorkbenchConversationBridge = {
  recover: (request) => ipcRenderer.invoke(WorkbenchConversationChannels.recover, request),
  revokeAssistant: () => ipcRenderer.invoke(WorkbenchConversationChannels.revokeAssistant),
  send: (request) => ipcRenderer.invoke(WorkbenchConversationChannels.send, request),
  cancel: (request) => ipcRenderer.invoke(WorkbenchConversationChannels.cancel, request),
  guidance: (request) => ipcRenderer.invoke(WorkbenchConversationChannels.guidance, request),
  input: (request) => ipcRenderer.invoke(WorkbenchConversationChannels.input, request),
  answer: (request) => ipcRenderer.invoke(WorkbenchConversationChannels.answer, request),
  nextSuggestions: (request) =>
    ipcRenderer.invoke(WorkbenchConversationChannels.nextSuggestions, request),
  getGoal: (request) => ipcRenderer.invoke(WorkbenchConversationChannels.getGoal, request),
  updateGoal: (request) => ipcRenderer.invoke(WorkbenchConversationChannels.updateGoal, request),
  deleteSession: (request) =>
    ipcRenderer.invoke(WorkbenchConversationChannels.deleteSession, request),
  backupHistory: (request) =>
    ipcRenderer.invoke(WorkbenchConversationChannels.backupHistory, request),
  engines: (request) => ipcRenderer.invoke(WorkbenchConversationChannels.engines, request),
  onEvent: (listener) => subscribe(WorkbenchConversationChannels.event, listener),
}

const browserBridge: WorkbenchBrowserBridge = {
  getState: (request) => ipcRenderer.invoke(WorkbenchBrowserChannels.getState, request),
  attachPage: (request) => ipcRenderer.invoke(WorkbenchBrowserChannels.attachPage, request),
  detachPage: (request) => ipcRenderer.invoke(WorkbenchBrowserChannels.detachPage, request),
  navigate: (request) => ipcRenderer.invoke(WorkbenchBrowserChannels.navigate, request),
  leaveSite: (request) => ipcRenderer.invoke(WorkbenchBrowserChannels.leaveSite, request),
  onChanged: (listener) => subscribe(WorkbenchBrowserChannels.changed, listener),
}

const memoryBridge: WorkbenchMemoryBridge = {
  listEntries: (request) => ipcRenderer.invoke(WorkbenchMemoryChannels.listEntries, request),
  removeEntry: (request) => ipcRenderer.invoke(WorkbenchMemoryChannels.removeEntry, request),
}

const modelBridge: WorkbenchModelBridge = {
  readPreferences: (seed) => {
    const reply = ipcRenderer.sendSync(WorkbenchModelChannels.readPreferences, seed)
    if (reply.error) throw new Error(reply.error)
    return reply.value
  },
  updatePreferences: (before, after) => {
    const reply = ipcRenderer.sendSync(WorkbenchModelChannels.updatePreferences, before, after)
    if (reply.error) throw new Error(reply.error)
    return reply.value
  },
  onPreferencesChanged: (listener) =>
    subscribe(WorkbenchModelChannels.preferencesChanged, listener),
  revealPreferences: () => ipcRenderer.invoke(WorkbenchModelChannels.revealPreferences),
  listProviderModels: (request) =>
    ipcRenderer.invoke(WorkbenchModelChannels.listProviderModels, request),
  listManagedProviders: () => ipcRenderer.invoke(WorkbenchModelChannels.listManagedProviders),
  getApiKey: (request) => ipcRenderer.invoke(WorkbenchModelChannels.getApiKey, request),
  setApiKey: (request) => ipcRenderer.invoke(WorkbenchModelChannels.setApiKey, request),
}

const workspaceBridge: WorkbenchWorkspaceBridge = {
  invoke: (request) => ipcRenderer.invoke(WorkbenchWorkspaceChannels.invoke, request),
}

const updateBridge: WorkbenchUpdateBridge = {
  getState: () => ipcRenderer.invoke(WorkbenchUpdateChannels.getState),
  check: () => ipcRenderer.invoke(WorkbenchUpdateChannels.check),
  download: () => ipcRenderer.invoke(WorkbenchUpdateChannels.download),
  pause: () => ipcRenderer.invoke(WorkbenchUpdateChannels.pause),
  resume: () => ipcRenderer.invoke(WorkbenchUpdateChannels.resume),
  cancel: () => ipcRenderer.invoke(WorkbenchUpdateChannels.cancel),
  restart: () => ipcRenderer.invoke(WorkbenchUpdateChannels.restart),
  setAutomaticDownloads: (enabled) =>
    ipcRenderer.invoke(WorkbenchUpdateChannels.setAutomaticDownloads, enabled),
  setChannel: (channel) => ipcRenderer.invoke(WorkbenchUpdateChannels.setChannel, channel),
  onChanged: (listener) => subscribe(WorkbenchUpdateChannels.changed, listener),
}

const historyWindowBridge: WorkbenchHistoryWindowBridge = {
  open: (file) => ipcRenderer.invoke(WorkbenchHistoryWindowChannels.open, file),
  getState: () => ipcRenderer.invoke(WorkbenchHistoryWindowChannels.state),
  onChanged: (listener) => subscribe(WorkbenchHistoryWindowChannels.changed, listener),
  onOpened: (listener) => subscribe(WorkbenchHistoryWindowChannels.opened, listener),
  synchronize: (state) => ipcRenderer.invoke(WorkbenchHistoryWindowChannels.synchronize, state),
  close: () => ipcRenderer.invoke(WorkbenchHistoryWindowChannels.close),
  restore: (request) => ipcRenderer.invoke(WorkbenchHistoryWindowChannels.restore, request),
  onRestoreRequested: (listener) =>
    subscribe(WorkbenchHistoryWindowChannels.restoreRequested, listener),
  resolveRestore: (response) =>
    ipcRenderer.invoke(WorkbenchHistoryWindowChannels.restoreResolved, response),
}

const settingsWindowBridge: WorkbenchSettingsWindowBridge = {
  open: (target) => ipcRenderer.invoke(WorkbenchSettingsWindowChannels.open, target),
  ready: () => ipcRenderer.invoke(WorkbenchSettingsWindowChannels.ready),
  onNavigate: (listener) => subscribe(WorkbenchSettingsWindowChannels.navigate, listener),
  close: () => ipcRenderer.invoke(WorkbenchSettingsWindowChannels.close),
  exitProject: () => ipcRenderer.invoke(WorkbenchSettingsWindowChannels.exitProject),
  getWebSearch: () => ipcRenderer.invoke(WorkbenchSettingsWindowChannels.getWebSearch),
  getCodexFeature: () => ipcRenderer.invoke(WorkbenchSettingsWindowChannels.getCodexFeature),
  updateCodexFeature: (action) =>
    ipcRenderer.invoke(WorkbenchSettingsWindowChannels.updateCodexFeature, action),
  onCodexFeatureChanged: (listener) =>
    subscribe(WorkbenchSettingsWindowChannels.codexFeatureChanged, listener),
  getExecutionEnvironment: () =>
    ipcRenderer.invoke(WorkbenchSettingsWindowChannels.getExecutionEnvironment),
  updateExecutionEnvironment: (action) =>
    ipcRenderer.invoke(WorkbenchSettingsWindowChannels.updateExecutionEnvironment, action),
  updateWebSearch: (update) =>
    ipcRenderer.invoke(WorkbenchSettingsWindowChannels.updateWebSearch, update),
}

const windowStateBridge: WorkbenchWindowStateBridge = {
  setTheme: (theme) => ipcRenderer.invoke(WorkbenchWindowStateChannels.setTheme, theme),
  getState: () => ipcRenderer.invoke(WorkbenchWindowStateChannels.getState),
  onChanged: (listener) => subscribe(WorkbenchWindowStateChannels.changed, listener),
}

const windowCloseBridge: WorkbenchWindowCloseBridge = {
  setUnsavedChanges: (unsaved) =>
    ipcRenderer.send(WorkbenchWindowCloseChannels.setUnsavedChanges, unsaved),
  onCloseRequested: (listener) => subscribe(WorkbenchWindowCloseChannels.closeRequested, listener),
  resolveCloseRequest: (response) =>
    ipcRenderer.send(WorkbenchWindowCloseChannels.resolveCloseRequest, response),
}

const productAnalyticsBridge: WorkbenchProductAnalyticsBridge = {
  getState: () => ipcRenderer.invoke(WorkbenchProductAnalyticsChannels.getState),
  setEnabled: (enabled) =>
    ipcRenderer.invoke(WorkbenchProductAnalyticsChannels.setEnabled, enabled),
  resolveNotice: (decision) =>
    ipcRenderer.invoke(WorkbenchProductAnalyticsChannels.resolveNotice, decision),
  openDetails: () => ipcRenderer.invoke(WorkbenchProductAnalyticsChannels.openDetails),
  onChanged: (listener) => subscribe(WorkbenchProductAnalyticsChannels.changed, listener),
}

contextBridge.exposeInMainWorld('velarosWorkbenchProjectHub', projectHubBridge)
contextBridge.exposeInMainWorld('velarosWorkbenchAccount', accountBridge)
contextBridge.exposeInMainWorld('velarosWorkbenchFs', fsBridge)
contextBridge.exposeInMainWorld('velarosWorkbenchLanguage', languageBridge)
contextBridge.exposeInMainWorld('velarosWorkbenchTerminal', terminalBridge)
contextBridge.exposeInMainWorld('velarosWorkbenchDebugger', debuggerBridge)
contextBridge.exposeInMainWorld('velarosWorkbenchWatch', watchBridge)
contextBridge.exposeInMainWorld('velarosWorkbenchGit', gitBridge)
contextBridge.exposeInMainWorld('velarosWorkbenchConversation', conversationBridge)
contextBridge.exposeInMainWorld('velarosWorkbenchSessionPeers', sessionPeersBridge)
contextBridge.exposeInMainWorld('velarosWorkbenchAgentProcesses', agentProcessesBridge)
contextBridge.exposeInMainWorld('velarosWorkbenchMemory', memoryBridge)
contextBridge.exposeInMainWorld('velarosWorkbenchBrowser', browserBridge)
contextBridge.exposeInMainWorld('velarosWorkbenchModel', modelBridge)
contextBridge.exposeInMainWorld('velarosWorkbenchWorkspace', workspaceBridge)
contextBridge.exposeInMainWorld('velarosWorkbenchUpdate', updateBridge)
contextBridge.exposeInMainWorld('velarosWorkbenchSettingsWindow', settingsWindowBridge)
contextBridge.exposeInMainWorld('velarosWorkbenchHistoryWindow', historyWindowBridge)

const lightWindowBridge: WorkbenchLightWindowBridge = {
  getState: () => ipcRenderer.invoke(WorkbenchLightWindowChannels.getState),
  onStateChanged: (listener) => subscribe(WorkbenchLightWindowChannels.stateChanged, listener),
  pickFiles: () => ipcRenderer.invoke(WorkbenchLightWindowChannels.pickFiles),
  closeFiles: (ids) => ipcRenderer.invoke(WorkbenchLightWindowChannels.closeFiles, ids),
  read: (id) => ipcRenderer.invoke(WorkbenchLightWindowChannels.read, id),
  save: (request) => ipcRenderer.invoke(WorkbenchLightWindowChannels.save, request),
}
contextBridge.exposeInMainWorld('velarosWorkbenchLightWindow', lightWindowBridge)
contextBridge.exposeInMainWorld('velarosWorkbenchWindowState', windowStateBridge)
contextBridge.exposeInMainWorld('velarosWorkbenchWindowClose', windowCloseBridge)
contextBridge.exposeInMainWorld('velarosWorkbenchProductAnalytics', productAnalyticsBridge)

function subscribe<TPayload>(channel: string, listener: (payload: TPayload) => void): () => void {
  const handler = (_event: IpcRendererEvent, payload: TPayload): void => {
    listener(payload)
  }

  ipcRenderer.on(channel, handler)
  return () => {
    ipcRenderer.removeListener(channel, handler)
  }
}
