import { ethers } from 'hardhat'
import { loadFixture, time } from '@nomicfoundation/hardhat-network-helpers'
import { expect } from 'chai'

import {
  OrderType,
  deployJUSDFixture,
  signOrderJUSD,
  encodeString,
  SETTINGS_MANAGER_ROLE,
  FUNDS_MANAGER_ROLE,
  USD_FEED_ADDRESS,
} from '../utils/helpers'

const ONE = 10n ** 8n
const MIN = 98_000_000n // 0.98
const MAX = 102_000_000n // 1.02
const DAY = 86400

async function deployRegistryFixture() {
  const [owner, other] = await ethers.getSigners()

  const usdt = await ethers.deployContract('TestToken', ['Tether', 'USDT', 6])
  const usdc = await ethers.deployContract('TestToken', ['USD Coin', 'USDC', 6])

  const usdtUsdFeed = await ethers.deployContract('VaultChainlinkOracleV3', ['USDT / USD', 8, [owner.address], owner.address])
  const usdcUsdFeed = await ethers.deployContract('VaultChainlinkOracleV3', ['USDC / USD', 8, [owner.address], owner.address])
  await usdtUsdFeed.updatePrice(100_050_000n) // 1.0005
  await usdcUsdFeed.updatePrice(99_980_000n) // 0.9998

  const registry = await ethers.deployContract('JUSDUsdtFeedRegistry', [
    owner.address,
    await usdt.getAddress(),
    await usdtUsdFeed.getAddress(),
    [await usdc.getAddress()],
    [await usdcUsdFeed.getAddress()],
    [MIN],
    [MAX],
  ])

  return { owner, other, usdt, usdc, usdtUsdFeed, usdcUsdFeed, registry }
}

describe('JUSDUsdtFeedRegistry', () => {
  describe('constructor', () => {
    it('stores USDT, the USDT/USD feed and initial assets', async () => {
      const { registry, usdt, usdc, usdtUsdFeed, usdcUsdFeed } = await loadFixture(deployRegistryFixture)

      expect(await registry.usdt()).to.equal(await usdt.getAddress())
      expect(await registry.usdtUsdFeed()).to.equal(await usdtUsdFeed.getAddress())
      const cfg = await registry.assetConfig(usdc)
      expect(cfg.feed).to.equal(await usdcUsdFeed.getAddress())
      expect(cfg.minPrice).to.equal(MIN)
      expect(cfg.maxPrice).to.equal(MAX)
      expect(await registry.isSupportedAsset(usdt)).to.equal(true)
      expect(await registry.isSupportedAsset(usdc)).to.equal(true)
    })

    it('reverts on length mismatch', async () => {
      const { owner, usdt, usdc, usdtUsdFeed, usdcUsdFeed } = await loadFixture(deployRegistryFixture)
      const factory = await ethers.getContractFactory('JUSDUsdtFeedRegistry')
      await expect(
        ethers.deployContract('JUSDUsdtFeedRegistry', [owner.address, usdt, usdtUsdFeed, [usdc], [usdcUsdFeed], [MIN], []]),
      ).to.be.revertedWithCustomError(factory, 'LengthMismatch')
    })

    it('reverts on zero USDT address', async () => {
      const { owner, usdtUsdFeed } = await loadFixture(deployRegistryFixture)
      const factory = await ethers.getContractFactory('JUSDUsdtFeedRegistry')
      await expect(
        ethers.deployContract('JUSDUsdtFeedRegistry', [owner.address, ethers.ZeroAddress, usdtUsdFeed, [], [], [], []]),
      ).to.be.revertedWithCustomError(factory, 'ZeroAddress')
    })
  })

  describe('#latestRoundData', () => {
    it('pins USDT to exactly 1.00 with a fresh timestamp', async () => {
      const { registry, usdt, usdtUsdFeed } = await loadFixture(deployRegistryFixture)
      await usdtUsdFeed.updatePrice(95_000_000n) // USDT/USD feed is irrelevant for USDT itself

      const [, answer, , updatedAt] = await registry.latestRoundData(usdt, USD_FEED_ADDRESS)
      expect(answer).to.equal(ONE)
      expect(updatedAt).to.equal(await time.latest())
      expect(await registry.decimals(usdt, USD_FEED_ADDRESS)).to.equal(8)
    })

    it('returns USDC/USD ÷ USDT/USD for USDC', async () => {
      const { registry, usdc } = await loadFixture(deployRegistryFixture)
      const [, answer] = await registry.latestRoundData(usdc, USD_FEED_ADDRESS)
      // 0.9998 / 1.0005 = 0.99930034...
      expect(answer).to.equal((99_980_000n * ONE) / 100_050_000n)
      expect(answer).to.equal(99_930_034n)
    })

    it('normalizes feeds with different decimals', async () => {
      const { owner, registry, usdtUsdFeed } = await loadFixture(deployRegistryFixture)
      const rlusd = await ethers.deployContract('TestToken', ['RLUSD', 'RLUSD', 18])
      const feed18 = await ethers.deployContract('VaultChainlinkOracleV3', ['RLUSD / USD', 18, [owner.address], owner.address])
      await feed18.updatePrice(ethers.parseUnits('1.0001', 18))
      await usdtUsdFeed.updatePrice(100_000_000n)

      await registry.setAsset(rlusd, feed18, MIN, MAX)
      const [, answer] = await registry.latestRoundData(rlusd, USD_FEED_ADDRESS)
      expect(answer).to.equal(100_010_000n)
    })

    it('reports the older of the two feed timestamps', async () => {
      const { registry, usdc, usdtUsdFeed, usdcUsdFeed } = await loadFixture(deployRegistryFixture)
      const usdtTs = (await usdtUsdFeed.latestRoundData())[3]
      await time.increase(3600)
      await usdcUsdFeed.updatePrice(99_990_000n)

      const [, , startedAt, updatedAt] = await registry.latestRoundData(usdc, USD_FEED_ADDRESS)
      expect(updatedAt).to.equal(usdtTs)
      expect(startedAt).to.equal(usdtTs)
    })

    it('reverts for an unsupported asset', async () => {
      const { registry, other } = await loadFixture(deployRegistryFixture)
      await expect(registry.latestRoundData(other.address, USD_FEED_ADDRESS)).to.be.revertedWithCustomError(registry, 'UnsupportedAsset')
      await expect(registry.decimals(other.address, USD_FEED_ADDRESS)).to.be.revertedWithCustomError(registry, 'UnsupportedAsset')
    })

    it('reverts for a quote other than USD', async () => {
      const { registry, usdc, usdt } = await loadFixture(deployRegistryFixture)
      await expect(registry.latestRoundData(usdc, usdt)).to.be.revertedWithCustomError(registry, 'InvalidQuote')
      await expect(registry.decimals(usdc, usdt)).to.be.revertedWithCustomError(registry, 'InvalidQuote')
    })

    it('reverts when the price leaves the band', async () => {
      const { registry, usdc, usdtUsdFeed, usdcUsdFeed } = await loadFixture(deployRegistryFixture)

      await usdtUsdFeed.updatePrice(ONE)
      await usdcUsdFeed.updatePrice(MAX + 1n)
      await expect(registry.latestRoundData(usdc, USD_FEED_ADDRESS)).to.be.revertedWithCustomError(registry, 'PriceOutOfBounds')

      await usdcUsdFeed.updatePrice(MIN - 1n)
      await expect(registry.latestRoundData(usdc, USD_FEED_ADDRESS)).to.be.revertedWithCustomError(registry, 'PriceOutOfBounds')

      // A USDT depeg pushes USDC/USDT above the band even when USDC/USD is fine
      await usdcUsdFeed.updatePrice(ONE)
      await usdtUsdFeed.updatePrice(97_000_000n)
      await expect(registry.latestRoundData(usdc, USD_FEED_ADDRESS)).to.be.revertedWithCustomError(registry, 'PriceOutOfBounds')

      // Edges are inclusive
      await usdtUsdFeed.updatePrice(ONE)
      await usdcUsdFeed.updatePrice(MAX)
      expect((await registry.latestRoundData(usdc, USD_FEED_ADDRESS))[1]).to.equal(MAX)
      await usdcUsdFeed.updatePrice(MIN)
      expect((await registry.latestRoundData(usdc, USD_FEED_ADDRESS))[1]).to.equal(MIN)
    })

    it('reverts on a non-positive feed answer', async () => {
      const { owner, registry, usdc } = await loadFixture(deployRegistryFixture)
      // AegisChainlinkOracleV3 accepts any answer (VaultChainlinkOracleV3 rejects <= 0 itself)
      const usdcFeed = await ethers.deployContract('AegisChainlinkOracleV3', [[owner.address], owner.address])
      const usdtFeed = await ethers.deployContract('AegisChainlinkOracleV3', [[owner.address], owner.address])
      await usdcFeed.updatePrice(ONE)
      await usdtFeed.updatePrice(ONE)
      await registry.setAsset(usdc, usdcFeed, MIN, MAX)
      await registry.setUsdtUsdFeed(usdtFeed)

      await usdcFeed.updatePrice(0)
      await expect(registry.latestRoundData(usdc, USD_FEED_ADDRESS)).to.be.revertedWithCustomError(registry, 'InvalidFeedAnswer')
      await usdcFeed.updatePrice(ONE)
      await usdtFeed.updatePrice(-1)
      await expect(registry.latestRoundData(usdc, USD_FEED_ADDRESS)).to.be.revertedWithCustomError(registry, 'InvalidFeedAnswer')
    })
  })

  describe('admin', () => {
    it('setAsset adds and updates an asset', async () => {
      const { registry, owner, usdcUsdFeed } = await loadFixture(deployRegistryFixture)
      const rlusd = await ethers.deployContract('TestToken', ['RLUSD', 'RLUSD', 18])

      await expect(registry.setAsset(rlusd, usdcUsdFeed, MIN, MAX)).to.emit(registry, 'SetAsset').withArgs(await rlusd.getAddress(), await usdcUsdFeed.getAddress(), MIN, MAX)
      expect(await registry.isSupportedAsset(rlusd)).to.equal(true)

      await registry.connect(owner).setAsset(rlusd, usdcUsdFeed, 99_000_000n, 101_000_000n)
      const cfg = await registry.assetConfig(rlusd)
      expect(cfg.minPrice).to.equal(99_000_000n)
      expect(cfg.maxPrice).to.equal(101_000_000n)
    })

    it('setAsset validates input', async () => {
      const { registry, usdt, usdc, other, usdcUsdFeed } = await loadFixture(deployRegistryFixture)
      await expect(registry.setAsset(ethers.ZeroAddress, usdcUsdFeed, MIN, MAX)).to.be.revertedWithCustomError(registry, 'ZeroAddress')
      await expect(registry.setAsset(usdt, usdcUsdFeed, MIN, MAX)).to.be.revertedWithCustomError(registry, 'InvalidFeed')
      await expect(registry.setAsset(usdc, usdcUsdFeed, 0, MAX)).to.be.revertedWithCustomError(registry, 'InvalidBounds')
      await expect(registry.setAsset(usdc, usdcUsdFeed, MAX, MIN)).to.be.revertedWithCustomError(registry, 'InvalidBounds')
      await expect(registry.setAsset(usdc, ethers.ZeroAddress, MIN, MAX)).to.be.revertedWithCustomError(registry, 'ZeroAddress')
      await expect(registry.setAsset(usdc, other.address, MIN, MAX)).to.be.revertedWithCustomError(registry, 'InvalidFeed')
    })

    it('removeAsset disables an asset', async () => {
      const { registry, usdc } = await loadFixture(deployRegistryFixture)
      await expect(registry.removeAsset(usdc)).to.emit(registry, 'RemoveAsset').withArgs(await usdc.getAddress())
      expect(await registry.isSupportedAsset(usdc)).to.equal(false)
      await expect(registry.latestRoundData(usdc, USD_FEED_ADDRESS)).to.be.revertedWithCustomError(registry, 'UnsupportedAsset')
      await expect(registry.removeAsset(usdc)).to.be.revertedWithCustomError(registry, 'UnsupportedAsset')
    })

    it('setUsdtUsdFeed replaces the USDT/USD feed', async () => {
      const { registry, owner, other } = await loadFixture(deployRegistryFixture)
      const feed = await ethers.deployContract('VaultChainlinkOracleV3', ['USDT / USD', 8, [owner.address], owner.address])
      await expect(registry.setUsdtUsdFeed(feed)).to.emit(registry, 'SetUsdtUsdFeed').withArgs(await feed.getAddress())
      await expect(registry.setUsdtUsdFeed(other.address)).to.be.revertedWithCustomError(registry, 'InvalidFeed')
    })

    it('only the owner can configure', async () => {
      const { registry, other, usdc, usdcUsdFeed } = await loadFixture(deployRegistryFixture)
      await expect(registry.connect(other).setAsset(usdc, usdcUsdFeed, MIN, MAX)).to.be.revertedWithCustomError(registry, 'OwnableUnauthorizedAccount')
      await expect(registry.connect(other).removeAsset(usdc)).to.be.revertedWithCustomError(registry, 'OwnableUnauthorizedAccount')
      await expect(registry.connect(other).setUsdtUsdFeed(usdcUsdFeed)).to.be.revertedWithCustomError(registry, 'OwnableUnauthorizedAccount')
    })
  })

  describe('with AegisMintingJUSD', () => {
    async function deployMintingWithRegistryFixture() {
      const base = await deployJUSDFixture()
      const reg = await deployRegistryFixture()
      const { aegisMintingJUSDContract: minting, aegisConfig } = base
      const [owner, sender] = await ethers.getSigners()

      await minting.grantRole(SETTINGS_MANAGER_ROLE, owner)
      await minting.grantRole(FUNDS_MANAGER_ROLE, owner)
      await minting.addSupportedAsset(reg.usdt, DAY)
      await minting.addSupportedAsset(reg.usdc, DAY)
      await minting.setFeedRegistryAddress(reg.registry)
      await aegisConfig['whitelistAddress(address,bool)'](sender, true)

      return { ...base, ...reg, minting, sender }
    }

    async function mint(f: any, asset: any, collateralAmount: bigint, quotedJUSD: bigint) {
      const mintingAddress = await f.minting.getAddress()
      await asset.mint(f.sender.address, collateralAmount)
      await asset.connect(f.sender).approve(mintingAddress, collateralAmount)
      const order = {
        orderType: OrderType.MINT,
        userWallet: f.sender.address,
        collateralAsset: await asset.getAddress(),
        collateralAmount,
        yusdAmount: quotedJUSD,
        slippageAdjustedAmount: 0n,
        expiry: (await time.latest()) + 10000,
        nonce: Date.now() + Math.floor(Math.random() * 1e6),
        additionalData: encodeString(''),
      }
      return f.minting.connect(f.sender).mint(order, await signOrderJUSD(order, mintingAddress))
    }

    async function redeem(f: any, asset: any, jusdAmount: bigint, maxCollateral: bigint, requestId: string) {
      const mintingAddress = await f.minting.getAddress()
      await f.jusdContract.setMinter(f.owner)
      await f.jusdContract.mint(f.sender, jusdAmount)
      await f.jusdContract.setMinter(mintingAddress)
      await f.jusdContract.connect(f.sender).approve(mintingAddress, jusdAmount)
      await asset.mint(mintingAddress, maxCollateral) // untracked funds available for redemption

      const order = {
        orderType: OrderType.REDEEM,
        userWallet: f.sender.address,
        collateralAsset: await asset.getAddress(),
        collateralAmount: maxCollateral,
        yusdAmount: jusdAmount,
        slippageAdjustedAmount: 0n,
        expiry: (await time.latest()) + 10000,
        nonce: Date.now(),
        additionalData: encodeString(requestId),
      }
      await f.minting.connect(f.sender).requestRedeem(order, await signOrderJUSD(order, mintingAddress))
      return f.minting.approveRedeemRequest(requestId, maxCollateral)
    }

    it('mints jUSD 1:1 for USDT regardless of the USDT/USD price', async () => {
      const f = await loadFixture(deployMintingWithRegistryFixture)
      await f.usdtUsdFeed.updatePrice(99_000_000n) // USDT at 0.99 USD

      // Quote generously; the on-chain min() must cap at 1:1
      await expect(mint(f, f.usdt, 1000n * 10n ** 6n, ethers.parseEther('1010')))
        .to.emit(f.minting, 'Mint')
        .withArgs(f.sender.address, await f.usdt.getAddress(), 1000n * 10n ** 6n, ethers.parseEther('1000'), 0)
    })

    it('mints jUSD at the USDC/USDT rate for USDC', async () => {
      const f = await loadFixture(deployMintingWithRegistryFixture)
      // 1000 USDC × 0.99930034 = 999.30034 jUSD
      await expect(mint(f, f.usdc, 1000n * 10n ** 6n, ethers.parseEther('1010')))
        .to.emit(f.minting, 'Mint')
        .withArgs(f.sender.address, await f.usdc.getAddress(), 1000n * 10n ** 6n, ethers.parseEther('999.30034'), 0)
    })

    it('redeems jUSD 1:1 for USDT', async () => {
      const f = await loadFixture(deployMintingWithRegistryFixture)
      await f.usdtUsdFeed.updatePrice(101_000_000n)

      await expect(redeem(f, f.usdt, ethers.parseEther('1000'), 1010n * 10n ** 6n, 'usdt-1'))
        .to.emit(f.minting, 'ApproveRedeemRequest')
        .withArgs('usdt-1', f.owner.address, f.sender.address, await f.usdt.getAddress(), 1000n * 10n ** 6n, ethers.parseEther('1000'), 0)
    })

    it('redeems jUSD for USDC at the USDC/USDT rate', async () => {
      const f = await loadFixture(deployMintingWithRegistryFixture)
      // 1000 jUSD / 0.99930034 = 1000.700149... USDC, floored to 6 decimals
      const expected = (ethers.parseEther('1000') * ONE) / (99_930_034n * 10n ** 12n)
      expect(expected).to.equal(1_000_700_149n)

      await expect(redeem(f, f.usdc, ethers.parseEther('1000'), 1010n * 10n ** 6n, 'usdc-1'))
        .to.emit(f.minting, 'ApproveRedeemRequest')
        .withArgs('usdc-1', f.owner.address, f.sender.address, await f.usdc.getAddress(), expected, ethers.parseEther('1000'), 0)
    })

    it('blocks USDC mint when the USDT/USD feed is stale', async () => {
      const f = await loadFixture(deployMintingWithRegistryFixture)
      await time.increase(DAY + 1)
      await f.usdcUsdFeed.updatePrice(99_980_000n) // USDC fresh, USDT stale

      await expect(mint(f, f.usdc, 10n ** 6n, ethers.parseEther('1'))).to.be.revertedWith('Stale price')
      // USDT itself is unaffected
      await expect(mint(f, f.usdt, 10n ** 6n, ethers.parseEther('1'))).to.not.be.reverted
    })

    it('blocks USDC mint when USDC/USDT leaves the band', async () => {
      const f = await loadFixture(deployMintingWithRegistryFixture)
      await f.usdtUsdFeed.updatePrice(95_000_000n) // USDT depeg → USDC/USDT ≈ 1.052

      await expect(mint(f, f.usdc, 10n ** 6n, ethers.parseEther('1'))).to.be.revertedWithCustomError(f.registry, 'PriceOutOfBounds')
    })

    it('exposes the asset/USDT price through assetChainlinkUSDPrice', async () => {
      const f = await loadFixture(deployMintingWithRegistryFixture)
      expect(await f.minting.assetChainlinkUSDPrice(f.usdt)).to.equal(ONE)
      expect(await f.minting.assetChainlinkUSDPrice(f.usdc)).to.equal(99_930_034n)
    })
  })
})
