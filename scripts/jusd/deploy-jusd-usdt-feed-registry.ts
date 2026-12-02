import { ethers, network, run } from 'hardhat'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs'
import { dirname, resolve } from 'path'

import { UsdtRegistryConfig, MINTING_ABI, buildSafeTxs, registryConstructorArgs } from './lib/jusd-usdt-feed-registry'

/**
 * Deploys JUSDUsdtFeedRegistry, which binds jUSD to USDT on AegisMintingJUSD: USDT is priced at
 * exactly 1.00 and every other collateral at assetUSD / USDTUSD. Nothing is changed on the minting
 * contract here. The script writes a Safe batch that points the minting contract at the new registry.
 *
 * Steps (idempotent; rerun to resume):
 *   1. sanity-check config: chain, owner is a contract, feeds have the expected description
 *   2. deploy the registry (owner = Safe from config) and save a deployment record
 *   3. preflight: print the old (USD) vs new (USDT) price for every asset
 *   4. verify on Etherscan
 *   5. write the Safe batch JSON (setFeedRegistryAddress + asset support/heartbeats)
 *
 * Config:  config/JUSDUsdtFeedRegistry/<network>.json   (override with JUSD_USDT_REGISTRY_CONFIG)
 * Record:  deployments/<network>/JUSDUsdtFeedRegistry.<id>.json
 * Safe tx: scripts/jusd/multisig-set-jusd-usdt-feed-registry.json  (override with JUSD_USDT_REGISTRY_SAFE_TX)
 *
 * Run:  npx hardhat run scripts/jusd/deploy-jusd-usdt-feed-registry.ts --network mainnet
 */

const configPath = resolve(process.env.JUSD_USDT_REGISTRY_CONFIG || `config/JUSDUsdtFeedRegistry/${network.name}.json`)
const c: UsdtRegistryConfig = JSON.parse(readFileSync(configPath, 'utf8'))
const recordPath = resolve(`deployments/${network.name}/JUSDUsdtFeedRegistry.${c.id}.json`)
const safeTxPath = resolve(process.env.JUSD_USDT_REGISTRY_SAFE_TX || 'scripts/jusd/multisig-set-jusd-usdt-feed-registry.json')

const VERIFY_CONTRACT = 'contracts/JUSDUsdtFeedRegistry.sol:JUSDUsdtFeedRegistry'
const USD = '0x0000000000000000000000000000000000000348'
const FEED_ABI = [
  'function description() view returns (string)',
  'function decimals() view returns (uint8)',
  'function latestRoundData() view returns (uint80,int256,uint256,uint256,uint80)',
]

function loadRecord(): any {
  return existsSync(recordPath)
    ? JSON.parse(readFileSync(recordPath, 'utf8'))
    : { version: 1, chainId: c.chainId, config: c, contracts: {} }
}
function saveRecord(r: any) {
  mkdirSync(dirname(recordPath), { recursive: true })
  writeFileSync(recordPath, JSON.stringify(r, null, 2) + '\n')
}
const fmt = (v: bigint, d = 8) => ethers.formatUnits(v, d)

async function checkFeed(address: string, expected: string) {
  if ((await ethers.provider.getCode(address)) === '0x') throw new Error(`feed ${address} has no code`)
  const feed = new ethers.Contract(address, FEED_ABI, ethers.provider)
  const description: string = await feed.description()
  if (description !== expected) throw new Error(`feed ${address}: description "${description}", expected "${expected}"`)
  const [, answer, , updatedAt] = await feed.latestRoundData()
  const decimals = Number(await feed.decimals())
  const ageH = ((Date.now() / 1000 - Number(updatedAt)) / 3600).toFixed(1)
  console.log(`  ${description.padEnd(12)} ${address}  ${fmt(answer, decimals)}  (${ageH}h old)`)
}

async function main() {
  const chain = Number((await ethers.provider.getNetwork()).chainId)
  const isLocalFork = network.name === 'localhost' || network.name === 'hardhat'
  if (chain !== c.chainId) {
    if (!isLocalFork) throw new Error(`Expected chain ${c.chainId}, got ${chain}`)
    console.log(`⚠️  local fork (chain ${chain}) — dry run against ${c.chainId} config`)
  }

  const [deployer] = await ethers.getSigners()
  if (!deployer) throw new Error('Missing deployer — set PRIVATE_KEY in .env')
  console.log(`deployer: ${deployer.address}`)
  console.log(`config:   ${configPath}`)

  // ---- 1. Sanity checks ----
  if ((await ethers.provider.getCode(c.owner)) === '0x') throw new Error(`owner ${c.owner} is not a contract (expected the Safe)`)
  if ((await ethers.provider.getCode(c.mintingAddress)) === '0x') throw new Error(`minting ${c.mintingAddress} has no code`)
  console.log('feeds:')
  await checkFeed(c.usdtUsdFeed, 'USDT / USD')
  for (const a of c.assets) await checkFeed(a.feed, a.feedDescription)

  const record = loadRecord()
  if (JSON.stringify(record.config) !== JSON.stringify(c)) {
    throw new Error('Config differs from the saved deployment record — revert the config or bump "id" for a fresh deployment')
  }

  // ---- 2. Deploy ----
  const args = registryConstructorArgs(c)
  let registry: any
  if (record.contracts.registry && (await ethers.provider.getCode(record.contracts.registry.address)) !== '0x') {
    registry = await ethers.getContractAt('JUSDUsdtFeedRegistry', record.contracts.registry.address)
    console.log(`reusing registry: ${record.contracts.registry.address}`)
  } else {
    registry = await ethers.deployContract('JUSDUsdtFeedRegistry', args)
    console.log(`submitted registry: ${registry.deploymentTransaction()?.hash}`)
    await registry.waitForDeployment()
    record.contracts.registry = {
      address: await registry.getAddress(),
      contract: 'JUSDUsdtFeedRegistry',
      args: args.map((a: any) => (Array.isArray(a) ? a.map(String) : String(a))),
      transactionHash: registry.deploymentTransaction()?.hash,
    }
    saveRecord(record)
    console.log(`registry: ${record.contracts.registry.address}`)
  }
  const registryAddress: string = await registry.getAddress()

  // ---- 3. Preflight: old (current registry, USD) vs new (USDT) prices ----
  const minting = new ethers.Contract(c.mintingAddress, MINTING_ABI, ethers.provider)
  console.log('prices on AegisMintingJUSD (current → after switch):')
  for (const a of [{ symbol: 'USDT', address: c.usdt }, ...c.assets]) {
    const [, next] = await registry.latestRoundData(a.address, USD)
    let current = 'not supported'
    if (await minting.isSupportedAsset(a.address)) {
      current = await minting.assetChainlinkUSDPrice(a.address).then((p: bigint) => fmt(p)).catch((e: any) => `reverts (${e.shortMessage || e.message})`)
    }
    console.log(`  ${a.symbol.padEnd(6)} ${current} USD → ${fmt(next)} USDT`)
  }
  const oracle = await minting.aegisOracle()
  if (oracle !== ethers.ZeroAddress) {
    const price = await new ethers.Contract(oracle, ['function jusdUSDPrice() view returns (int256)'], ethers.provider).jusdUSDPrice()
    console.log(`aegisOracle ${oracle} jusdUSDPrice=${price}${price > 0n ? '  ⚠️ non-zero: it caps redemptions in USD terms — set it to 1e8 or zero it' : ' (disabled)'}`)
  }

  // ---- 4. Verify ----
  if (network.name !== 'hardhat' && network.name !== 'localhost' && !record.contracts.registry.verified) {
    try {
      await run('verify:verify', { address: registryAddress, contract: VERIFY_CONTRACT, constructorArguments: args })
      record.contracts.registry.verified = true
      saveRecord(record)
    } catch (e: any) {
      if (/already verified/i.test(e.message)) {
        record.contracts.registry.verified = true
        saveRecord(record)
      } else {
        console.log(`verification failed (rerun to retry): ${e.message}`)
      }
    }
  }

  // ---- 5. Safe batch ----
  const transactions = await buildSafeTxs(ethers.provider, c, registryAddress)
  const batch = {
    version: '1.0',
    chainId: c.chainId,
    meta: {
      name: 'Bind jUSD to USDT: switch AegisMintingJUSD to JUSDUsdtFeedRegistry',
      createdFromSafeAddress: c.owner,
    },
    transactions,
  }
  writeFileSync(safeTxPath, JSON.stringify(batch, null, 2) + '\n')
  console.log(`Safe batch (${transactions.length} txs) → ${safeTxPath}`)
  for (const t of transactions) console.log(`  - ${t.description}`)
}

main().catch((e) => {
  console.error(e)
  process.exitCode = 1
})
