/** 独立 Workbench 应用渲染进程入口：装配共享 UI、独立宿主端口与产品壳。 */
// 全局样式表必须先于一切应用模块求值，产品样式才排在共享原语之后（见 globalStyles.ts）。
import './styles/globalStyles'

import { lazy, Suspense } from 'react'
import ReactDOM from 'react-dom/client'
import { WorkbenchRuntimeProvider } from '@renderer/composition/WorkbenchRuntimeProvider'
import { registerWorkbenchEditorLanguage } from '@renderer/models/editor/workbenchEditorLanguageContributions'

import { VelarWorkbenchLanguageService } from '@shared/contributions/velar/service'
import { WorkbenchHistoryWindowQuery } from '@shared/workbenchHistoryWindow'
import { registerWorkbenchLanguageService } from '@shared/workbenchLanguageServices'
import { WorkbenchLightWindowQuery } from '@shared/workbenchLightWindow'
import { WorkbenchSettingsWindowQuery } from '@shared/workbenchSettingsWindow'

import { StandaloneWorkbenchApp } from './app/StandaloneWorkbenchApp'
import { WorkbenchWindowChrome } from './components/chrome/WorkbenchWindowChrome'
import { installStandaloneWorkbenchHost } from './host/standaloneWorkbenchHost'
import { VelarWorkbenchEditorLanguage } from './models/editor/velarEditor'

registerWorkbenchEditorLanguage(VelarWorkbenchEditorLanguage)
registerWorkbenchLanguageService(VelarWorkbenchLanguageService)

const workbenchRuntime = installStandaloneWorkbenchHost()

const rootElement = document.querySelector('#root')

if (!rootElement) {
  throw new Error('Missing standalone Workbench root element')
}

const SettingsWindow = lazy(async () => ({
  default: (await import('./app/StandaloneWorkbenchSettingsWindow'))
    .StandaloneWorkbenchSettingsWindow,
}))
const isSettingsWindow =
  new URLSearchParams(window.location.search).get('view') === WorkbenchSettingsWindowQuery

const HistoryWindow = lazy(async () => ({
  default: (await import('./app/StandaloneWorkbenchHistoryWindow'))
    .StandaloneWorkbenchHistoryWindow,
}))
const isHistoryWindow =
  new URLSearchParams(window.location.search).get('view') === WorkbenchHistoryWindowQuery

const LightWindow = lazy(async () => ({
  default: (await import('./app/StandaloneWorkbenchLightWindow')).StandaloneWorkbenchLightWindow,
}))
const isLightWindow =
  new URLSearchParams(window.location.search).get('view') === WorkbenchLightWindowQuery

ReactDOM.createRoot(rootElement).render(
  <WorkbenchRuntimeProvider runtime={workbenchRuntime}>
    <WorkbenchWindowChrome>
      {isLightWindow ? (
        <Suspense fallback={null}>
          <LightWindow />
        </Suspense>
      ) : isHistoryWindow ? (
        <Suspense fallback={null}>
          <HistoryWindow />
        </Suspense>
      ) : isSettingsWindow ? (
        <Suspense fallback={null}>
          <SettingsWindow />
        </Suspense>
      ) : (
        <StandaloneWorkbenchApp />
      )}
    </WorkbenchWindowChrome>
  </WorkbenchRuntimeProvider>
)
