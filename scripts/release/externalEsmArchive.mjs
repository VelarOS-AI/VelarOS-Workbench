// 用途：按产品的外部包清单与 Office 介质策略校验 ASAR。
import { assertExternalEsmArchive as verify } from '@velaros-ai/host-build/archive'
export function assertExternalEsmArchive(input) {
  return verify(input, {
    manifestPath: 'scripts/release/mainExternalEsmPlatformPackages.json',
    archivedOffice: false,
  })
}
