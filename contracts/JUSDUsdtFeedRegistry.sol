// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import "@openzeppelin/contracts/access/Ownable2Step.sol";
import "@openzeppelin/contracts/access/Ownable.sol";
import "@openzeppelin/contracts/utils/math/Math.sol";
import { Denominations } from "@chainlink/contracts/src/v0.8/Denominations.sol";

import { AggregatorV3Interface } from "./interfaces/AggregatorV3Interface.sol";

/**
 * @title JUSDUsdtFeedRegistry
 * @notice Drop-in replacement for the Chainlink Feed Registry used by AegisMintingJUSD that prices
 *         every collateral in USDT instead of USD, binding jUSD to USDT on mint and redeem.
 * @dev AegisMintingJUSD only calls `latestRoundData(asset, USD)` and `decimals(asset, USD)`. This
 *      contract answers those calls with the asset/USDT price, so the minting contract's "USD" math
 *      becomes "USDT" math without redeploying it:
 *        - USDT is pinned to exactly 1.00 (jUSD <-> USDT is 1:1)
 *        - any other asset is assetUSD / USDTUSD, read from its configured asset/USD feed
 *      Each configured asset has a [minPrice, maxPrice] band on its asset/USDT price. A price
 *      outside the band reverts, which halts mint and redeem for that asset until reviewed.
 *      `updatedAt` is the older of the two feeds' timestamps, so the minting contract's per-asset
 *      heartbeat covers both feeds.
 */
contract JUSDUsdtFeedRegistry is Ownable2Step {
  struct AssetConfig {
    AggregatorV3Interface feed; // asset/USD feed
    uint64 minPrice; // lowest accepted asset/USDT price, 8 decimals
    uint64 maxPrice; // highest accepted asset/USDT price, 8 decimals
  }

  /// @dev Decimals of every price this registry returns. AegisMintingJUSD's oracle path assumes 8.
  uint8 public constant DECIMALS = 8;
  int256 public constant ONE = int256(10 ** DECIMALS);

  /// @dev The USDT token, pinned to 1.00
  address public immutable usdt;

  /// @dev USDT/USD feed used to convert asset/USD prices into asset/USDT
  AggregatorV3Interface public usdtUsdFeed;

  mapping(address => AssetConfig) private _assets;

  event SetUsdtUsdFeed(address indexed feed);
  event SetAsset(address indexed asset, address indexed feed, uint64 minPrice, uint64 maxPrice);
  event RemoveAsset(address indexed asset);

  error ZeroAddress();
  error InvalidQuote(address quote);
  error UnsupportedAsset(address asset);
  error InvalidFeed(address feed);
  error InvalidBounds(uint64 minPrice, uint64 maxPrice);
  error InvalidFeedAnswer(address feed, int256 answer);
  error PriceOutOfBounds(address asset, int256 price, uint64 minPrice, uint64 maxPrice);
  error LengthMismatch();

  constructor(
    address _initialOwner,
    address _usdt,
    AggregatorV3Interface _usdtUsdFeed,
    address[] memory _assetList,
    AggregatorV3Interface[] memory _feeds,
    uint64[] memory _minPrices,
    uint64[] memory _maxPrices
  ) Ownable(_initialOwner) {
    if (_usdt == address(0)) revert ZeroAddress();
    if (_assetList.length != _feeds.length || _assetList.length != _minPrices.length || _assetList.length != _maxPrices.length) {
      revert LengthMismatch();
    }

    usdt = _usdt;
    _setUsdtUsdFeed(_usdtUsdFeed);
    for (uint256 i = 0; i < _assetList.length; i++) {
      _setAsset(_assetList[i], _feeds[i], _minPrices[i], _maxPrices[i]);
    }
  }

  // ---------------------------------------------------------------------------
  // FeedRegistry surface used by AegisMintingJUSD
  // ---------------------------------------------------------------------------

  /// @notice Returns the asset/USDT price with 8 decimals. `quote` must be Denominations.USD.
  function latestRoundData(
    address base,
    address quote
  ) external view returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound) {
    if (quote != Denominations.USD) revert InvalidQuote(quote);

    if (base == usdt) {
      return (0, ONE, block.timestamp, block.timestamp, 0);
    }

    AssetConfig memory cfg = _assets[base];
    if (address(cfg.feed) == address(0)) revert UnsupportedAsset(base);

    (uint80 assetRoundId, uint256 assetPrice18, uint256 assetUpdatedAt) = _readFeed(cfg.feed);
    (, uint256 usdtPrice18, uint256 usdtUpdatedAt) = _readFeed(usdtUsdFeed);

    answer = int256(Math.mulDiv(assetPrice18, uint256(ONE), usdtPrice18));
    if (answer < int256(uint256(cfg.minPrice)) || answer > int256(uint256(cfg.maxPrice))) {
      revert PriceOutOfBounds(base, answer, cfg.minPrice, cfg.maxPrice);
    }

    updatedAt = Math.min(assetUpdatedAt, usdtUpdatedAt);
    return (assetRoundId, answer, updatedAt, updatedAt, assetRoundId);
  }

  /// @notice Decimals of every price returned by latestRoundData
  function decimals(address base, address quote) external view returns (uint8) {
    if (quote != Denominations.USD) revert InvalidQuote(quote);
    if (base != usdt && address(_assets[base].feed) == address(0)) revert UnsupportedAsset(base);
    return DECIMALS;
  }

  // ---------------------------------------------------------------------------
  // Views
  // ---------------------------------------------------------------------------

  function assetConfig(address asset) external view returns (AssetConfig memory) {
    return _assets[asset];
  }

  function isSupportedAsset(address asset) external view returns (bool) {
    return asset == usdt || address(_assets[asset].feed) != address(0);
  }

  // ---------------------------------------------------------------------------
  // Admin
  // ---------------------------------------------------------------------------

  function setUsdtUsdFeed(AggregatorV3Interface feed) external onlyOwner {
    _setUsdtUsdFeed(feed);
  }

  /// @notice Adds or updates a collateral asset priced through its asset/USD feed
  /// @param minPrice lowest accepted asset/USDT price, 8 decimals (e.g. 98000000 = 0.98)
  /// @param maxPrice highest accepted asset/USDT price, 8 decimals (e.g. 102000000 = 1.02)
  function setAsset(address asset, AggregatorV3Interface feed, uint64 minPrice, uint64 maxPrice) external onlyOwner {
    _setAsset(asset, feed, minPrice, maxPrice);
  }

  function removeAsset(address asset) external onlyOwner {
    if (address(_assets[asset].feed) == address(0)) revert UnsupportedAsset(asset);
    delete _assets[asset];
    emit RemoveAsset(asset);
  }

  // ---------------------------------------------------------------------------
  // Internal
  // ---------------------------------------------------------------------------

  function _setUsdtUsdFeed(AggregatorV3Interface feed) internal {
    _validateFeed(feed);
    usdtUsdFeed = feed;
    emit SetUsdtUsdFeed(address(feed));
  }

  function _setAsset(address asset, AggregatorV3Interface feed, uint64 minPrice, uint64 maxPrice) internal {
    if (asset == address(0)) revert ZeroAddress();
    // USDT is pinned to 1.00 and cannot be repriced through a feed
    if (asset == usdt) revert InvalidFeed(address(feed));
    if (minPrice == 0 || minPrice > maxPrice) revert InvalidBounds(minPrice, maxPrice);
    _validateFeed(feed);

    _assets[asset] = AssetConfig(feed, minPrice, maxPrice);
    emit SetAsset(asset, address(feed), minPrice, maxPrice);
  }

  /// @dev Rejects zero addresses, EOAs and feeds with more than 18 decimals
  function _validateFeed(AggregatorV3Interface feed) internal view {
    if (address(feed) == address(0)) revert ZeroAddress();
    if (address(feed).code.length == 0 || feed.decimals() > 18) revert InvalidFeed(address(feed));
  }

  /// @dev Returns the feed's round id, answer normalized to 18 decimals, and updatedAt
  function _readFeed(AggregatorV3Interface feed) internal view returns (uint80 roundId, uint256 price18, uint256 updatedAt) {
    int256 answer;
    (roundId, answer, , updatedAt, ) = feed.latestRoundData();
    if (answer <= 0) revert InvalidFeedAnswer(address(feed), answer);
    price18 = uint256(answer) * 10 ** (18 - feed.decimals());
  }
}
