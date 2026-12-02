import { Interface, Provider, Contract } from 'ethers'

/** Shape of config/JUSDUsdtFeedRegistry/<network>.json */
export interface UsdtRegistryConfig {
  id: string
  chainId: number
  owner: string
  mintingAddress: string
  usdt: string
  usdtUsdFeed: string
  /** Heartbeat set on AegisMintingJUSD for USDT. USDT is pinned with a fresh timestamp, so any value works. */
  usdtMintingHeartbeat: number
  assets: {
    symbol: string
    address: string
    /** asset/USD Chainlink proxy (EACAggregatorProxy), not the underlying aggregator */
    feed: string
    /** expected feed.description(), checked before deploying */
    feedDescription: string
    /** asset/USDT band, 8 decimals */
    minPrice: string
    maxPrice: string
    /** Heartbeat on AegisMintingJUSD. Must cover the older of the asset/USD and USDT/USD updates. */
    mintingHeartbeat: number
  }[]
}

export interface SafeTx {
  to: string
  value: string
  data: string
  description: string
}

export const MINTING_ABI = [
  'function setFeedRegistryAddress(address)',
  'function addSupportedAsset(address,uint32)',
  'function setChainlinkAssetHeartbeat(address,uint32)',
  'function isSupportedAsset(address) view returns (bool)',
  'function chainlinkAssetHeartbeat(address) view returns (uint32)',
  'function assetChainlinkUSDPrice(address) view returns (uint256)',
  'function aegisOracle() view returns (address)',
]

export function registryConstructorArgs(c: UsdtRegistryConfig) {
  return [
    c.owner,
    c.usdt,
    c.usdtUsdFeed,
    c.assets.map((a) => a.address),
    c.assets.map((a) => a.feed),
    c.assets.map((a) => BigInt(a.minPrice)),
    c.assets.map((a) => BigInt(a.maxPrice)),
  ]
}

/**
 * Builds the Safe batch that points AegisMintingJUSD at the registry and brings each asset's
 * support + heartbeat in line with the config. Reads current minting state so it only emits
 * transactions that change something (the setFeedRegistryAddress call is always included).
 */
export async function buildSafeTxs(provider: Provider, c: UsdtRegistryConfig, registryAddress: string): Promise<SafeTx[]> {
  const iface = new Interface(MINTING_ABI)
  const minting = new Contract(c.mintingAddress, MINTING_ABI, provider)
  const txs: SafeTx[] = []
  const call = (fn: string, args: any[], description: string) =>
    txs.push({ to: c.mintingAddress, value: '0', data: iface.encodeFunctionData(fn, args), description })

  call('setFeedRegistryAddress', [registryAddress], 'Price all collateral in USDT through JUSDUsdtFeedRegistry')

  const wanted = [
    { symbol: 'USDT', address: c.usdt, heartbeat: c.usdtMintingHeartbeat },
    ...c.assets.map((a) => ({ symbol: a.symbol, address: a.address, heartbeat: a.mintingHeartbeat })),
  ]
  for (const a of wanted) {
    if (!(await minting.isSupportedAsset(a.address))) {
      call('addSupportedAsset', [a.address, a.heartbeat], `Enable ${a.symbol} as collateral (heartbeat ${a.heartbeat}s) — DEFAULT_ADMIN_ROLE`)
    } else if (Number(await minting.chainlinkAssetHeartbeat(a.address)) !== a.heartbeat) {
      call('setChainlinkAssetHeartbeat', [a.address, a.heartbeat], `Set ${a.symbol} heartbeat to ${a.heartbeat}s so it covers both the ${a.symbol}/USD and USDT/USD feeds`)
    }
  }
  return txs
}
