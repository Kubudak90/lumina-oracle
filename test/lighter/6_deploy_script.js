const { expect } = require("chai");
const fs = require("node:fs");
const path = require("node:path");
const { ethers } = require("hardhat");
const S = require("./scriptRunner");

/**
 * lighter-devnet-live-v1 L5 (spec 4.7): scripts/deploy-lighter-oracles.js driven as a child process
 * against a local anvil node (phase "sources"; the harness manifest and checkpoint in a temporary
 * directory). The script must
 *  - resolve the signer set and apply F6 against its own provider (the "harness" set only on a node
 *    whose web3_clientVersion starts with "anvil/"), and deploy only with the manifest's deployer,
 *    before any transaction or recovery action, on the very manifest data it deploys with;
 *  - keep a pending record and stop while the deployer's pending and latest nonces differ (a
 *    recorded creation still in the pool is never deployed a second time);
 *  - check a creation that is already published in the manifest (crash between the manifest write
 *    and the clearing of the record) before any nonce reasoning: clear the record when address,
 *    code hash and the creation's receipt match, whatever the deployer sent since; stop otherwise.
 * Needs anvil on PATH and the lumina-monorepo manifest loader (LUMINA_MANIFEST_LOADER, or the
 * submodule / sibling-checkout layout); skipped without them.
 */
describe("Lighter oracle deploy script (scripts/deploy-lighter-oracles.js)", function () {
  this.timeout(300_000);

  let loaderPath;
  let base; // { manifest, templateDeployer }
  let node = null;
  let stub = null;
  let work = null;

  before(async function () {
    loaderPath = S.findLoader();
    if (!loaderPath || !S.hasAnvil()) {
      console.log("    (skipped: needs anvil on PATH and the lumina-monorepo manifest loader, LUMINA_MANIFEST_LOADER)");
      this.skip();
    }
    base = await S.harnessManifest(loaderPath);
  });

  afterEach(async function () {
    S.killScripts();
    if (node) await node.stop();
    if (stub) await stub.stop();
    if (work) work.remove();
    node = stub = work = null;
  });

  async function setup(manifest = base.manifest) {
    node = await S.startAnvil();
    await S.prepareChain(node.url, manifest);
    work = S.workDir(manifest);
  }

  function env(url, extra = {}) {
    return {
      LUMINA_ORACLE_PHASE: "sources",
      LUMINA_MANIFEST: work.manifestFile,
      LUMINA_MANIFEST_LOADER: loaderPath,
      LUMINA_DEPLOY_CHECKPOINT: work.checkpointFile,
      LUMINA_SIGNER_SET: "harness",
      LUMINA_ALLOW_DIRTY: "true", // tests run from working trees with uncommitted files
      [base.manifest.rpcEnv]: url,
      ...extra,
    };
  }

  const deployer = () => base.manifest.deployer;
  const nonce = async (tag, who = deployer()) => Number(await S.rpc(node.url, "eth_getTransactionCount", [who, tag]));
  const nonces = async () => [await nonce("latest"), await nonce("pending")];
  const blockNumber = async () => Number(await S.rpc(node.url, "eth_blockNumber"));
  const pendingRecord = () => S.readJson(work.checkpointFile).pending;
  const text = (file) => fs.readFileSync(file, "utf8");
  const creationAt = (n) => ethers.getCreateAddress({ from: deployer(), nonce: n });
  // The deployer's first creation is in the pool, its write-ahead record on disk: the moment to crash.
  const inPool = async () => Boolean(pendingRecord()) && (await nonce("pending")) === 1;
  const sends = (methods) => methods.filter((x) => x === "eth_sendTransaction" || x === "eth_sendRawTransaction");

  /** A run that stopped by itself (no watchdog, no test kill) with a numeric, non-zero exit code. */
  function expectStopped(r) {
    expect(r.killed, `killed by the test:\n${r.output}`).to.equal(false);
    expect(r.timedOut, `the watchdog fired:\n${r.output}`).to.equal(false);
    expect(r.signal, r.output).to.equal(null);
    expect(r.status, r.output).to.be.a("number");
    expect(r.status, r.output).to.not.equal(0);
  }

  /**
   * A write-ahead record recovery would act on at once (this commit, the manifest deployer, nonce 0
   * with nothing mined: it would be dropped), written into the checkpoint before the run.
   */
  function recordAhead(who) {
    const record = {
      kind: "oracle",
      phase: "oracle sources: ethPriceSource",
      oraclePhase: "sources",
      key: "ethPriceSource",
      name: "LighterCorePriceSource",
      repo: "lumina-oracle",
      commit: S.gitHead(),
      deployer: who,
      startNonce: 0,
      startBlock: 0,
      plan: [{ nonce: 0, to: null, dataHash: ethers.ZeroHash }],
      creates: [ethers.getCreateAddress({ from: who, nonce: 0 })],
    };
    S.writeJson(work.checkpointFile, { ...S.readJson(work.checkpointFile), pending: record });
    return text(work.checkpointFile);
  }

  /** Run 1 crashes after the first creation was mined, before the manifest write (exit 3). */
  async function crashAfterMined() {
    const r = await S.runScript(env(node.url, { LUMINA_TEST_CRASH_AFTER_MINED: "true" }));
    expect(r.status, r.output).to.equal(3);
    const p = pendingRecord();
    expect(p.key).to.equal("ethPriceSource");
    expect(p.creates[0]).to.equal(creationAt(0));
    expect(await nonce("latest")).to.equal(1);
    const latest = await S.rpc(node.url, "eth_getBlockByNumber", ["latest", false]);
    // automine: the creation is the only transaction of the latest block
    return { p, minedIn: Number(latest.number), hash: latest.transactions[0] };
  }

  const codehashAt = async (address) => ethers.keccak256(await S.rpc(node.url, "eth_getCode", [address, "latest"]));

  /** Writes contracts[key] as adopt() does, as if the run stopped before it cleared the record. */
  function publish({ p, minedIn }, address, codehash) {
    const m = S.readJson(work.manifestFile);
    m.contracts[p.key].address = address;
    m.contracts[p.key].codehash = codehash;
    if (m.deploymentBlock === null) m.deploymentBlock = minedIn;
    if (!m.sourceCommits["lumina-oracle"]) m.sourceCommits["lumina-oracle"] = p.commit;
    S.writeJson(work.manifestFile, m);
  }

  it("a run deploys each price source once; a second run sends nothing and changes nothing", async function () {
    await setup();
    const r1 = await S.runScript(env(node.url));
    expect(r1.status, r1.output).to.equal(0);
    expect(r1.output).to.include("deploy-lighter-oracles (sources): OK (2 transaction(s)");
    const m1 = S.readJson(work.manifestFile);
    expect(m1.contracts.ethPriceSource.address).to.equal(creationAt(0));
    expect(m1.contracts.usdcPriceSource.address).to.equal(creationAt(1));
    expect(pendingRecord()).to.equal(undefined);
    expect(await nonce("latest")).to.equal(2);
    const block = await blockNumber();

    const r2 = await S.runScript(env(node.url));
    expect(r2.status, r2.output).to.equal(0);
    expect(r2.output).to.include("deploy-lighter-oracles (sources): OK (0 transaction(s)");
    expect(await nonce("latest")).to.equal(2);
    expect(await blockNumber()).to.equal(block);
    expect(S.readJson(work.manifestFile)).to.deep.equal(m1);
    expect(pendingRecord()).to.equal(undefined);
  });

  it("F6: refuses the harness signer set on a node that is not anvil before recovery: record byte-identical, nothing sent", async function () {
    stub = await S.startStubRpc();
    work = S.workDir(base.manifest);
    const checkpointBefore = recordAhead(deployer());
    const manifestBefore = text(work.manifestFile);
    const r = await S.runScript(env(stub.url));
    expect(sends(stub.methods), `methods the stub received: ${stub.methods.join(", ")}`).to.deep.equal([]);
    expect(text(work.checkpointFile), r.output).to.equal(checkpointBefore);
    expect(text(work.manifestFile)).to.equal(manifestBefore);
    expectStopped(r);
    expect(r.output).to.include('signer set "harness" is refused on non-anvil RPC (web3_clientVersion is "reth/v2.7.0"');
    expect(stub.methods).to.include("web3_clientVersion");
  });

  it("F6 applies to the harness set only: the default signer set on a non-anvil node gets past it and stops for another, named reason", async function () {
    stub = await S.startStubRpc({ code: "0x" }); // no Safe code: the first input check after the signer checks
    work = S.workDir(base.manifest);
    const e = env(stub.url);
    delete e.LUMINA_SIGNER_SET; // unset: the loader's default ("live")
    const r = await S.runScript(e);
    expectStopped(r);
    expect(r.output).to.not.include("is refused on non-anvil RPC");
    expect(stub.methods).to.include("eth_accounts"); // past F6, through the deployer check
    expect(r.output).to.include("safe.address must be set and hold code");
    expect(sends(stub.methods)).to.deep.equal([]);
    expect(pendingRecord()).to.equal(undefined);
  });

  it("refuses to deploy when the provider does not offer the manifest's deployer, before recovery: record byte-identical, nothing sent", async function () {
    // The template's deployer (the live signer set's) on a harness node: anvil offers other accounts.
    const m = { ...structuredClone(base.manifest), deployer: base.templateDeployer };
    await setup(m);
    const accounts = (await S.rpc(node.url, "eth_accounts")).map((a) => a.toLowerCase());
    expect(accounts).to.not.include(m.deployer.toLowerCase());
    const checkpointBefore = recordAhead(m.deployer);
    const block = await blockNumber();
    const r = await S.runScript(env(node.url));
    expect(text(work.checkpointFile), r.output).to.equal(checkpointBefore);
    expect(await blockNumber()).to.equal(block);
    expect(await nonce("pending", m.deployer)).to.equal(0);
    expectStopped(r);
    expect(r.output).to.include(`the provider does not offer the manifest deployer ${m.deployer}`);
    expect(S.readJson(work.manifestFile)).to.deep.equal(m);
  });

  it("validates against the signer set exactly the manifest data it deploys with (one read)", async function () {
    await setup();
    // On disk: a manifest the loader refuses (the leaked key missing from `compromised`). The preload
    // hands every later read of that file a valid copy, as a writer replacing it between reads would.
    const valid = path.join(work.dir, "manifest.valid.json");
    S.writeJson(valid, base.manifest);
    S.writeJson(work.manifestFile, { ...base.manifest, compromised: [] });
    const checkpointBefore = text(work.checkpointFile);
    const r = await S.runScript(env(node.url, { LUMINA_TEST_SWAP_MANIFEST: work.manifestFile, LUMINA_TEST_SWAP_WITH: valid }), {
      preload: [require.resolve("./swapManifestRead")],
    });
    expect(await nonce("latest"), `sent with manifest data the loader never checked:\n${r.output}`).to.equal(0);
    expect(text(work.checkpointFile)).to.equal(checkpointBefore);
    expectStopped(r);
    expect(r.output).to.include("compromised");
  });

  it("keeps the record and stops while the recorded creation is still in the pool; adopts it once mined (one creation)", async function () {
    await setup();
    await S.rpc(node.url, "evm_setAutomine", [false]);
    const r1 = await S.runScript(env(node.url), { killWhen: inPool });
    expect(r1.killed, r1.output).to.equal(true);
    const p = pendingRecord();
    expect(p.startNonce).to.equal(0);
    expect(await nonces()).to.deep.equal([0, 1]);

    // Still in the pool after the script's wait: the record stays, nothing is sent. The test kills
    // the run if a second creation appears in the pool (killed), the watchdog after 120 s (timedOut).
    const r2 = await S.runScript(env(node.url), { killWhen: async () => (await nonce("pending")) > 1 });
    expect(r2.killed, `a second creation was sent:\n${r2.output}`).to.equal(false);
    expectStopped(r2);
    expect(r2.output).to.include("still in the pool");
    expect(pendingRecord()).to.deep.equal(p);
    expect(await nonces()).to.deep.equal([0, 1]);

    // Mined: the next run adopts that creation and deploys only the USDC source.
    await S.rpc(node.url, "evm_mine");
    await S.rpc(node.url, "evm_setAutomine", [true]);
    const r3 = await S.runScript(env(node.url));
    expect(r3.status, r3.output).to.equal(0);
    expect(r3.output).to.include(`recovery: adopted LighterCorePriceSource ${p.creates[0]}`);
    expect(S.readJson(work.manifestFile).contracts.ethPriceSource.address).to.equal(p.creates[0]);
    expect(pendingRecord()).to.equal(undefined);
    expect(await nonce("latest")).to.equal(2);
  });

  it("drops a record as never mined only when the pending and latest nonces both equal its start nonce", async function () {
    await setup();
    await S.rpc(node.url, "evm_setAutomine", [false]);
    const r1 = await S.runScript(env(node.url), { killWhen: inPool });
    expect(r1.killed, r1.output).to.equal(true);
    const p = pendingRecord();
    await S.rpc(node.url, "anvil_dropAllTransactions");
    await S.rpc(node.url, "evm_setAutomine", [true]);
    expect(await nonces()).to.deep.equal([0, 0]);

    const r2 = await S.runScript(env(node.url));
    expect(r2.status, r2.output).to.equal(0);
    expect(r2.output).to.include(`recovery: "${p.phase}" was never mined; record dropped`);
    expect(S.readJson(work.manifestFile).contracts.ethPriceSource.address).to.equal(p.creates[0]);
    expect(pendingRecord()).to.equal(undefined);
    expect(await nonce("latest")).to.equal(2);
  });

  it("never drops the record of a published entry as never mined: nonces back at the start nonce stop with the record kept", async function () {
    await setup();
    await S.rpc(node.url, "evm_setAutomine", [false]);
    const r1 = await S.runScript(env(node.url), { killWhen: inPool });
    expect(r1.killed, r1.output).to.equal(true);
    const p = pendingRecord();
    await S.rpc(node.url, "anvil_dropAllTransactions");
    await S.rpc(node.url, "evm_setAutomine", [true]);
    // The entry as adopt() would write it, with code at the address: only the creation is missing.
    await S.rpc(node.url, "anvil_setCode", [p.creates[0], "0x00"]);
    publish({ p, minedIn: await blockNumber() }, p.creates[0], ethers.keccak256("0x00"));
    const checkpointBefore = text(work.checkpointFile);
    const manifestBefore = text(work.manifestFile);
    expect(await nonces()).to.deep.equal([0, 0]);

    const r2 = await S.runScript(env(node.url));
    expect(text(work.checkpointFile), r2.output).to.equal(checkpointBefore);
    expect(text(work.manifestFile)).to.equal(manifestBefore);
    expect(await nonces()).to.deep.equal([0, 0]);
    expectStopped(r2);
    expect(r2.output).to.include(`no transaction of the deployer at nonce 0 since block ${p.startBlock}`);
  });

  it("accepts a creation already published in the manifest (crash before the record was cleared): clears the record, sends it nothing", async function () {
    await setup();
    const crash = await crashAfterMined();
    const { p } = crash;
    const codehash = await codehashAt(p.creates[0]);
    publish(crash, p.creates[0], codehash);

    const r = await S.runScript(env(node.url));
    expect(r.status, r.output).to.equal(0);
    expect(r.output).to.include(`recovery: ${p.name} ${p.creates[0]}`);
    expect(r.output).to.include("is already in the manifest; record cleared");
    expect(pendingRecord()).to.equal(undefined);
    const m = S.readJson(work.manifestFile);
    expect(m.contracts.ethPriceSource).to.include({ address: p.creates[0], codehash });
    expect(m.contracts.usdcPriceSource.address).to.equal(creationAt(1));
    expect(await nonce("latest")).to.equal(2); // the ETH source was not created again
  });

  it("clears the record of a published creation even when the deployer has sent more since (nonce past the record)", async function () {
    await setup();
    const crash = await crashAfterMined();
    const { p } = crash;
    const codehash = await codehashAt(p.creates[0]);
    publish(crash, p.creates[0], codehash);
    await S.sendFrom(node.url, deployer(), S.FUNDER, "0x", "0x1"); // a later transaction, nonce 1
    expect(await nonces()).to.deep.equal([2, 2]);

    const r = await S.runScript(env(node.url));
    expect(r.status, r.output).to.equal(0);
    expect(r.output).to.include(`recovery: ${p.name} ${p.creates[0]} from ${crash.hash}`);
    expect(r.output).to.include("is already in the manifest; record cleared");
    expect(pendingRecord()).to.equal(undefined);
    const m = S.readJson(work.manifestFile);
    expect(m.contracts.ethPriceSource).to.include({ address: p.creates[0], codehash });
    expect(m.contracts.usdcPriceSource.address).to.equal(creationAt(2));
    expect(await nonce("latest")).to.equal(3); // the transfer, then only the USDC source
  });

  it("stops and keeps the record when the published entry's address or code hash differs from the record", async function () {
    await setup();
    const crash = await crashAfterMined();
    const { p } = crash;
    const codehash = await codehashAt(p.creates[0]);
    const other = ethers.getAddress("0x000000000000000000000000000000000000beef");

    publish(crash, other, codehash);
    const r1 = await S.runScript(env(node.url));
    expectStopped(r1);
    expect(r1.output).to.include(`contracts.ethPriceSource is already set to ${other}, the record created ${p.creates[0]}`);
    expect(pendingRecord()).to.deep.equal(p);
    expect(await nonces()).to.deep.equal([1, 1]);

    const wrongHash = `0x${"11".repeat(32)}`;
    publish(crash, p.creates[0], wrongHash);
    const before = text(work.manifestFile);
    const r2 = await S.runScript(env(node.url));
    expectStopped(r2);
    expect(r2.output).to.include(`contracts.ethPriceSource ${p.creates[0]}: code hash on chain ${codehash} != published ${wrongHash}`);
    expect(pendingRecord()).to.deep.equal(p);
    expect(text(work.manifestFile)).to.equal(before);
    expect(await nonces()).to.deep.equal([1, 1]);
  });

  it("stops and keeps the record when a published entry matches but the receipt of its creation is missing or failed", async function () {
    await setup();
    const crash = await crashAfterMined();
    const { p, hash } = crash;
    publish(crash, p.creates[0], await codehashAt(p.creates[0]));
    const checkpointBefore = text(work.checkpointFile);
    const manifestBefore = text(work.manifestFile);
    const cases = [
      ["missing", null, `no receipt for transaction ${hash} at the planned nonce`],
      ["failed", { status: "0x0" }, `transaction ${hash} at the planned nonce reverted`],
    ];
    for (const [label, change, message] of cases) {
      const proxy = await S.startProxy(node.url, (req, res) => {
        if (req.method !== "eth_getTransactionReceipt" || String(req.params?.[0]).toLowerCase() !== hash.toLowerCase() || !res.result) return res;
        return { ...res, result: change && { ...res.result, ...change } };
      });
      let r;
      try {
        r = await S.runScript(env(proxy.url));
      } finally {
        await proxy.stop();
      }
      expect(proxy.methods, label).to.include("eth_getTransactionReceipt");
      expectStopped(r);
      expect(r.output, label).to.include(message);
      expect(text(work.checkpointFile), label).to.equal(checkpointBefore);
      expect(text(work.manifestFile), label).to.equal(manifestBefore);
      expect(await nonces(), label).to.deep.equal([1, 1]);
    }
  });
});
