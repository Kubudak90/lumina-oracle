// Helpers for the scripts/deploy-lighter-oracles.js tests (6_deploy_script.js): a local anvil node,
// a JSON-RPC stub that is not anvil, the harness manifest and deploy checkpoint, and the script run
// as a child process exactly as `hardhat run --network lighterDevnet` forks it (node --require
// hardhat/register, HARDHAT_NETWORK), so a test can SIGKILL it mid-run.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const net = require("node:net");
const http = require("node:http");
const { spawn, spawnSync, execFileSync } = require("node:child_process");
const { pathToFileURL } = require("node:url");
const { ethers, artifacts } = require("hardhat");
const { READ_CORE, MOCK_READ_CORE } = require("./helpers");

const REPO_ROOT = path.resolve(__dirname, "..", "..");
const SCRIPT = path.join(REPO_ROOT, "scripts", "deploy-lighter-oracles.js");
const CHAIN_ID = 19529;
// Anvil's well-known development accounts: #0 funds the mocks, #1..#6 are the harness signer set
// (lumina-monorepo deployments/index.mjs, signerSets.harness).
const FUNDER = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266";
const HARNESS = {
  deployer: "0x70997970C51812dc3A010C7d01b50e0d17dc79C8",
  keeper: "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC",
  liquidator: "0x90F79bf6EB2c4f870365E785982E1f101E93b906",
  safeOwners: [
    "0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65",
    "0x9965507D1a55bcC2695C58ba16FB37d819B0A4dc",
    "0x976EA74026E726554dB657fA54763abd0C3a0aa9",
  ],
};
const SAFE = ethers.getAddress("0x5afe00000000000000000000000000000000005a"); // any address with code
const ETH_PRICE_DECIMALS = 2; // MockReadCore market 0 index price: $3,000.00 at 2 decimals
const ETH_INDEX_PRICE = 300_000n;
// Key variables hardhat.config.js (and its dotenv) reads. Set to "" in every child: present, so
// dotenv never fills them from a developer's .env, and empty, so no network gets an account.
const KEY_VARIABLES = ["PRIVATE_KEY", "DEPLOYER_PRIVATE_KEY", "ETHERSCAN_API_KEY", "ETHERSCAN_API_KEY_BASE"];

/**
 * The environment of a child process: an allowlist of the parent's (PATH, HOME, TMPDIR), the key
 * variables emptied, then `extra`. Nothing else is inherited (no RPC URL, signer set, fork URL).
 */
function childEnv(extra = {}) {
  const env = {};
  for (const k of ["PATH", "HOME", "TMPDIR"]) if (process.env[k] !== undefined) env[k] = process.env[k];
  for (const k of KEY_VARIABLES) env[k] = "";
  return { ...env, ...extra };
}

/**
 * The monorepo manifest loader: LUMINA_MANIFEST_LOADER, else <dir>/deployments/index.mjs (the
 * submodule layout) or <dir>/lumina-monorepo/deployments/index.mjs (sibling checkouts) for the
 * nearest ancestor <dir> of this checkout that has one. Null when there is none (the tests skip);
 * a LUMINA_MANIFEST_LOADER that names no file is an error, not a skip.
 */
function findLoader() {
  if (process.env.LUMINA_MANIFEST_LOADER) {
    const file = path.resolve(process.env.LUMINA_MANIFEST_LOADER);
    if (!fs.existsSync(file)) throw new Error(`LUMINA_MANIFEST_LOADER ${file} does not exist`);
    return file;
  }
  for (let dir = path.dirname(REPO_ROOT); ; dir = path.dirname(dir)) {
    for (const candidate of [path.join(dir, "deployments", "index.mjs"), path.join(dir, "lumina-monorepo", "deployments", "index.mjs")]) {
      if (fs.existsSync(candidate)) return candidate;
    }
    if (path.dirname(dir) === dir) return null;
  }
}

function hasAnvil() {
  return spawnSync("anvil", ["--version"], { stdio: "ignore" }).status === 0;
}

async function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

async function rpc(url, method, params = []) {
  const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  const body = await res.json();
  if (body.error) throw new Error(`${method}: ${body.error.message}`);
  return body.result;
}

/**
 * A fresh anvil node on chain 19529 (the manifest's chain); `stop()` kills it. Allowlisted
 * environment (an inherited ETH_RPC_URL would make anvil fork) and an empty working directory (no
 * .env is loaded).
 */
async function startAnvil() {
  const port = await freePort();
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "oracle-deploy-anvil-"));
  const proc = spawn("anvil", ["--port", String(port), "--chain-id", String(CHAIN_ID), "--silent"], {
    cwd,
    env: childEnv({ FOUNDRY_DISABLE_NIGHTLY_WARNING: "1" }),
    stdio: "ignore",
  });
  proc.once("exit", () => fs.rmSync(cwd, { recursive: true, force: true }));
  const url = `http://127.0.0.1:${port}`;
  for (let i = 0; ; i++) {
    try {
      await rpc(url, "eth_chainId");
      break;
    } catch (err) {
      if (i > 100 || proc.exitCode !== null) {
        proc.kill("SIGKILL");
        throw new Error(`anvil did not start on ${url}: ${err.message}`);
      }
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  return {
    url,
    stop: () =>
      new Promise((resolve) => {
        if (proc.exitCode !== null || proc.signalCode !== null) return resolve();
        proc.once("exit", () => resolve());
        proc.kill("SIGKILL");
      }),
  };
}

/** Sends from an unlocked anvil account and waits for the receipt (automine on). */
async function sendFrom(url, from, to, data = "0x", value = "0x0") {
  const hash = await rpc(url, "eth_sendTransaction", [{ from, to, data, value }]);
  for (let i = 0; i < 100; i++) {
    const receipt = await rpc(url, "eth_getTransactionReceipt", [hash]);
    if (receipt) {
      if (receipt.status !== "0x1") throw new Error(`setup transaction ${hash} reverted`);
      return receipt;
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`setup transaction ${hash} was not mined`);
}

/**
 * Chain state the "sources" phase reads: MockReadCore at READ_CORE with the ETH perp (market 0)
 * inside the manifest bounds, and code at the WETH, USDC and Safe addresses the manifest names.
 */
async function prepareChain(url, manifest) {
  const mock = await artifacts.readArtifact(MOCK_READ_CORE);
  await rpc(url, "anvil_setCode", [READ_CORE, mock.deployedBytecode]);
  const data = new ethers.Interface(mock.abi).encodeFunctionData("setMarket", [0, 0, 1, 5, 20, 5, 1_000_000, 1_000_000, 50, ETH_INDEX_PRICE, ETH_INDEX_PRICE]);
  await sendFrom(url, FUNDER, READ_CORE, data);
  for (const a of [manifest.assets.WETH.address, manifest.assets.USDC.address, manifest.safe.address]) {
    await rpc(url, "anvil_setCode", [a, "0x00"]);
  }
}

/**
 * A harness manifest (status "template", nothing deployed) built from the monorepo template:
 * harness signer set, a Safe address with code, the MockReadCore price decimals and ETH bounds.
 */
async function harnessManifest(loaderPath) {
  const loader = await import(pathToFileURL(loaderPath).href);
  const dir = path.dirname(loaderPath);
  const templateFile = ["lighter-devnet.template.json", "lighter-devnet.json"].map((f) => path.join(dir, f)).find((f) => fs.existsSync(f));
  const template = JSON.parse(fs.readFileSync(templateFile, "utf8"));
  if (template.status !== "template") throw new Error(`${templateFile} is not a template`);
  const m = structuredClone(template);
  m.notes = "lumina-oracle test manifest (test/lighter/6_deploy_script.js): anvil accounts, MockReadCore prices.";
  m.deployer = HARNESS.deployer;
  m.bots = { keeper: HARNESS.keeper, liquidator: HARNESS.liquidator };
  m.safe = { ...m.safe, address: SAFE, owners: [...HARNESS.safeOwners], threshold: 2 };
  m.roles.guard.keeper = HARNESS.keeper;
  const core = m.oracle.coreSources.find((s) => s.marketId === 0);
  core.priceDecimals = ETH_PRICE_DECIMALS;
  core.minPrice8 = (100n * 10n ** 8n).toString();
  core.maxPrice8 = (100_000n * 10n ** 8n).toString();
  loader.validateManifest(m, { strict: false, signerSet: "harness" });
  return { manifest: m, templateDeployer: template.deployer };
}

function writeJson(file, data) {
  fs.writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`);
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

/** A temporary directory with manifest.json and deploy-checkpoint.json. */
function workDir(manifest) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oracle-deploy-test-"));
  const manifestFile = path.join(dir, "manifest.json");
  const checkpointFile = path.join(dir, "deploy-checkpoint.json");
  writeJson(manifestFile, manifest);
  writeJson(checkpointFile, { environment: manifest.environment, chainId: manifest.chainId });
  return { dir, manifestFile, checkpointFile, remove: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

const running = new Set();

/**
 * Runs the script once, with childEnv(env) and the network and config hardhat run would pass.
 * Working directory: the test's work directory (default: the manifest's), so hardhat.config.js's
 * dotenv finds no .env. `preload`: modules required before hardhat (test instrumentation).
 * `killWhen`: an async predicate polled every 100 ms; once true the child is SIGKILLed (a crash at
 * that moment, `killed`). `timeoutMs`: the watchdog SIGKILLs the child and sets `timedOut`.
 */
async function runScript(env, { killWhen = null, timeoutMs = 120_000, cwd = path.dirname(env.LUMINA_MANIFEST), preload = [] } = {}) {
  const requires = [...preload, require.resolve("hardhat/register")].flatMap((m) => ["--require", m]);
  const child = spawn(process.execPath, [...requires, SCRIPT], {
    cwd,
    env: childEnv({ HARDHAT_NETWORK: "lighterDevnet", HARDHAT_CONFIG: path.join(REPO_ROOT, "hardhat.config.js"), ...env }),
    stdio: ["ignore", "pipe", "pipe"],
  });
  running.add(child);
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (d) => (stdout += d));
  child.stderr.on("data", (d) => (stderr += d));
  let timedOut = false;
  let killed = false;
  const timer = setTimeout(() => {
    timedOut = true;
    child.kill("SIGKILL");
  }, timeoutMs);
  let poller = null;
  if (killWhen) {
    let busy = false;
    poller = setInterval(async () => {
      if (busy || killed) return;
      busy = true;
      try {
        if (await killWhen()) {
          killed = true;
          child.kill("SIGKILL");
        }
      } catch {
        // keep polling
      } finally {
        busy = false;
      }
    }, 100);
  }
  const [status, signal] = await new Promise((resolve) => child.once("close", (code, sig) => resolve([code, sig])));
  clearTimeout(timer);
  if (poller) clearInterval(poller);
  running.delete(child);
  return { status, signal, killed, timedOut, stdout, stderr, output: `${stdout}\n${stderr}` };
}

/** SIGKILLs every script child that is still running (afterEach). */
function killScripts() {
  for (const child of running) child.kill("SIGKILL");
  running.clear();
}

/** An HTTP JSON-RPC server answering each request (or batch) with `answer(request)`. */
async function jsonRpcServer(answer) {
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", async () => {
      let out;
      try {
        const parsed = JSON.parse(body);
        out = Array.isArray(parsed) ? await Promise.all(parsed.map(answer)) : await answer(parsed);
      } catch (err) {
        out = { jsonrpc: "2.0", id: null, error: { code: -32603, message: `test server: ${err.message}` } };
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(out));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    stop: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}

/**
 * A proxy in front of a node: forwards every request and lets `rewrite(request, response)` change
 * the answer (a receipt the node has, reported missing or failed).
 */
async function startProxy(upstream, rewrite) {
  const methods = [];
  const server = await jsonRpcServer(async (req) => {
    methods.push(req.method);
    const res = await fetch(upstream, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(req) });
    return rewrite(req, await res.json());
  });
  return { ...server, methods };
}

/**
 * A JSON-RPC node that is not anvil (web3_clientVersion "reth/v2.7.0", chain 19529). It answers
 * the reads the script makes before its first transaction (every address has `code`, nonce 0,
 * `accounts`, default the harness deployer) so that only the signer checks can stop a send; every
 * send is recorded and refused.
 */
async function startStubRpc({ code = "0x00", accounts = [HARNESS.deployer] } = {}) {
  const methods = [];
  const block = {
    number: "0x10",
    hash: `0x${"ab".repeat(32)}`,
    parentHash: `0x${"cd".repeat(32)}`,
    nonce: "0x0000000000000000",
    sha3Uncles: `0x${"00".repeat(32)}`,
    logsBloom: `0x${"00".repeat(256)}`,
    transactionsRoot: `0x${"00".repeat(32)}`,
    stateRoot: `0x${"00".repeat(32)}`,
    receiptsRoot: `0x${"00".repeat(32)}`,
    miner: ethers.ZeroAddress,
    difficulty: "0x0",
    totalDifficulty: "0x0",
    extraData: "0x",
    size: "0x200",
    gasLimit: "0x1c9c380",
    gasUsed: "0x0",
    timestamp: "0x6553f100",
    baseFeePerGas: "0x3b9aca00",
    mixHash: `0x${"00".repeat(32)}`,
    transactions: [],
    uncles: [],
  };
  const answers = {
    web3_clientVersion: "reth/v2.7.0",
    eth_chainId: `0x${CHAIN_ID.toString(16)}`,
    net_version: String(CHAIN_ID),
    eth_blockNumber: block.number,
    eth_getBlockByNumber: block,
    eth_getCode: code,
    eth_getTransactionCount: "0x0",
    eth_estimateGas: "0x200000",
    eth_gasPrice: "0x3b9aca00",
    eth_maxPriorityFeePerGas: "0x3b9aca00",
    eth_feeHistory: { oldestBlock: "0x10", baseFeePerGas: ["0x3b9aca00", "0x3b9aca00"], gasUsedRatio: [0.5], reward: [["0x3b9aca00"]] },
    eth_accounts: accounts,
    eth_call: "0x",
  };
  const server = await jsonRpcServer((req) => {
    methods.push(req.method);
    if (Object.hasOwn(answers, req.method)) return { jsonrpc: "2.0", id: req.id, result: answers[req.method] };
    return { jsonrpc: "2.0", id: req.id, error: { code: -32601, message: `stub: ${req.method} refused` } };
  });
  return { ...server, methods };
}

function gitHead() {
  return execFileSync("git", ["rev-parse", "HEAD"], { cwd: REPO_ROOT, encoding: "utf8" }).trim();
}

module.exports = {
  REPO_ROOT,
  CHAIN_ID,
  HARNESS,
  FUNDER,
  findLoader,
  hasAnvil,
  rpc,
  sendFrom,
  startAnvil,
  startProxy,
  prepareChain,
  harnessManifest,
  workDir,
  readJson,
  writeJson,
  runScript,
  killScripts,
  startStubRpc,
  gitHead,
};
