import * as engine from '@velaros-ai/engineering/guard'
import { hostBoundaryPlugin } from '@velaros-ai/engineering/archGuard'
const forbiddenSpecifiers = [
  /^@velaros-ai\/velaros\/(?:browser|web|sessions|project|images|office|computer|skills|sandbox|features|act\/bridge)(?:\/|$)/,
  /^@velaros-ai\/(?:core|model|agent|kernel|context|script)(?:\/|$)/,
  /^apps\/desktop(?:\/|$)/,
  /^@(?:components|hooks|runtime)\//,
  /^@velaros-ai\/workbench(?:\/|$)/,
  /^@workbench-velar(?:\/|$)/,
  /VelarOS-Desktop/,
  /^@velaros-ai\/velaros\/core\/constants\/(?:storage|toolMetadataCatalog|workbenchViewport|workspaceSpaces|workspaceVisibility)$/,
  /^@velaros-ai\/velaros\/core\/utils\/(?:CommandExecutionPolicy|PathContainmentHelper|PlatformCompatibilityHelper|messageFileChanges)$/,
  /^@velaros-ai\/(?:browser|development|project|system|system-tools)(?:\/|$)/,
  /^@anthropic-ai\/claude-agent-sdk(?:\/|$)/,
]
const forbiddenCoreContractPattern =
  /\b(?:Workbench\w+|SystemWorkspace\w+|BrowserElementSelection|AgentProviderRuntimeConfig|AuxiliaryModel\w+|ListProviderModelsRequest|ProviderModelCatalog)\b/u

export default engine.defineConfig({
  plugins: [
    hostBoundaryPlugin(engine, {
      forbiddenSpecifiers,
      forbiddenCoreContractPattern,
      forbidForwarding: true,
      main: { noKernelFacade: true, noSafeStorage: true },
    }),
  ],
  files: { roots: ['src'], extensions: ['.ts', '.tsx'] },
})
