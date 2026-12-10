// SPDX-License-Identifier: MIT
pragma solidity 0.8.20;

/// @title LighterReadCore
/// @notice Reads Lighter Core market info through the `READ_CORE` precompile.
/// @dev Precompile facts (docs.lighter.xyz/evm/interop/reading-core-from-evm, 2026-12-11, Devnet 1.3.0):
///  - address `0x6600…0000`, called with `staticcall`; `eth_getCode` at the address is empty, so on
///    a chain without the precompile a `staticcall` succeeds with empty return data;
///  - market info: input `abi.encodePacked(uint16(0x0005), uint16 marketId)` (4 bytes), output
///    wrapped as `abi.encode(bool found, bytes data)`:
///    - market exists: `abi.encode(true, abi.encode(uint8 marketType, uint32 baseAssetId,
///      uint32 quoteAssetId, uint32 takerFee, uint32 makerFee, uint64 minBaseAmount,
///      uint64 minQuoteAmount, uint32 liquidationFee, uint64 indexPrice, uint64 markPrice,
///      uint32 quoteMultiplier, int64 fundingRatePrefixSum, uint64 lastFundingRoundTimestamp))`
///      (`data` is 416 bytes / 13 words; the full envelope is 512 bytes);
///    - market does not exist: `abi.encode(false, bytes(""))` (96 bytes; the call succeeds and
///      costs the flat 20,000 gas, it does not consume the forwarded gas);
///  - `fundingRatePrefixSum` is signed; `lastFundingRoundTimestamp` is Unix milliseconds of the
///    latest hourly funding round as of the parent Core block (not a price timestamp); for spot
///    markets `indexPrice`, `markPrice` and the last three fields are 0;
///  - the precompile charges 20,000 gas per call; a read fails (`staticcall` returns false, consumes
///    all forwarded gas, no return data) only for an unsupported selector, malformed input, or fewer
///    than 20,000 gas forwarded, so every read forwards a fixed stipend;
///  - reads see a per-block pinned Core snapshot that may lag; no price timestamp is exposed.
library LighterReadCore {
    address internal constant READ_CORE = 0x6600000000000000000000000000000000000000;
    uint16 internal constant SELECTOR_MARKET_INFO = 0x0005;
    /// @dev Smallest valid `abi.encode(bool, bytes)` envelope (bool + offset + length = 3 words).
    uint256 internal constant MIN_ENVELOPE_LENGTH = 96;
    /// @dev Expected decoded `data` length for 13 ABI-encoded `MarketInfo` fields (13 × 32 bytes).
    uint256 internal constant MARKET_INFO_PAYLOAD_LENGTH = 416;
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
        uint64 lastFundingRoundTimestamp;
    }

    error ReadCoreFailed(uint16 marketId);
    error MarketNotFound(uint16 marketId);
    /// @notice Raised when the precompile response has an unexpected length: `length` is the raw
    /// return-data length (`ret.length`) when the envelope is shorter than 96 bytes (including 0
    /// when `READ_CORE` has no code), or the decoded payload length (`data.length`) when
    /// `found == true` and `data.length != 416`.
    error ReadCoreBadLength(uint16 marketId, uint256 length);

    /// @notice Reads market info, forwarding at most `gasStipend` gas to the precompile.
    /// @dev Reverts `ReadCoreFailed` if the `staticcall` fails, `ReadCoreBadLength(marketId, ret.length)`
    /// if the raw return is shorter than 96 bytes, `MarketNotFound(marketId)` if the envelope reports
    /// `found == false`, or `ReadCoreBadLength(marketId, data.length)` if `found == true` and the
    /// decoded payload is not strictly 416 bytes. `abi.decode` additionally reverts on a malformed
    /// envelope or a word that does not fit its declared type.
    function readMarket(uint16 marketId, uint256 gasStipend) internal view returns (MarketInfo memory info) {
        (bool ok, bytes memory ret) =
            READ_CORE.staticcall{gas: gasStipend}(abi.encodePacked(SELECTOR_MARKET_INFO, marketId));
        if (!ok) revert ReadCoreFailed(marketId);
        if (ret.length < MIN_ENVELOPE_LENGTH) revert ReadCoreBadLength(marketId, ret.length);
        (bool found, bytes memory data) = abi.decode(ret, (bool, bytes));
        if (!found) revert MarketNotFound(marketId);
        if (data.length != MARKET_INFO_PAYLOAD_LENGTH) revert ReadCoreBadLength(marketId, data.length);
        info = abi.decode(data, (MarketInfo));
    }
}
