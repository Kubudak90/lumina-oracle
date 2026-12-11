// SPDX-License-Identifier: MIT
// Copy of lumina-monorepo harness/src/MockReadCore.sol (lighter-devnet-v1 d23c099) with the pragma
// set to this repo's 0.8.20, updated to the devnet 1.3.0 READ_CORE format: market info answers
// `abi.encode(bool found, bytes data)` with 13 fields, and an unknown market succeeds with
// `found = false`. Keep the two in sync. Etched at READ_CORE with hardhat_setCode.
pragma solidity 0.8.20;

contract MockReadCore {
    /// Lighter market type for spot markets. Lighter's READ_CORE returns 0 for both
    /// prices of a spot market, so the mock refuses to store anything else.
    uint8 private constant SPOT = 1;

    struct Market {
        bool exists;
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

    struct TxStatus {
        bool exists;
        uint8 status;
        bytes data;
    }

    mapping(uint16 => Market) private _markets;
    mapping(uint64 => TxStatus) private _txStatuses;

    function setMarket(
        uint16 id,
        uint8 marketType,
        uint32 baseAssetId,
        uint32 quoteAssetId,
        uint32 takerFee,
        uint32 makerFee,
        uint64 minBaseAmount,
        uint64 minQuoteAmount,
        uint32 liquidationFee,
        uint64 indexPrice,
        uint64 markPrice
    ) external {
        require(marketType != SPOT || (indexPrice == 0 && markPrice == 0), "spot prices must be zero");
        _markets[id] = Market({
            exists: true,
            marketType: marketType,
            baseAssetId: baseAssetId,
            quoteAssetId: quoteAssetId,
            takerFee: takerFee,
            makerFee: makerFee,
            minBaseAmount: minBaseAmount,
            minQuoteAmount: minQuoteAmount,
            liquidationFee: liquidationFee,
            indexPrice: indexPrice,
            markPrice: markPrice,
            quoteMultiplier: marketType == SPOT ? 0 : 1,
            fundingRatePrefixSum: 0,
            lastFundingRoundTimestamp: 0
        });
    }

    /// Fields added in devnet 1.2.0. Lighter returns 0 for `quoteMultiplier` and
    /// `fundingRatePrefixSum` of a spot market.
    function setMarketExtras(uint16 id, uint32 quoteMultiplier, int64 fundingRatePrefixSum, uint64 lastFundingRoundTimestamp)
        external
    {
        Market storage market = _markets[id];
        require(market.exists, "unknown market");
        require(market.marketType != SPOT || (quoteMultiplier == 0 && fundingRatePrefixSum == 0), "spot extras must be zero");
        market.quoteMultiplier = quoteMultiplier;
        market.fundingRatePrefixSum = fundingRatePrefixSum;
        market.lastFundingRoundTimestamp = lastFundingRoundTimestamp;
    }

    function setPrices(uint16 id, uint64 indexPrice, uint64 markPrice) external {
        Market storage market = _markets[id];
        require(market.exists, "unknown market");
        require(market.marketType != SPOT, "spot market has no prices");
        market.indexPrice = indexPrice;
        market.markPrice = markPrice;
    }

    function removeMarket(uint16 id) external {
        delete _markets[id];
    }

    function setTxStatus(uint64 requestId, uint8 status, bytes calldata data) external {
        _txStatuses[requestId] = TxStatus({exists: true, status: status, data: data});
    }

    function getMarket(uint16 id) external view returns (Market memory) {
        return _markets[id];
    }

    function getTxStatus(uint64 requestId) external view returns (TxStatus memory) {
        return _txStatuses[requestId];
    }

    fallback(bytes calldata input) external returns (bytes memory) {
        if (input.length == 4 && uint16(bytes2(input[0:2])) == 0x0005) {
            uint16 id = uint16(bytes2(input[2:4]));
            Market storage market = _markets[id];
            if (!market.exists) return abi.encode(false, bytes(""));
            return abi.encode(true, _encodeMarket(market));
        } else if (input.length == 10 && uint16(bytes2(input[0:2])) == 0x0000) {
            uint64 requestId = uint64(bytes8(input[2:10]));
            TxStatus storage txStatus = _txStatuses[requestId];
            if (txStatus.exists) {
                return abi.encode(txStatus.status, txStatus.data);
            }
        }

        assembly {
            invalid()
        }
    }

    function _encodeMarket(Market storage market) private view returns (bytes memory) {
        return abi.encode(
            market.marketType,
            market.baseAssetId,
            market.quoteAssetId,
            market.takerFee,
            market.makerFee,
            market.minBaseAmount,
            market.minQuoteAmount,
            market.liquidationFee,
            market.indexPrice,
            market.markPrice,
            market.quoteMultiplier,
            market.fundingRatePrefixSum,
            market.lastFundingRoundTimestamp
        );
    }
}
