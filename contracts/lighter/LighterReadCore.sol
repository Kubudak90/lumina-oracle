// SPDX-License-Identifier: MIT
pragma solidity 0.8.20;

/// @title LighterReadCore
/// @notice Reads Lighter Core market info through the `READ_CORE` precompile.
/// @dev Precompile facts (docs.lighter.xyz/evm/interop/reading-core-from-evm and the devnet
/// changelog, read 2026-12-11; devnet 1.3.0):
///  - address `0x6600…0000`, called with `staticcall`; a read costs 20,000 gas plus memory;
///  - market info: input `abi.encodePacked(uint16(0x0005), uint16 marketId)` (4 bytes);
///  - since devnet 1.1.0 the output is `abi.encode(bool found, bytes data)`. When found, `data` is
///    `abi.encode(uint8 marketType, uint32 baseAssetId, uint32 quoteAssetId, uint32 takerFee,
///    uint32 makerFee, uint64 minBaseAmount, uint64 minQuoteAmount, uint32 liquidationFee,
///    uint64 indexPrice, uint64 markPrice, uint32 quoteMultiplier, int64 fundingRatePrefixSum,
///    uint64 lastFundingRoundTimestamp)` (13 words, 416 bytes; the last three since 1.2.0), so the
///    whole response is 512 bytes. When not found it is `abi.encode(false, bytes(""))` (96 bytes)
///    and the call still succeeds;
///  - `indexPrice` and `markPrice` use the market's `supported_price_decimals` (Core API
///    `orderBookDetails`) and are 0 for spot markets;
///  - a failed read (bad input, too little gas) consumes all forwarded gas, so every read forwards
///    a fixed stipend;
///  - reads see a per-block pinned Core snapshot that may lag; no price timestamp is exposed.
/// Every other response shape reverts: a layout change fails closed instead of being misread.
library LighterReadCore {
    address internal constant READ_CORE = 0x6600000000000000000000000000000000000000;
    uint16 internal constant SELECTOR_MARKET_INFO = 0x0005;
    /// @dev `abi.encode(bool, bytes)` with a 416-byte payload: head (2 words) + length + payload.
    uint256 internal constant RESPONSE_LENGTH = 512;
    /// @dev `abi.encode(false, bytes(""))`.
    uint256 internal constant NOT_FOUND_LENGTH = 96;
    uint256 internal constant MARKET_INFO_LENGTH = 416;
    uint256 internal constant DATA_OFFSET = 0x40;
    uint8 internal constant MARKET_TYPE_PERP = 0;

    struct MarketInfo {
        uint8 marketType;
        uint32 baseAssetId;
        uint32 quoteAssetId;
        uint32 takerFee;
        uint32 makerFee;
        uint64 minBaseAmount;
        uint64 minQuoteAmount;
        uint32 liquidationFee;
        uint64 indexPrice;
        uint64 markPrice;
        uint32 quoteMultiplier;
        int64 fundingRatePrefixSum;
        uint64 lastFundingRoundTimestamp; // Unix ms
    }

    error ReadCoreFailed(uint16 marketId);
    error ReadCoreBadLength(uint16 marketId, uint256 length);
    error MarketNotFound(uint16 marketId);

    /// @notice Reads market info, forwarding at most `gasStipend` gas to the precompile.
    /// @dev Reverts on a failed read, on `found == false`, and on any response that is not the
    /// documented encoding (512 bytes, payload offset 0x40, 416-byte payload). `abi.decode`
    /// additionally reverts if a word does not fit its declared type.
    function readMarket(uint16 marketId, uint256 gasStipend) internal view returns (MarketInfo memory info) {
        (bool ok, bytes memory ret) =
            READ_CORE.staticcall{gas: gasStipend}(abi.encodePacked(SELECTOR_MARKET_INFO, marketId));
        if (!ok) revert ReadCoreFailed(marketId);
        uint256 length = ret.length;
        if (length != RESPONSE_LENGTH && length != NOT_FOUND_LENGTH) revert ReadCoreBadLength(marketId, length);
        uint256 offset;
        assembly {
            offset := mload(add(ret, 0x40)) // second head word: offset of `data`
        }
        if (offset != DATA_OFFSET) revert ReadCoreBadLength(marketId, length);
        (bool found, bytes memory data) = abi.decode(ret, (bool, bytes));
        if (!found) revert MarketNotFound(marketId);
        if (length != RESPONSE_LENGTH || data.length != MARKET_INFO_LENGTH) {
            revert ReadCoreBadLength(marketId, length);
        }
        info = abi.decode(data, (MarketInfo));
    }
}
