import {
  accountMarketToWebsiteMarket,
  VelarOSWebsiteOrigins as VelarOSOfficialWebsiteOrigins,
  type VelarOSWebsiteMarket as VelarOSOfficialWebsiteMarket,
  type VelarOSAccountMarket,
} from '@velaros-ai/host-runtime/OfficialWebsite'
export {
  VelarOSOfficialWebsiteOrigins,
  type VelarOSOfficialWebsiteMarket,
  type VelarOSAccountMarket,
}
export { resolveVelarOSWebsiteMarket as resolveVelarOSOfficialWebsiteMarket } from '@velaros-ai/host-runtime/OfficialWebsite'
export function resolveVelarOSOfficialWebsiteOrigin(
  market: VelarOSOfficialWebsiteMarket,
  accountMarket?: VelarOSAccountMarket
): string {
  return VelarOSOfficialWebsiteOrigins[accountMarketToWebsiteMarket(accountMarket) ?? market]
}

export function resolveVelarOSOfficialWebsiteUrl(
  market: VelarOSOfficialWebsiteMarket,
  pathname: string,
  accountMarket?: VelarOSAccountMarket
): string {
  return new URL(
    pathname,
    `${resolveVelarOSOfficialWebsiteOrigin(market, accountMarket)}/`
  ).toString()
}
