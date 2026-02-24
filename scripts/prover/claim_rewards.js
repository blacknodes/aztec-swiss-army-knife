const { ethers } = require("ethers");
const fs = require("fs");
const path = require("path");
const readline = require("readline");

// Configuration
const STATE_FILE = path.join(__dirname, "claim_state.json");
const DEFAULT_CLAIM_CHUNK_SIZE = 50;
const DEFAULT_CONCURRENCY = 13;
const DEFAULT_TX_TIMEOUT_SECS = 180;
const DEFAULT_WATCH_RPC_URL = process.env.ETHEREUM_WATCH_RPC || "";
const DEFAULT_ROLLUP_ADDRESS = "0x603bb2c05d474794ea97805e8de69bccfb3bca12";
const ABI_PATH_CANDIDATES = [
    path.join(__dirname, "abi.json"),
    path.join(__dirname, "..", "..", "config", "abi.json")
];
const KEYS_FILE_CANDIDATES = [
    path.join(__dirname, "private_keys.txt"),
    path.join(__dirname, "..", "..", "config", "private_keys.txt")
];
const TOOL_BANNER = [
    "            ██████    ██  ██████████████████ ██████████████████ █████████████████      ███████████  ",
    "         ██████████████   ████       ██████ ████████████████████ ████████████████   ████ ██     ████",
    "       █████     ██████   ██        ██████          ████        ████              ███    ██       ██",
    "      ███████   ███████   ██       ██████           ████         ███            ████     ██         ",
    "        ███    ██ █████           ██████            ████        ████            ████     ██         ",
    "             ██   █████          ██████             ████                       █████   ██████       ",
    "      ████ ██     █████         ██████              ████        ██████████████ █████    █████       ",
    "  █████████████████████        █████                ████                       █████     ██         ",
    "██     ██████████ ████        ██████      ██        ████        ████            ████     ██         ",
    "      ██          ████       █████        ██        ████         ███            █████    ██         ",
    "    ██            █████     █████        ███        ████        ████             ██████  ██       ██",
    "  ███████████     ███████  █████        ████        ████         ████████████████  ████████████████ ",
    "██   ███████       ████   ██████████████████        ████        █████████████████     ██████████    "
].join("\n");

function resolveExistingPath(candidates) {
    for (const candidate of candidates) {
        if (fs.existsSync(candidate)) {
            return candidate;
        }
    }
    return null;
}

const DEFAULT_KEYS_FILE = resolveExistingPath(KEYS_FILE_CANDIDATES) || KEYS_FILE_CANDIDATES[0];

function printBanner() {
    console.log(TOOL_BANNER);
    console.log("PROVER CLAIM TOOLKIT");
    console.log("Made by Shubham | BlackNodes");
    console.log("");
}

function chunkArray(items, size) {
    const out = [];
    for (let i = 0; i < items.length; i += size) {
        out.push(items.slice(i, i + size));
    }
    return out;
}

function formatEpochSpan(epochs) {
    if (epochs.length === 0) return "(none)";
    return `${epochs[0]}-${epochs[epochs.length - 1]} (${epochs.length} epochs)`;
}

async function recomputeTotalUnclaimed(contract, addr, epochs) {
    if (epochs.length === 0) return "0";
    const batchSize = 50;
    let total = 0n;
    for (let i = 0; i < epochs.length; i += batchSize) {
        const batch = epochs.slice(i, i + batchSize);
        const rewards = await Promise.all(
            batch.map((epoch) => contract.getSpecificProverRewardsForEpoch(epoch, addr))
        );
        for (const reward of rewards) total += reward;
    }
    return ethers.formatEther(total);
}

function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

function withTimeout(promise, ms, label) {
    if (!Number.isFinite(ms) || ms <= 0) return promise;
    let t;
    const timeout = new Promise((_, reject) => {
        t = setTimeout(() => reject(new Error(`Timeout: ${label} after ${Math.floor(ms / 1000)}s`)), ms);
    });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(t));
}

async function waitForReceipt({ tx, txHash, timeoutMs, watchProvider }) {
    const start = Date.now();

    // First, try the provider used to send.
    try {
        const receipt = await withTimeout(tx.wait(), timeoutMs, `wait() for ${txHash}`);
        return receipt;
    } catch (e) {
        // If it timed out, keep going with watch provider below (if present).
        if (!String(e.message || "").startsWith("Timeout:")) throw e;
    }

    if (!watchProvider) {
        throw new Error(`Timeout waiting for receipt: ${txHash}`);
    }

    // Poll watch provider until timeout.
    while (Date.now() - start < timeoutMs) {
        const receipt = await watchProvider.getTransactionReceipt(txHash);
        if (receipt) return receipt;
        await sleep(3_000);
    }
    throw new Error(`Timeout waiting for receipt (watch RPC): ${txHash}`);
}

async function executeClaimChunks({
    addr,
    epochs,
    claimChunkSize,
    contract,
    signedContract,
    txTimeoutMs = DEFAULT_TX_TIMEOUT_SECS * 1000,
    watchProvider = null
}) {
    const chunks = chunkArray(epochs, claimChunkSize);
    const removeFromState = new Set();
    let failedChunks = 0;

    for (let i = 0; i < chunks.length; i++) {
        const chunk = chunks[i];
        const chunkLabel = `chunk ${i + 1}/${chunks.length} [${formatEpochSpan(chunk)}]`;
        try {
            const hasClaimed = await Promise.all(
                chunk.map((epoch) => contract.getHasClaimed(addr, epoch))
            );
            const pendingEpochs = chunk.filter((_, idx) => !hasClaimed[idx]);

            if (pendingEpochs.length === 0) {
                for (const epoch of chunk) removeFromState.add(epoch);
                console.log(`  ${chunkLabel}: already claimed on-chain, skipping`);
                continue;
            }

            const estimate = await signedContract.claimProverRewards.estimateGas(addr, pendingEpochs);
            const gasLimit = (estimate * 120n) / 100n; // 20% headroom over estimate
            console.log(`  ${chunkLabel}: estimate ${estimate.toString()} gas, sending ${pendingEpochs.length} epochs...`);
            const tx = await signedContract.claimProverRewards(addr, pendingEpochs, { gasLimit });
            console.log(`    tx: ${tx.hash}`);
            const receipt = await waitForReceipt({ tx, txHash: tx.hash, timeoutMs: txTimeoutMs, watchProvider });
            console.log(`    confirmed in block ${receipt.blockNumber} (gas: ${receipt.gasUsed})`);

            for (const epoch of pendingEpochs) removeFromState.add(epoch);
        } catch (e) {
            failedChunks++;
            const rawData = e?.data || e?.info?.error?.data || "";
            if (typeof rawData === "string" && rawData.startsWith("0xa14485bc")) {
                console.error(`  ${chunkLabel}: failed (epoch deadline not reached yet; retry next epoch window)`);
            } else {
                console.error(`  ${chunkLabel}: failed (${e.message})`);
            }
            console.error("  Leaving this chunk in state for retry.");
        }
    }

    return {
        totalChunks: chunks.length,
        runChunks: chunks.length,
        failedChunks,
        removeFromState
    };
}

async function loadLines(filePath) {
    const fileStream = fs.createReadStream(filePath);
    const rl = readline.createInterface({ input: fileStream, crlfDelay: Infinity });
    const lines = [];
    for await (const line of rl) {
        const trimmed = line.trim();
        if (trimmed) lines.push(trimmed);
    }
    return lines;
}

async function loadAddresses(filePath) {
    const lines = await loadLines(filePath);
    const addresses = [];
    for (const line of lines) {
        if (ethers.isAddress(line)) {
            addresses.push(line.toLowerCase());
        } else {
            console.warn(`Warning: Skipping invalid address: ${line}`);
        }
    }
    return addresses;
}

function loadState() {
    try {
        return JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
    } catch {
        return {};
    }
}

function saveState(state) {
    fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
}

function loadAbiOrExit() {
    const abiPath = resolveExistingPath(ABI_PATH_CANDIDATES);
    if (!abiPath) {
        console.error("Error: ABI file not found. Checked paths:");
        for (const candidate of ABI_PATH_CANDIDATES) {
            console.error(`  - ${candidate}`);
        }
        process.exit(1);
    }
    try {
        const abi = JSON.parse(fs.readFileSync(abiPath, "utf8"));
        return { abi, abiPath };
    } catch (error) {
        console.error(`Error: Failed to read ABI at ${abiPath}: ${error.message}`);
        process.exit(1);
    }
}

function printMainHelp() {
    console.log("Usage:");
    console.log("  node claim_rewards.js <address> [options]");
    console.log("  node claim_rewards.js --file <path> [options]");
    console.log("");
    console.log("Claim mode options:");
    console.log("  --rpc <url>           RPC URL (or set AZTEC_RPC_URL / ETHEREUM_HOSTS)");
    console.log(`  --rollup <address>    Rollup contract (default: ${DEFAULT_ROLLUP_ADDRESS})`);
    console.log("  -f, --file <path>     Address file (one address per line)");
    console.log("  -k, --keys <path>     Private keys file (default: auto-detected)");
    console.log(`  -s, --chunk-size <n>  Epochs per claim tx (default: ${DEFAULT_CLAIM_CHUNK_SIZE})`);
    console.log("  --start <n>           Scan from epoch n (inclusive)");
    console.log("  --end <n>             Scan to epoch n (inclusive)");
    console.log("  --only-address <a>    Restrict scan+claim to one address from input set");
    console.log(`  --concurrency <n>     Address-level claim concurrency (default: ${DEFAULT_CONCURRENCY})`);
    console.log(`  --tx-timeout-secs <n> Per-tx confirmation timeout (default: ${DEFAULT_TX_TIMEOUT_SECS})`);
    console.log("  --skip-scan           Skip scanning and use claim_state.json");
    console.log("  --rescan-all          Rebuild state from epoch 1");
    console.log("  --watch-rpc <url>     Secondary RPC for receipt polling");
    console.log("  -c, --claim           Send claim txs (without this, script scans only)");
    console.log("  -h, --help            Show this help");
    console.log("");
    console.log("How it works:");
    console.log("  1. Scans each address and tracks unclaimed epochs in claim_state.json.");
    console.log("  2. In default mode, stops after scan summary.");
    console.log("  3. With --claim, chunks epochs and sends claimProverRewards transactions.");
    console.log("  4. Updates state after successful claims so retries are resumable.");
    console.log("");
    console.log("Activity:");
    console.log("  node check_activity.js --help");
    console.log("");
    console.log("Key-address pairing:");
    console.log("  addresses.txt line 1 -> private_keys.txt line 1");
    console.log("  addresses.txt line 2 -> private_keys.txt line 2");
}

function printActivityHelp() {
    console.log("Usage:");
    console.log("  node claim_rewards.js activity <address> [options]");
    console.log("  node claim_rewards.js activity --file <path> [options]");
    console.log("  --rpc <url>          RPC URL (or set AZTEC_RPC_URL / ETHEREUM_HOSTS)");
    console.log(`  --rollup <address>   Rollup contract (default: ${DEFAULT_ROLLUP_ADDRESS})`);
    console.log("  -f, --file <path>    Address file path");
    console.log("  -h, --help           Show this help");
}

function parseActivityArgs(args) {
    let inputArg = null;
    let fileArg = null;
    let rpcUrl = process.env.AZTEC_RPC_URL || process.env.ETHEREUM_HOSTS || "";
    let rollupAddress = process.env.AZTEC_ROLLUP_ADDRESS || DEFAULT_ROLLUP_ADDRESS;

    for (let i = 0; i < args.length; i++) {
        if (args[i] === "--file" || args[i] === "-f") {
            fileArg = args[i + 1];
            i++;
        } else if (args[i] === "--rpc") {
            rpcUrl = args[i + 1];
            i++;
        } else if (args[i] === "--rollup") {
            rollupAddress = args[i + 1];
            i++;
        } else if (args[i] === "--help" || args[i] === "-h") {
            return { showHelp: true };
        } else if (!args[i].startsWith("-") && !inputArg) {
            inputArg = args[i];
        } else {
            console.error(`Unknown activity option: ${args[i]}`);
            process.exit(1);
        }
    }

    return { showHelp: false, inputArg, fileArg, rpcUrl, rollupAddress };
}

function resolveConnectionOrExit(rpcUrl, rollupAddress) {
    const finalRpc = (rpcUrl || "").trim();
    if (!finalRpc) {
        console.error("Error: Missing RPC URL. Pass --rpc <url> or set AZTEC_RPC_URL.");
        process.exit(1);
    }
    const finalRollup = (rollupAddress || DEFAULT_ROLLUP_ADDRESS).trim();
    if (!ethers.isAddress(finalRollup)) {
        console.error("Error: Invalid rollup address. Pass --rollup <address>.");
        process.exit(1);
    }
    return { rpcUrl: finalRpc, contractAddress: finalRollup };
}

async function loadInputAddressesOrExit(inputArg, filePathArg) {
    if (inputArg && filePathArg) {
        console.error("Choose one input mode: <address> OR --file <path>.");
        process.exit(1);
    }
    if (!inputArg && !filePathArg) {
        console.error("Missing address input. Provide a single <address> or --file <path>.");
        process.exit(1);
    }
    if (inputArg) {
        if (!ethers.isAddress(inputArg)) {
            console.error(`Invalid address: ${inputArg}. For files, use --file <path>.`);
            process.exit(1);
        }
        return [inputArg.toLowerCase()];
    }
    const addressesPath = path.resolve(filePathArg);
    if (!fs.existsSync(addressesPath)) {
        console.error(`Error: Address file not found: ${addressesPath}`);
        process.exit(1);
    }
    return loadAddresses(addressesPath);
}

async function loadActivityAddresses(inputArg, filePathArg) {
    return loadInputAddressesOrExit(inputArg, filePathArg);
}

async function runActivityMode(args) {
    const parsed = parseActivityArgs(args);
    if (parsed.showHelp) {
        printActivityHelp();
        return;
    }
    const { rpcUrl, contractAddress } = resolveConnectionOrExit(parsed.rpcUrl, parsed.rollupAddress);

    const { abi } = loadAbiOrExit();
    const provider = new ethers.JsonRpcProvider(rpcUrl);
    const contract = new ethers.Contract(contractAddress, abi, provider);
    const addresses = await loadActivityAddresses(parsed.inputArg, parsed.fileArg);
    if (addresses.length === 0) {
        console.error("No valid addresses found.");
        process.exit(1);
    }

    console.log(`Checking activity and shares for ${addresses.length} addresses...`);
    console.log("---------------------------------------------------");

    let boosterAddress;
    try {
        const rewardConfig = await contract.getRewardConfig();
        boosterAddress = rewardConfig.booster || rewardConfig[2];
        console.log(`Booster Contract: ${boosterAddress}`);
    } catch (error) {
        console.error("Error fetching reward config/booster:", error.message);
    }

    const boosterAbi = [
        "function getActivityScore(address user) view returns (tuple(uint256 time, uint32 score))",
        "function getConfig() view returns (uint32 increment, uint32 maxScore, uint32 a, uint32 minimum, uint32 k)"
    ];
    let boosterContract;
    if (boosterAddress) {
        boosterContract = new ethers.Contract(boosterAddress, boosterAbi, provider);
    }

    if (boosterContract) {
        try {
            const cfg = await boosterContract.getConfig();
            console.log("On-chain Booster Config:");
            console.log(`  increment: ${cfg.increment.toString()}`);
            console.log(`  maxScore: ${cfg.maxScore.toString()}`);
            console.log(`  a: ${cfg.a.toString()}`);
            console.log(`  k (max shares): ${cfg.k.toString()}`);
            console.log(`  minimum shares: ${cfg.minimum.toString()}`);
            console.log("---------------------------------------------------");
        } catch (error) {
            console.error("Failed to fetch booster config:", error.message);
        }
    }

    const batchSize = 20;
    for (let i = 0; i < addresses.length; i += batchSize) {
        const batch = addresses.slice(i, i + batchSize);
        await Promise.all(batch.map(async (address) => {
            try {
                const shares = await contract.getSharesFor(address);
                let activityInfo = null;
                if (boosterContract) {
                    try {
                        const result = await boosterContract.getActivityScore(address);
                        activityInfo = {
                            lastActive: result[0],
                            score: result[1]
                        };
                    } catch {
                    }
                }

                console.log("");
                console.log(`Address: ${address}`);
                console.log(`  Shares: ${shares.toString()}`);
                if (activityInfo) {
                    console.log(`  Activity Score: ${activityInfo.score.toString()}`);
                    console.log(`  Last Active Epoch: ${activityInfo.lastActive.toString()}`);
                } else {
                    console.log("  Activity Score: [Unavailable]");
                }
            } catch (error) {
                console.error(`Error processing address ${address}: ${error.message}`);
            }
        }));
    }

    console.log("---------------------------------------------------");
}

async function main() {
    const args = process.argv.slice(2);
    printBanner();

    if (args[0] === "activity") {
        await runActivityMode(args.slice(1));
        return;
    }

    let inputAddress = null;
    let addressFile = null;
    let keysFile = DEFAULT_KEYS_FILE;
    let claimChunkSize = DEFAULT_CLAIM_CHUNK_SIZE;
    let scanStartOverride = null;
    let scanEndOverride = null;
    let onlyAddress = null;
    let concurrency = DEFAULT_CONCURRENCY;
    let txTimeoutSecs = DEFAULT_TX_TIMEOUT_SECS;
    let skipScan = false;
    let rescanAll = false;
    let watchRpcUrl = DEFAULT_WATCH_RPC_URL;
    let rpcUrl = process.env.AZTEC_RPC_URL || process.env.ETHEREUM_HOSTS || "";
    let rollupAddress = process.env.AZTEC_ROLLUP_ADDRESS || DEFAULT_ROLLUP_ADDRESS;
    let doClaim = false;

    for (let i = 0; i < args.length; i++) {
        if (!args[i].startsWith("-")) {
            if (!inputAddress) {
                inputAddress = args[i];
            } else {
                console.error(`Unexpected extra positional argument: ${args[i]}`);
                process.exit(1);
            }
        }
        if (args[i] === "--file" || args[i] === "-f") { addressFile = args[i + 1]; i++; }
        else if (args[i] === "--keys" || args[i] === "-k") { keysFile = args[i + 1]; i++; }
        else if (args[i] === "--rpc") { rpcUrl = args[i + 1]; i++; }
        else if (args[i] === "--rollup") { rollupAddress = args[i + 1]; i++; }
        else if (args[i] === "--chunk-size" || args[i] === "-s") { claimChunkSize = Number(args[i + 1]); i++; }
        else if (args[i] === "--start") { scanStartOverride = Number(args[i + 1]); i++; }
        else if (args[i] === "--end") { scanEndOverride = Number(args[i + 1]); i++; }
        else if (args[i] === "--only-address") { onlyAddress = args[i + 1]; i++; }
        else if (args[i] === "--concurrency") { concurrency = Number(args[i + 1]); i++; }
        else if (args[i] === "--tx-timeout-secs") { txTimeoutSecs = Number(args[i + 1]); i++; }
        else if (args[i] === "--skip-scan") { skipScan = true; }
        else if (args[i] === "--rescan-all") { rescanAll = true; }
        else if (args[i] === "--watch-rpc") { watchRpcUrl = args[i + 1]; i++; }
        else if (args[i] === "--claim" || args[i] === "-c") { doClaim = true; }
        else if (args[i] === "--help" || args[i] === "-h") {
            printMainHelp();
            process.exit(0);
        } else if (!args[i].startsWith("-")) {
            continue;
        } else {
            console.error(`Unknown option: ${args[i]}`);
            process.exit(1);
        }
    }
    const connection = resolveConnectionOrExit(rpcUrl, rollupAddress);
    rpcUrl = connection.rpcUrl;
    rollupAddress = connection.contractAddress;
    if (!Number.isInteger(claimChunkSize) || claimChunkSize <= 0) {
        console.error(`Invalid --chunk-size: ${claimChunkSize}. Must be a positive integer.`);
        process.exit(1);
    }
    if (scanStartOverride !== null && (!Number.isInteger(scanStartOverride) || scanStartOverride <= 0)) {
        console.error(`Invalid --start: ${scanStartOverride}. Must be a positive integer.`);
        process.exit(1);
    }
    if (scanEndOverride !== null && (!Number.isInteger(scanEndOverride) || scanEndOverride <= 0)) {
        console.error(`Invalid --end: ${scanEndOverride}. Must be a positive integer.`);
        process.exit(1);
    }
    if (scanStartOverride !== null && scanEndOverride !== null && scanStartOverride > scanEndOverride) {
        console.error(`Invalid scan window: --start (${scanStartOverride}) cannot be greater than --end (${scanEndOverride}).`);
        process.exit(1);
    }
    if (onlyAddress) {
        if (!ethers.isAddress(onlyAddress)) {
            console.error(`Invalid --only-address: ${onlyAddress}`);
            process.exit(1);
        }
        onlyAddress = onlyAddress.toLowerCase();
    }
    if (!Number.isInteger(concurrency) || concurrency <= 0) {
        console.error(`Invalid --concurrency: ${concurrency}. Must be an integer > 0.`);
        process.exit(1);
    }
    if (!Number.isFinite(txTimeoutSecs) || txTimeoutSecs <= 0) {
        console.error(`Invalid --tx-timeout-secs: ${txTimeoutSecs}. Must be > 0.`);
        process.exit(1);
    }
    if (skipScan && rescanAll) {
        console.error("Choose one scan mode: --skip-scan or --rescan-all (not both).");
        process.exit(1);
    }
    if (skipScan && (scanStartOverride !== null || scanEndOverride !== null)) {
        console.error("Cannot use --start/--end with --skip-scan.");
        process.exit(1);
    }
    if (rescanAll && (scanStartOverride !== null || scanEndOverride !== null)) {
        console.error("Choose one scan mode: --rescan-all or --start/--end (not both).");
        process.exit(1);
    }

    // Load ABI and addresses
    const { abi } = loadAbiOrExit();
    let addresses = await loadInputAddressesOrExit(inputAddress, addressFile);
    if (addresses.length === 0) { console.error("No valid addresses found."); process.exit(1); }
    if (onlyAddress) {
        if (!addresses.includes(onlyAddress)) {
            console.error(`--only-address not found in provided input set: ${onlyAddress}`);
            process.exit(1);
        }
        addresses = [onlyAddress];
    }

    const provider = new ethers.JsonRpcProvider(rpcUrl);
    const contract = new ethers.Contract(rollupAddress, abi, provider);
    const watchProvider = watchRpcUrl ? new ethers.JsonRpcProvider(watchRpcUrl) : null;

    // Fetch current epoch and reward status (for display)
    const [isClaimable, earliestTs, currentEpoch, proofSubmissionEpochs] = await Promise.all([
        contract.isRewardsClaimable(),
        contract.getEarliestRewardsClaimableTimestamp(),
        contract.getCurrentEpoch(),
        contract.getProofSubmissionEpochs()
    ]);

    const now = Math.floor(Date.now() / 1000);
    const canClaim = isClaimable && now >= Number(earliestTs);
    const maxClaimableEpoch = Number(currentEpoch) - Number(proofSubmissionEpochs) - 1;
    const latestCompleteEpoch = Number(currentEpoch) - 1; // skip current incomplete epoch
    const hasCustomScanWindow = scanStartOverride !== null || scanEndOverride !== null;
    console.log(`Current Epoch  : ${currentEpoch}`);
    console.log(`Proof window   : ${proofSubmissionEpochs} epochs`);
    console.log(`Max claim epoch: ${maxClaimableEpoch >= 0 ? maxClaimableEpoch : "none yet"}`);
    console.log(`Rewards enabled: ${isClaimable}`);
    console.log(`Earliest claim : ${new Date(Number(earliestTs) * 1000).toISOString()}`);
    console.log(`Claim ready    : ${canClaim ? "YES" : "NO - scanning only"}`);

    // ========== PHASE 1: SCAN ==========
    const state = loadState();

    if (skipScan) {
        console.log("\nSkipping scan phase (--skip-scan). Using existing claim_state.json.\n");
    } else if (hasCustomScanWindow) {
        const uiStart = scanStartOverride ?? 1;
        const uiEnd = scanEndOverride ?? latestCompleteEpoch;
        console.log(`\nCustom scan mode: epochs ${uiStart} to ${uiEnd} (clamped to latest complete epoch ${latestCompleteEpoch}).\n`);
    } else if (rescanAll) {
        console.log(`\nFull rescan mode (--rescan-all): rebuilding unclaimed state from epoch 1 for ${addresses.length} addresses...\n`);
    } else {
        console.log(`\nScanning ${addresses.length} addresses...\n`);
    }

    let grandTotal = 0n;

    for (const addr of addresses) {
        // Initialize state for new addresses or when forcing full rebuild.
        if (!state[addr] || rescanAll) {
            state[addr] = { lastScannedEpoch: 0, unclaimed: [], totalUnclaimed: "0" };
        }
        if (!Array.isArray(state[addr].unclaimed)) {
            state[addr].unclaimed = [];
        }
        state[addr].unclaimed = state[addr].unclaimed
            .map((epoch) => Number(epoch))
            .filter((epoch) => Number.isInteger(epoch) && epoch > 0);
        const knownUnclaimed = new Set(state[addr].unclaimed);

        if (skipScan) {
            const existing = ethers.parseEther(state[addr].totalUnclaimed || "0");
            grandTotal += existing;
            const epochCount = state[addr].unclaimed.length;
            if (epochCount > 0) {
                console.log(`  ${addr} - scan skipped, ${epochCount} unclaimed epochs (${state[addr].totalUnclaimed} AZTEC)`);
            } else {
                console.log(`  ${addr} - scan skipped, no unclaimed epochs in state`);
            }
            continue;
        }

        const lastScanned = state[addr].lastScannedEpoch;
        const scanStart = scanStartOverride !== null ? scanStartOverride : (rescanAll ? 1 : (lastScanned + 1));
        const scanEndForAddress = scanEndOverride !== null
            ? Math.min(scanEndOverride, latestCompleteEpoch)
            : latestCompleteEpoch;

        if (scanStart > scanEndForAddress) {
            const existing = ethers.parseEther(state[addr].totalUnclaimed || "0");
            grandTotal += existing;
            const epochCount = state[addr].unclaimed.length;
            if (epochCount > 0) {
                console.log(`  ${addr} - no new epochs in selected window, ${epochCount} unclaimed epochs (${state[addr].totalUnclaimed} AZTEC)`);
            } else {
                console.log(`  ${addr} - no new epochs in selected window`);
            }
            continue;
        }

        console.log(`  ${addr} - scanning epochs ${scanStart} to ${scanEndForAddress}...`);
        let newFound = 0;
        let newReward = 0n;

        // Scan new epochs in batches of 50
        const batchSize = 50;
        for (let e = scanStart; e <= scanEndForAddress; e += batchSize) {
            const batch = [];
            for (let b = e; b < Math.min(e + batchSize, scanEndForAddress + 1); b++) {
                batch.push(b);
            }

            const results = await Promise.all(batch.map(async (epoch) => {
                const [hasClaimed, reward] = await Promise.all([
                    contract.getHasClaimed(addr, epoch),
                    contract.getSpecificProverRewardsForEpoch(epoch, addr)
                ]);
                return { epoch, hasClaimed, reward };
            }));

            for (const { epoch, hasClaimed, reward } of results) {
                if (!hasClaimed && reward > 0n && !knownUnclaimed.has(epoch)) {
                    state[addr].unclaimed.push(epoch);
                    knownUnclaimed.add(epoch);
                    newReward += reward;
                    newFound++;
                }
            }

            // Save state after each batch (resumable on interruption)
            if (!hasCustomScanWindow) {
                state[addr].lastScannedEpoch = batch[batch.length - 1];
            }
            const prevTotal = ethers.parseEther(state[addr].totalUnclaimed || "0");
            state[addr].totalUnclaimed = ethers.formatEther(prevTotal + newReward);
            saveState(state);
            newReward = 0n; // reset since it's been added to totalUnclaimed
        }

        if (!hasCustomScanWindow) {
            state[addr].lastScannedEpoch = scanEndForAddress;
        }
        saveState(state);

        const addrTotal = ethers.parseEther(state[addr].totalUnclaimed || "0");
        grandTotal += addrTotal;

        if (state[addr].unclaimed.length > 0) {
            console.log(`    New epochs found : ${newFound}`);
            console.log(`    Total unclaimed  : ${state[addr].unclaimed.length} epochs (${state[addr].totalUnclaimed} AZTEC)`);
        } else {
            console.log(`    No rewards found`);
        }
    }

    // ========== SUMMARY ==========
    console.log(`\n========== SCAN SUMMARY ==========`);
    let addrsWithRewards = 0;
    for (const addr of addresses) {
        if (state[addr]?.unclaimed.length > 0) {
            addrsWithRewards++;
            console.log(`  ${addr}: ${state[addr].unclaimed.length} epochs, ${state[addr].totalUnclaimed} AZTEC`);
        }
    }
    console.log(`----------------------------------`);
    console.log(`Addresses with rewards : ${addrsWithRewards}/${addresses.length}`);
    console.log(`Grand total            : ${ethers.formatEther(grandTotal)} AZTEC`);
    console.log(`State saved to         : ${STATE_FILE}`);
    console.log(`==================================\n`);

    // ========== PHASE 2: CLAIM ==========
    if (!doClaim) {
        if (!canClaim) {
            console.log("Rewards not claimable yet. Run again later with --claim when the window opens.");
        } else {
            console.log("Scan complete. Use --claim with --keys to send transactions.");
        }
        return;
    }

    if (!canClaim) {
        console.log("Cannot claim yet - rewards are not enabled. Scan results saved for when the window opens.");
        return;
    }

    // Load and validate private keys
    const signerMap = new Map();
    const resolvedKeysFile = path.resolve(keysFile);
    if (!fs.existsSync(resolvedKeysFile)) {
        console.error(`Error: Keys file not found: ${resolvedKeysFile}`);
        process.exit(1);
    }
    const keys = await loadLines(resolvedKeysFile);
    if (keys.length !== addresses.length) {
        console.error(`Error: Mismatch - ${addresses.length} addresses but ${keys.length} keys.`);
        process.exit(1);
    }
    for (let i = 0; i < addresses.length; i++) {
        const pk = keys[i].startsWith("0x") ? keys[i] : `0x${keys[i]}`;
        try {
            const wallet = new ethers.Wallet(pk, provider);
            const walletAddr = wallet.address.toLowerCase();
            if (walletAddr !== addresses[i]) {
                console.error(`Error: Key on line ${i + 1} derives ${walletAddr}, expected ${addresses[i]}`);
                process.exit(1);
            }
            signerMap.set(addresses[i], wallet);
        } catch (e) {
            console.error(`Error: Invalid private key on line ${i + 1}: ${e.message}`);
            process.exit(1);
        }
    }
    console.log(`Loaded ${signerMap.size} key-address pairs.\n`);

    const updateClaimStateForAddress = async (addr, originalEpochs, removeFromState) => {
        if (removeFromState.size === 0) {
            console.log(`  No successful claims for ${addr}; state unchanged.`);
            return;
        }
        state[addr].unclaimed = originalEpochs.filter((epoch) => !removeFromState.has(epoch));
        if (state[addr].unclaimed.length === 0) {
            state[addr].totalUnclaimed = "0";
        } else {
            state[addr].totalUnclaimed = await recomputeTotalUnclaimed(contract, addr, state[addr].unclaimed);
        }
        saveState(state);
        console.log(`  Updated state: ${state[addr].unclaimed.length} epochs remain`);
    };

    const processOneAddress = async (addr) => {
        const allEpochs = state[addr]?.unclaimed || [];
        if (allEpochs.length === 0) return;
        const epochs = allEpochs.filter((e) => e <= maxClaimableEpoch);
        const deferred = allEpochs.length - epochs.length;
        if (epochs.length === 0) {
            if (deferred > 0) {
                console.log(`Claiming for ${addr}: skipped (${deferred} epochs are too recent; retry next epoch window)`);
            }
            return;
        }

        const wallet = signerMap.get(addr);
        const signedContract = new ethers.Contract(rollupAddress, abi, wallet);
        const totalChunks = chunkArray(epochs, claimChunkSize).length;
        console.log(`Claiming for ${addr} (${epochs.length} claimable epochs in ${totalChunks} chunks of up to ${claimChunkSize}${deferred > 0 ? `, ${deferred} deferred` : ""})...`);
        const result = await executeClaimChunks({
            addr,
            epochs,
            claimChunkSize,
            contract,
            signedContract,
            txTimeoutMs: txTimeoutSecs * 1000,
            watchProvider
        });

        await updateClaimStateForAddress(addr, allEpochs, result.removeFromState);
    };

    // Address-level concurrency to avoid one slow address blocking all progress.
    const queue = [...addresses];
    const workers = Array.from({ length: Math.min(concurrency, queue.length) }, async () => {
        while (queue.length) {
            const addr = queue.shift();
            try {
                await processOneAddress(addr);
            } catch (e) {
                console.error(`Address ${addr} failed: ${e.message}`);
            }
        }
    });
    await Promise.all(workers);

    console.log("\nDone.");
}

main().catch((error) => {
    console.error(`Error: ${error.message || String(error)}`);
    process.exit(1);
});
