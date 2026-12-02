import { ethers, network } from 'hardhat'
import { time } from '@nomicfoundation/hardhat-network-helpers'
import { expect } from 'chai'
import { readFileSync } from 'fs'

import { OrderType, signOrderJUSD, encodeString, trustedSignerAccount, FUNDS_MANAGER_ROLE } from '../utils/helpers'
import { UsdtRegistryConfig, buildSafeTxs, registryConstructorArgs } from '../scripts/jusd/lib/jusd-usdt-feed-registry'

/**
 * Mainnet-fork rehearsal of the jUSD → USDT switch against the live AegisMintingJUSD:
 * deploys JUSDUsdtFeedRegistry from config/JUSDUsdtFeedRegistry/mainnet.json, executes the Safe
 * batch built by the deploy script as the real Safe, then mints/redeems with real USDC and USDT.
 *
 * The live trusted signer's key is unavailable, so the fork swaps AegisConfig for a test one
 * (fork-only; not part of the Safe batch).
 *
 * Run:  MAINNET_FORK_RPC_URL=<archive rpc> npx hardhat test test/34_jusd_usdt_feed_registry_fork.spec.ts
 *       (falls back to Alchemy when ALCHEMY_API_KEY is set; skipped otherwise)
 */

const RPC = process.env.MAINNET_FORK_RPC_URL || (process.env.ALCHEMY_API_KEY ? `https://eth-mainnet.g.alchemy.com/v2/${process.env.ALCHEMY_API_KEY}` : '')
const c: UsdtRegistryConfig = JSON.parse(readFileSync('config/JUSDUsdtFeedRegistry/mainnet.json', 'utf8'))

const USD = '0x0000000000000000000000000000000000000348'
const USDC = c.assets.find((a) => a.symbol === 'USDC')!
const USDC_WHALE = '0x37305B1cD40574E4C5Ce33f8e8306Be057fD7341'
const USDT_WHALE = '0xF977814e90dA44bFA03b6295A0616a897441aceC'
const FEED_ABI = ['function latestRoundData() view returns (uint80,int256,uint256,uint256,uint80)']

const MINTING_FULL_ABI = [
  'function setAegisConfigAddress(address)',
  'function setMintPaused(bool)',
  'function setRedeemPaused(bool)',
  'function mintPaused() view returns (bool)',
  'function redeemPaused() view returns (bool)',
  'function setMintLimits(uint32,uint256)',
  'function setRedeemLimits(uint32,uint256)',
  'function grantRole(bytes32,address)',
  'function assetChainlinkUSDPrice(address) view returns (uint256)',
  'function jusd() view returns (address)',
  'function mint((uint8,address,address,uint256,uint256,uint256,uint256,uint256,bytes),bytes)',
  'function requestRedeem((uint8,address,address,uint256,uint256,uint256,uint256,uint256,bytes),bytes)',
  'function approveRedeemRequest(string,uint256)',
  'event Mint(address indexed userWallet, address collateralAsset, uint256 collateralAmount, uint256 yusdAmount, uint256 fee)',
  'event ApproveRedeemRequest(string requestId, address indexed manager, address indexed userWallet, address collateralAsset, uint256 collateralAmount, uint256 yusdAmount, uint256 fee)',
]

async function impersonate(addr: string) {
  await network.provider.request({ method: 'hardhat_impersonateAccount', params: [addr] })
  await network.provider.send('hardhat_setBalance', [addr, '0x56BC75E2D63100000'])
  return ethers.getSigner(addr)
}

;(RPC ? describe : describe.skip)('JUSDUsdtFeedRegistry (mainnet fork)', function () {
  this.timeout(600000)

  let registry: any
  let minting: any
  let safe: any
  let user: any
  let safeTxs: any[]

  before(async () => {
    await network.provider.request({ method: 'hardhat_reset', params: [{ forking: { jsonRpcUrl: RPC } }] })
    ;[, user] = await ethers.getSigners()

    registry = await ethers.deployContract('JUSDUsdtFeedRegistry', registryConstructorArgs(c))
    minting = new ethers.Contract(c.mintingAddress, MINTING_FULL_ABI, ethers.provider)
    safe = await impersonate(c.owner)

    // Execute exactly what the deploy script would put in the Safe batch
    safeTxs = await buildSafeTxs(ethers.provider, c, await registry.getAddress())
    for (const tx of safeTxs) {
      await (await safe.sendTransaction({ to: tx.to, data: tx.data, value: 0 })).wait()
    }
  })

  after(async () => {
    // Leave a clean, non-forked network for the rest of the suite
    await network.provider.request({ method: 'hardhat_reset', params: [] })
  })

  it('Safe batch repoints the registry and enables USDT', async () => {
    const descriptions = safeTxs.map((t) => t.description).join('\n')
    expect(descriptions).to.contain('JUSDUsdtFeedRegistry')
    expect(descriptions).to.contain('Enable USDT')
  })

  it('reports USDT at exactly 1.00 and USDC at USDC/USD ÷ USDT/USD', async () => {
    const [, usdcUsd] = await new ethers.Contract(USDC.feed, FEED_ABI, ethers.provider).latestRoundData()
    const [, usdtUsd] = await new ethers.Contract(c.usdtUsdFeed, FEED_ABI, ethers.provider).latestRoundData()

    expect(await minting.assetChainlinkUSDPrice(c.usdt)).to.equal(10n ** 8n)
    expect(await minting.assetChainlinkUSDPrice(USDC.address)).to.equal((usdcUsd * 10n ** 8n) / usdtUsd)
    console.log(`      USDC/USD=${usdcUsd} USDT/USD=${usdtUsd} → USDC/USDT=${await registry.latestRoundData(USDC.address, USD).then((r: any) => r[1])}`)
  })

  describe('end-to-end on the live minting contract', () => {
    before(async () => {
      // Fork-only: test signer + whitelist, unpaused, no limits
      const config = await ethers.deployContract('AegisConfig', [trustedSignerAccount.address, [safe.address], safe.address])
      await (config.connect(safe) as any)['whitelistAddress(address,bool)'](user.address, true)
      const m = minting.connect(safe)
      await (await m.setAegisConfigAddress(await config.getAddress())).wait()
      await (await m.grantRole(FUNDS_MANAGER_ROLE, safe.address)).wait()
      if (await minting.mintPaused()) await (await m.setMintPaused(false)).wait()
      if (await minting.redeemPaused()) await (await m.setRedeemPaused(false)).wait()
      await (await m.setMintLimits(0, 0)).wait()
      await (await m.setRedeemLimits(0, 0)).wait()

      const usdcWhale = await impersonate(USDC_WHALE)
      const usdtWhale = await impersonate(USDT_WHALE)
      const usdc = await ethers.getContractAt('IERC20', USDC.address)
      const usdt = await ethers.getContractAt('IERC20', c.usdt)
      await (await usdc.connect(usdcWhale).transfer(user.address, 10_000n * 10n ** 6n)).wait()
      await (await usdt.connect(usdtWhale).transfer(user.address, 10_000n * 10n ** 6n)).wait()
      await (await usdc.connect(user).approve(c.mintingAddress, ethers.MaxUint256)).wait()
      // USDT requires a zero allowance before a non-zero approve; fresh account so this is fine
      await (await usdt.connect(user).approve(c.mintingAddress, ethers.MaxUint256)).wait()
    })

    async function mintOrder(asset: string, collateralAmount: bigint, quotedJUSD: bigint) {
      const order = {
        orderType: OrderType.MINT,
        userWallet: user.address,
        collateralAsset: asset,
        collateralAmount,
        yusdAmount: quotedJUSD,
        slippageAdjustedAmount: 0n,
        expiry: (await time.latest()) + 3600,
        nonce: Date.now() + Math.floor(Math.random() * 1e6),
        additionalData: encodeString(''),
      }
      return minting.connect(user).mint(Object.values(order), await signOrderJUSD(order, c.mintingAddress))
    }

    it('mints 1,000 jUSD for 1,000 USDT', async () => {
      const amount = 1000n * 10n ** 6n
      const tx = await mintOrder(c.usdt, amount, ethers.parseEther('1010'))
      await expect(tx).to.emit(minting, 'Mint').withArgs(user.address, c.usdt, amount, ethers.parseEther('1000') - (await feeOf(tx)), await feeOf(tx))
    })

    it('mints USDC at the USDC/USDT rate', async () => {
      const amount = 1000n * 10n ** 6n
      const price = await minting.assetChainlinkUSDPrice(USDC.address)
      const gross = (amount * 10n ** 12n * price) / 10n ** 8n
      const tx = await mintOrder(USDC.address, amount, ethers.parseEther('1010'))
      const fee = await feeOf(tx)
      await expect(tx).to.emit(minting, 'Mint').withArgs(user.address, USDC.address, amount, gross - fee, fee)
    })

    it('redeems jUSD for USDT 1:1', async () => {
      const jusd = await ethers.getContractAt('IERC20', await minting.jusd())
      const usdt = await ethers.getContractAt('IERC20', c.usdt)
      await (await jusd.connect(user).approve(c.mintingAddress, ethers.MaxUint256)).wait()
      // Make sure the contract holds untracked USDT to pay out
      await (await usdt.connect(await impersonate(USDT_WHALE)).transfer(c.mintingAddress, 1000n * 10n ** 6n)).wait()

      const requestId = `fork-usdt-${Date.now()}`
      const jusdAmount = ethers.parseEther('500')
      const order = {
        orderType: OrderType.REDEEM,
        userWallet: user.address,
        collateralAsset: c.usdt,
        collateralAmount: 600n * 10n ** 6n,
        yusdAmount: jusdAmount,
        slippageAdjustedAmount: 0n,
        expiry: (await time.latest()) + 3600,
        nonce: Date.now(),
        additionalData: encodeString(requestId),
      }
      await (await minting.connect(user).requestRedeem(Object.values(order), await signOrderJUSD(order, c.mintingAddress))).wait()

      const before = await usdt.balanceOf(user.address)
      const tx = await minting.connect(safe).approveRedeemRequest(requestId, order.collateralAmount)
      const receipt = await tx.wait()
      const ev = receipt.logs.map((l: any) => { try { return minting.interface.parseLog(l) } catch { return null } }).find((e: any) => e?.name === 'ApproveRedeemRequest')
      const burned: bigint = ev.args.yusdAmount // jUSD after redeem fee
      expect(ev.args.collateralAmount).to.equal(burned / 10n ** 12n)
      expect((await usdt.balanceOf(user.address)) - before).to.equal(burned / 10n ** 12n)
    })
  })

  async function feeOf(tx: any): Promise<bigint> {
    const receipt = await tx.wait()
    const ev = receipt.logs.map((l: any) => { try { return minting.interface.parseLog(l) } catch { return null } }).find((e: any) => e?.name === 'Mint')
    return ev.args.fee
  }
})
