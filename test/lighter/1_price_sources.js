const fs = require("fs");
const path = require("path");
const { expect } = require("chai");
const { ethers, network } = require("hardhat");
const { loadFixture } = require("@nomicfoundation/hardhat-network-helpers");
const { READ_CORE, DEFAULT_STIPEND, etchReadCore, setMarket, deploy, now } = require("./helpers");

const E8 = 10n ** 8n;
const MOCK_READ_CORE_BAD_LENGTH = "contracts/lighter/test/LighterTestMocks.sol:MockReadCoreBadLength";
const MOCK_READ_CORE_RAW = "contracts/lighter/test/LighterTestMocks.sol:MockReadCoreRaw";
const MOCK_READ_CORE_FAILING = "contracts/lighter/test/LighterTestMocks.sol:MockReadCoreFailing";

function readCoreFixture(filename) {
  return JSON.parse(fs.readFileSync(path.join(__dirname, "fixtures", filename), "utf8")).result;
}

describe("Lighter: LighterCorePriceSource", function () {
  async function fixture() {
    const core = await etchReadCore();
    await setMarket(core, 0, { indexPrice: 300_000n, markPrice: 310_000n }); // ETH 3000.00 (2 dec)
    await setMarket(core, 2048, { marketType: 1, indexPrice: 0n }); // spot
    await setMarket(core, 5, { marketType: 2, indexPrice: 300_000n }); // unknown type, non-zero price
    await setMarket(core, 6, { indexPrice: 0n }); // perp with zero price
    const source = await deploy(
      "LighterCorePriceSource", 0, 2, 100n * E8, 100_000n * E8, DEFAULT_STIPEND, "ETH / USD (Lighter index)",
    );
    const meter = await deploy("GasMeter");
    return { core, source, meter };
  }

  const sourceFor = (marketId, decimals = 2) =>
    deploy("LighterCorePriceSource", marketId, decimals, 1n, 2n ** 128n, DEFAULT_STIPEND, "test");

  it("returns the index price scaled to 8 decimals", async function () {
    const { source } = await loadFixture(fixture);
    expect(await source.latestAnswer()).to.equal(3000n * E8);
    expect(await source.decimals()).to.equal(8n);
    expect(await source.description()).to.equal("ETH / USD (Lighter index)");
    expect(await source.MARKET_ID()).to.equal(0n);
    expect(await source.PRICE_DECIMALS()).to.equal(2n);
    expect(await source.READ_GAS_STIPEND()).to.equal(DEFAULT_STIPEND);
  });

  it("uses indexPrice, never markPrice", async function () {
    const { core, source } = await loadFixture(fixture);
    await core.setPrices(0, 250_000n, 999_999n);
    expect(await source.latestAnswer()).to.equal(2500n * E8);
    const info = await source.marketInfo();
    expect(info.indexPrice).to.equal(250_000n);
    expect(info.markPrice).to.equal(999_999n);
  });

  it("reports block.timestamp for every timestamp field and has no round history", async function () {
    const { source } = await loadFixture(fixture);
    const ts = await now();
    expect(await source.latestTimestamp()).to.equal(ts);
    expect(await source.latestRound()).to.equal(ts);
    const round = await source.latestRoundData();
    expect(round.roundId).to.equal(ts);
    expect(round.answer).to.equal(3000n * E8);
    expect(round.startedAt).to.equal(ts);
    expect(round.updatedAt).to.equal(ts);
    expect(round.answeredInRound).to.equal(ts);
    await expect(source.getAnswer(1)).to.be.revertedWithCustomError(source, "NoRoundHistory");
    await expect(source.getTimestamp(1)).to.be.revertedWithCustomError(source, "NoRoundHistory");
    await expect(source.getRoundData(1)).to.be.revertedWithCustomError(source, "NoRoundHistory");
  });

  it("replays live ETH perp fixture (market 0): latestAnswer and all 13 marketInfo fields", async function () {
    const { source } = await loadFixture(fixture);
    const raw = await etchReadCore(MOCK_READ_CORE_RAW);
    await raw.setResponse(readCoreFixture("read-core-market-0-eth-perp.json"));

    expect(await source.latestAnswer()).to.equal(146_533_000_000n); // 1465.33 USD at 8 decimals

    const info = await source.marketInfo();
    expect(info.marketType).to.equal(0n);
    expect(info.baseAssetId).to.equal(0n);
    expect(info.quoteAssetId).to.equal(0n);
    expect(info.takerFee).to.equal(500n);
    expect(info.makerFee).to.equal(200n);
    expect(info.minBaseAmount).to.equal(50n);
    expect(info.minQuoteAmount).to.equal(10_000_000n);
    expect(info.liquidationFee).to.equal(10_000n);
    expect(info.indexPrice).to.equal(146_533n);
    expect(info.markPrice).to.equal(146_533n);
    expect(info.quoteMultiplier).to.equal(1n);
    expect(info.fundingRatePrefixSum).to.equal(785_994_960n);
    expect(info.lastFundingRoundTimestamp).to.equal(1_796_936_400_000n);
  });

  it("replays live BTC perp fixture (market 1): all 13 marketInfo fields", async function () {
    await loadFixture(fixture);
    const raw = await etchReadCore(MOCK_READ_CORE_RAW);
    await raw.setResponse(readCoreFixture("read-core-market-1-btc-perp.json"));
    const btc = await sourceFor(1, 1);

    const info = await btc.marketInfo();
    expect(info.marketType).to.equal(0n);
    expect(info.baseAssetId).to.equal(0n);
    expect(info.quoteAssetId).to.equal(0n);
    expect(info.takerFee).to.equal(500n);
    expect(info.makerFee).to.equal(200n);
    expect(info.minBaseAmount).to.equal(20n);
    expect(info.minQuoteAmount).to.equal(10_000_000n);
    expect(info.liquidationFee).to.equal(10_000n);
    expect(info.indexPrice).to.equal(474_076n);
    expect(info.markPrice).to.equal(474_076n);
    expect(info.quoteMultiplier).to.equal(1n);
    expect(info.fundingRatePrefixSum).to.equal(2_715_935_268n);
    expect(info.lastFundingRoundTimestamp).to.equal(1_796_936_400_000n);
  });

  it("replays live not-found fixture (market 7): reverts with MarketNotFound(7)", async function () {
    await loadFixture(fixture);
    const raw = await etchReadCore(MOCK_READ_CORE_RAW);
    await raw.setResponse(readCoreFixture("read-core-market-7-not-found.json"));
    const missing = await sourceFor(7);

    await expect(missing.latestAnswer()).to.be.revertedWithCustomError(missing, "MarketNotFound").withArgs(7);
    await expect(missing.marketInfo()).to.be.revertedWithCustomError(missing, "MarketNotFound").withArgs(7);
  });

  it("replays live spot fixture (market 2048): reverts with NotPerpMarket(2048, 1)", async function () {
    await loadFixture(fixture);
    const raw = await etchReadCore(MOCK_READ_CORE_RAW);
    await raw.setResponse(readCoreFixture("read-core-market-2048-eth-usdc-spot.json"));
    const spot = await sourceFor(2048);

    await expect(spot.latestAnswer()).to.be.revertedWithCustomError(spot, "NotPerpMarket").withArgs(2048, 1);
    const info = await spot.marketInfo();
    expect(info.marketType).to.equal(1n);
    expect(info.baseAssetId).to.equal(1n);
    expect(info.quoteAssetId).to.equal(3n);
    expect(info.takerFee).to.equal(500n);
    expect(info.makerFee).to.equal(200n);
    expect(info.minBaseAmount).to.equal(50n);
    expect(info.minQuoteAmount).to.equal(10_000_000n);
    expect(info.liquidationFee).to.equal(0n);
    expect(info.indexPrice).to.equal(0n);
    expect(info.markPrice).to.equal(0n);
    expect(info.quoteMultiplier).to.equal(0n);
    expect(info.fundingRatePrefixSum).to.equal(0n);
    expect(info.lastFundingRoundTimestamp).to.equal(0n);
  });

  it("reverts with MarketNotFound on an unknown market (MockReadCore) without burning the stipend", async function () {
    const { meter } = await loadFixture(fixture);
    const unknown = await sourceFor(999);
    await expect(unknown.latestAnswer()).to.be.revertedWithCustomError(unknown, "MarketNotFound").withArgs(999);
    await expect(unknown.marketInfo()).to.be.revertedWithCustomError(unknown, "MarketNotFound").withArgs(999);

    const data = unknown.interface.encodeFunctionData("latestAnswer");
    const [ok, gasUsed] = await meter.measure(await unknown.getAddress(), data, { gasLimit: 5_000_000 });
    expect(ok).to.equal(false);
    expect(gasUsed).to.be.lt(DEFAULT_STIPEND / 2n); // does not burn the stipend
  });

  it("reverts with ReadCoreFailed on a failed read and burns only the stipend", async function () {
    const { source, meter } = await loadFixture(fixture);
    const data = source.interface.encodeFunctionData("latestAnswer");

    const [okValid, gasValid] = await meter.measure(await source.getAddress(), data, { gasLimit: 5_000_000 });
    expect(okValid).to.equal(true);
    expect(gasValid).to.be.lt(DEFAULT_STIPEND);

    await etchReadCore(MOCK_READ_CORE_FAILING);
    await expect(source.latestAnswer()).to.be.revertedWithCustomError(source, "ReadCoreFailed").withArgs(0);

    const [ok, gasUsed] = await meter.measure(await source.getAddress(), data, { gasLimit: 5_000_000 });
    expect(ok).to.equal(false);
    expect(gasUsed).to.be.gte(DEFAULT_STIPEND); // the failed read burned the stipend...
    expect(gasUsed).to.be.lt(DEFAULT_STIPEND + 30_000n); // ...but not the caller's remaining gas

    // a caller with a tight budget (below the stipend × 64/63) still gets control back to
    // handle the failure: 63/64 clipping leaves the source enough to revert cleanly
    for (const budget of [60_000, 120_000, 200_000]) {
      const [okTight] = await meter.measure(await source.getAddress(), data, { gasLimit: budget });
      expect(okTight, `budget ${budget}`).to.equal(false);
    }
  });

  it("reverts when READ_CORE has no code (wrong chain): empty returndata", async function () {
    const { source } = await loadFixture(fixture);
    await network.provider.send("hardhat_setCode", [READ_CORE, "0x"]);
    await expect(source.latestAnswer()).to.be.revertedWithCustomError(source, "ReadCoreBadLength").withArgs(0, 0);
  });

  it("reverts on an envelope shorter than 96 bytes or a found payload whose length is not 416", async function () {
    const { source } = await loadFixture(fixture);
    const raw = await etchReadCore(MOCK_READ_CORE_RAW);
    for (const length of [0, 1, 32, 64, 95]) {
      await raw.setResponse("0x" + "00".repeat(length));
      await expect(source.latestAnswer(), `envelope ${length}`)
        .to.be.revertedWithCustomError(source, "ReadCoreBadLength")
        .withArgs(0, length);
    }

    // found = true with empty payload (96-byte envelope, 0-byte payload) reports payload length 0
    const coder = ethers.AbiCoder.defaultAbiCoder();
    await raw.setResponse(coder.encode(["bool", "bytes"], [true, "0x"]));
    await expect(source.latestAnswer(), "raw found=true empty payload")
      .to.be.revertedWithCustomError(source, "ReadCoreBadLength")
      .withArgs(0, 0);

    const bad = await etchReadCore(MOCK_READ_CORE_BAD_LENGTH);
    for (const length of [0, 32, 320, 384, 415, 417, 448, 640]) {
      await bad.configureResponseLength(length);
      await expect(source.latestAnswer(), `payload ${length}`)
        .to.be.revertedWithCustomError(source, "ReadCoreBadLength")
        .withArgs(0, length);
    }
    await bad.configureResponseLength(416); // positive control: same mock, right payload length
    expect(await source.latestAnswer()).to.equal(3000n * E8);
  });

  it("round-trips a negative fundingRatePrefixSum (and default funding fields) through marketInfo()", async function () {
    const { core, source } = await loadFixture(fixture);
    // defaults on MockReadCore: quoteMultiplier = 1 for perp, 0 for spot; other two fields 0
    const perpDefault = await source.marketInfo();
    expect(perpDefault.quoteMultiplier).to.equal(1n);
    expect(perpDefault.fundingRatePrefixSum).to.equal(0n);
    expect(perpDefault.lastFundingRoundTimestamp).to.equal(0n);

    const spot = await sourceFor(2048);
    const spotDefault = await spot.marketInfo();
    expect(spotDefault.quoteMultiplier).to.equal(0n);
    expect(spotDefault.fundingRatePrefixSum).to.equal(0n);
    expect(spotDefault.lastFundingRoundTimestamp).to.equal(0n);

    // negative fundingRatePrefixSum round-trips through MockReadCore and LighterReadCore
    await core.setFunding(0, 1, -785_994_960n, 1_796_936_400_000n);
    const neg = await source.marketInfo();
    expect(neg.quoteMultiplier).to.equal(1n);
    expect(neg.fundingRatePrefixSum).to.equal(-785_994_960n);
    expect(neg.lastFundingRoundTimestamp).to.equal(1_796_936_400_000n);

    // int64.min boundary
    const int64Min = -(2n ** 63n);
    await core.setFunding(0, 10, int64Min, 1_796_936_400_000n);
    const minInfo = await source.marketInfo();
    expect(minInfo.quoteMultiplier).to.equal(10n);
    expect(minInfo.fundingRatePrefixSum).to.equal(int64Min);
    expect(minInfo.lastFundingRoundTimestamp).to.equal(1_796_936_400_000n);
  });

  it("MockReadCore matches live fixture bytes, keeps tx-status, and hits invalid() on bad input", async function () {
    const { core, meter } = await loadFixture(fixture);

    // market 0 ETH perp matches live fixture byte-for-byte
    await core.setMarket(0, 0, 0, 0, 500, 200, 50, 10_000_000, 10_000, 146_533, 146_533);
    await core.setFunding(0, 1, 785_994_960, 1_796_936_400_000);
    const ethRaw = await ethers.provider.call({ to: READ_CORE, data: "0x00050000" });
    expect(ethRaw).to.equal(readCoreFixture("read-core-market-0-eth-perp.json"));

    // market 2048 spot matches live fixture byte-for-byte
    await core.setMarket(2048, 1, 1, 3, 500, 200, 50, 10_000_000, 0, 0, 0);
    const spotRaw = await ethers.provider.call({ to: READ_CORE, data: "0x00050800" });
    expect(spotRaw).to.equal(readCoreFixture("read-core-market-2048-eth-usdc-spot.json"));

    // unknown market 7 matches live not-found fixture byte-for-byte
    const missingRaw = await ethers.provider.call({ to: READ_CORE, data: "0x00050007" });
    expect(missingRaw).to.equal(readCoreFixture("read-core-market-7-not-found.json"));

    // 0x0000 tx-status branch is unchanged
    await core.setTxStatus(42, 2, "0xdeadbeef");
    const txRaw = await ethers.provider.call({ to: READ_CORE, data: "0x0000000000000000002a" });
    const [status, txData] = ethers.AbiCoder.defaultAbiCoder().decode(["uint8", "bytes"], txRaw);
    expect(status).to.equal(2n);
    expect(txData).to.equal("0xdeadbeef");

    // unknown selector and malformed input still fail via invalid() and burn forwarded gas
    for (const badInput of ["0x99990000", "0x000500", "0x0005000000"]) {
      const [ok, gasUsed] = await meter.measure(READ_CORE, badInput, { gasLimit: 100_000 });
      expect(ok, `input ${badInput}`).to.equal(false);
      expect(gasUsed, `input ${badInput}`).to.be.gt(60_000n);
    }
  });

  it("rejects non-perp markets by type: spot, and an unknown type with a non-zero price", async function () {
    await loadFixture(fixture);
    const spot = await sourceFor(2048);
    await expect(spot.latestAnswer()).to.be.revertedWithCustomError(spot, "NotPerpMarket").withArgs(2048, 1);
    const other = await sourceFor(5);
    await expect(other.latestAnswer()).to.be.revertedWithCustomError(other, "NotPerpMarket").withArgs(5, 2);
  });

  it("reverts on a zero index price instead of returning 0", async function () {
    await loadFixture(fixture);
    const zero = await sourceFor(6);
    await expect(zero.latestAnswer()).to.be.revertedWithCustomError(zero, "ZeroPrice").withArgs(6);
    await expect(zero.latestRoundData()).to.be.revertedWithCustomError(zero, "ZeroPrice");
  });

  it("enforces inclusive sanity bounds", async function () {
    const { core, source } = await loadFixture(fixture);
    await core.setPrices(0, 10_000n, 10_000n); // 100.00 = MIN
    expect(await source.latestAnswer()).to.equal(100n * E8);
    await core.setPrices(0, 9_999n, 9_999n); // 99.99
    await expect(source.latestAnswer())
      .to.be.revertedWithCustomError(source, "PriceOutOfBounds")
      .withArgs(0, 9_999_000_000n, 100n * E8, 100_000n * E8);
    await core.setPrices(0, 10_000_000n, 10_000_000n); // 100000.00 = MAX
    expect(await source.latestAnswer()).to.equal(100_000n * E8);
    await core.setPrices(0, 10_000_001n, 10_000_001n);
    await expect(source.latestAnswer()).to.be.revertedWithCustomError(source, "PriceOutOfBounds");
  });

  it("scales every priceDecimals from 0 to 18 (rounding down)", async function () {
    const { core } = await loadFixture(fixture);
    const cases = [
      [0, 3000n, 3000n * E8],
      [1, 30_000n, 3000n * E8],
      [2, 300_012n, 300_012_000_000n],
      [6, 3_000_123_456n, 300_012_345_600n],
      [8, 300_012_345_678n, 300_012_345_678n],
      [9, 3_000_123_456_789n, 300_012_345_678n], // drops the last digit
      [12, 3_000_123_456_789_999n, 300_012_345_678n],
      [18, 3_000_123_456_789_012_345n, 300_012_345n], // 3.000123456789012345 at 18 dec
    ];
    for (const [decimals, raw, expected] of cases) {
      await core.setPrices(0, raw, raw);
      const src = await sourceFor(0, decimals);
      expect(await src.latestAnswer(), `decimals ${decimals}`).to.equal(expected);
    }
    // a value that scales down to 0 is out of bounds, never returned as 0
    await core.setPrices(0, 9n, 9n);
    const tiny = await sourceFor(0, 18);
    await expect(tiny.latestAnswer()).to.be.revertedWithCustomError(tiny, "PriceOutOfBounds");
  });

  it("validates constructor parameters", async function () {
    const factory = await ethers.getContractFactory("LighterCorePriceSource");
    const ok = [0, 2, 1n, 10n, DEFAULT_STIPEND, "x"];
    const bad = [
      [0, 19, 1n, 10n, DEFAULT_STIPEND, "x"], // decimals > 18
      [0, 2, 0n, 10n, DEFAULT_STIPEND, "x"], // min 0
      [0, 2, 11n, 10n, DEFAULT_STIPEND, "x"], // min > max
      [0, 2, 1n, 2n ** 255n, DEFAULT_STIPEND, "x"], // max > int256 max
      [0, 2, 1n, 10n, 24_999n, "x"], // stipend too small
      [0, 2, 1n, 10n, 1_000_001n, "x"], // stipend too large
    ];
    await factory.deploy(...ok);
    for (const args of bad) {
      await expect(factory.deploy(...args)).to.be.revertedWithCustomError(factory, "InvalidConfig");
    }
  });
});

describe("Lighter: FixedPriceSource", function () {
  it("returns its constant price with block.timestamp", async function () {
    const usd = await deploy("FixedPriceSource", E8, "USDC / USD (fixed)");
    expect(await usd.latestAnswer()).to.equal(E8);
    expect(await usd.decimals()).to.equal(8n);
    expect(await usd.description()).to.equal("USDC / USD (fixed)");
    const round = await usd.latestRoundData();
    expect(round.answer).to.equal(E8);
    expect(round.updatedAt).to.equal(await now());
    await expect(usd.getAnswer(0)).to.be.revertedWithCustomError(usd, "NoRoundHistory");
  });

  it("rejects a zero or out-of-range price", async function () {
    const factory = await ethers.getContractFactory("FixedPriceSource");
    await expect(factory.deploy(0, "x")).to.be.revertedWithCustomError(factory, "InvalidPrice");
    await expect(factory.deploy(2n ** 255n, "x")).to.be.revertedWithCustomError(factory, "InvalidPrice");
  });
});
