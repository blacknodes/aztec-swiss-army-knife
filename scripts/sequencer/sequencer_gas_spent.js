const { ethers } = require("ethers");
const fs = require("fs");
const path = require("path");
const readline = require("readline");

const DEFAULT_ROLLUP_ADDRESS = "0x603bb2c05d474794ea97805e8de69bccfb3bca12";
const DEFAULT_DAYS = 7;
const APPROX_L1_BLOCK_TIME_SECS = 12;
const MAX_LOG_RANGE = 45_000;

const ABI_PATH_CANDIDATES = [
    path.join(__dirname, "abi.json"),
    path.join(__dirname, "..", "..", "config", "abi.json")
];

function printHelp() {
    console.log("Usage:");
    console.log("  node sequencer_gas_spent.js --rpc <url> [options]");
    console.log("");
    console.log("Options:");
    console.log("  --rpc <url>          RPC URL (required, or set AZTEC_RPC_URL / ETHEREUM_HOSTS)");
    console.log(`  --rollup <address>   Rollup contract (default: ${DEFAULT_ROLLUP_ADDRESS})`);
    console.log(`  --days <n>           Lookback window in days (default: ${DEFAULT_DAYS})`);
    console.log("  --from-block <n>     Explicit start block (overrides --days)");
    console.log("  --to-block <n>       Explicit end block (default: latest)");
    console.log("  --address <address>  Filter to one sequencer tx sender");
    console.log("  --file <path>        Filter to sender addresses in file (one per line)");
    console.log("  -h, --help           Show this help");
    console.log("");
    console.log("What this script measures:");
    console.log("  Gas spent by tx senders of successful sequencer block submissions");
    console.log("  detected from L2BlockProposed events.");
}

function resolveExistingPath(candidates) {
    for (const candidate of candidates) {
        if (fs.existsSync(candidate)) {
            return candidate;
        }
    }
    return null;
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
        return JSON.parse(fs.readFileSync(abiPath, "utf8"));
    } catch (error) {
        console.error(`Error: Failed to read ABI at ${abiPath}: ${error.message}`);
        process.exit(1);
    }
}

async function loadAddressFile(filePath) {
    const addresses = [];
    const fileStream = fs.createReadStream(filePath);
    const rl = readline.createInterface({ input: fileStream, crlfDelay: Infinity });

    for await (const line of rl) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        if (!ethers.isAddress(trimmed)) {
            console.warn(`Warning: Skipping invalid address: ${trimmed}`);
            continue;
        }
        addresses.push(trimmed.toLowerCase());
    }
    return addresses;
}

function parseIntOrExit(value, flagName) {
    const parsed = Number(value);
    if (!Number.isInteger(parsed) || parsed < 0) {
        console.error(`Error: Invalid ${flagName}: ${value}`);
        process.exit(1);
    }
    return parsed;
}

function parseArgsOrExit() {
    const args = process.argv.slice(2);

    let rpcUrl = process.env.AZTEC_RPC_URL || process.env.ETHEREUM_HOSTS || "";
    let rollupAddress = process.env.AZTEC_ROLLUP_ADDRESS || DEFAULT_ROLLUP_ADDRESS;
    let daysBack = DEFAULT_DAYS;
    let fromBlock = null;
    let toBlock = null;
    let singleAddress = null;
    let filePath = null;

    for (let i = 0; i < args.length; i++) {
        const arg = args[i];
        if (arg === "--rpc") {
            rpcUrl = args[i + 1];
            i++;
        } else if (arg === "--rollup") {
            rollupAddress = args[i + 1];
            i++;
        } else if (arg === "--days") {
            daysBack = parseIntOrExit(args[i + 1], "--days");
            i++;
        } else if (arg === "--from-block") {
            fromBlock = parseIntOrExit(args[i + 1], "--from-block");
            i++;
        } else if (arg === "--to-block") {
            toBlock = parseIntOrExit(args[i + 1], "--to-block");
            i++;
        } else if (arg === "--address") {
            singleAddress = args[i + 1];
            i++;
        } else if (arg === "--file") {
            filePath = args[i + 1];
            i++;
        } else if (arg === "--help" || arg === "-h") {
            printHelp();
            process.exit(0);
        } else {
            console.error(`Error: Unknown option: ${arg}`);
            process.exit(1);
        }
    }

    if (!rpcUrl) {
        console.error("Error: Missing RPC URL. Pass --rpc <url> or set AZTEC_RPC_URL.");
        process.exit(1);
    }
    if (!ethers.isAddress(rollupAddress)) {
        console.error("Error: Invalid rollup address. Pass --rollup <address>.");
        process.exit(1);
    }
    if (daysBack <= 0) {
        console.error("Error: --days must be greater than 0.");
        process.exit(1);
    }
    if (singleAddress && filePath) {
        console.error("Error: Choose one filter mode: --address OR --file.");
        process.exit(1);
    }
    if (singleAddress && !ethers.isAddress(singleAddress)) {
        console.error(`Error: Invalid --address value: ${singleAddress}`);
        process.exit(1);
    }
    if (fromBlock !== null && toBlock !== null && fromBlock > toBlock) {
        console.error("Error: --from-block cannot be greater than --to-block.");
        process.exit(1);
    }

    return {
        rpcUrl,
        rollupAddress,
        daysBack,
        fromBlock,
        toBlock,
        singleAddress: singleAddress ? singleAddress.toLowerCase() : null,
        filePath
    };
}

function formatDay(unixTs) {
    return new Date(unixTs * 1000).toISOString().slice(0, 10);
}

function formatEth(wei) {
    return ethers.formatEther(wei);
}

async function resolveBlockWindow(provider, daysBack, fromBlockArg, toBlockArg) {
    const latestBlock = toBlockArg !== null ? toBlockArg : await provider.getBlockNumber();
    if (fromBlockArg !== null) {
        return { fromBlock: fromBlockArg, toBlock: latestBlock };
    }

    const lookbackBlocks = Math.ceil((daysBack * 86400) / APPROX_L1_BLOCK_TIME_SECS);
    const fromBlock = Math.max(0, latestBlock - lookbackBlocks);
    return { fromBlock, toBlock: latestBlock };
}

async function fetchProposedEventsInChunks(contract, fromBlock, toBlock) {
    const filter = contract.filters.L2BlockProposed();
    const events = [];
    for (let start = fromBlock; start <= toBlock; start += MAX_LOG_RANGE) {
        const end = Math.min(toBlock, start + MAX_LOG_RANGE - 1);
        const batch = await contract.queryFilter(filter, start, end);
        events.push(...batch);
    }
    return events;
}

async function main() {
    const {
        rpcUrl,
        rollupAddress,
        daysBack,
        fromBlock: fromBlockArg,
        toBlock: toBlockArg,
        singleAddress,
        filePath
    } = parseArgsOrExit();

    const abi = loadAbiOrExit();
    const provider = new ethers.JsonRpcProvider(rpcUrl);
    const contract = new ethers.Contract(rollupAddress, abi, provider);

    let addressFilterSet = null;
    if (singleAddress) {
        addressFilterSet = new Set([singleAddress]);
    } else if (filePath) {
        const resolvedPath = path.resolve(filePath);
        if (!fs.existsSync(resolvedPath)) {
            console.error(`Error: Address file not found: ${resolvedPath}`);
            process.exit(1);
        }
        const loaded = await loadAddressFile(resolvedPath);
        addressFilterSet = new Set(loaded);
    }

    const { fromBlock, toBlock } = await resolveBlockWindow(provider, daysBack, fromBlockArg, toBlockArg);

    console.log("Sequencer Submission Gas Report");
    console.log(`Rollup: ${rollupAddress}`);
    console.log(`Block range: ${fromBlock} -> ${toBlock}`);
    if (addressFilterSet) {
        console.log(`Sender filter size: ${addressFilterSet.size}`);
    } else {
        console.log("Sender filter: none (all submitters)");
    }
    console.log("---------------------------------------------------");

    const events = await fetchProposedEventsInChunks(contract, fromBlock, toBlock);
    console.log(`L2BlockProposed events found: ${events.length}`);

    if (events.length === 0) {
        console.log("No block submissions in selected range.");
        return;
    }

    const blockTsCache = new Map();
    const txSenderCache = new Map();

    const totals = {
        txCount: 0,
        gasUsed: 0n,
        gasCost: 0n
    };

    const bySender = new Map();
    const byDay = new Map();

    const BATCH_SIZE = 50;
    let processedEvents = 0;
    for (let i = 0; i < events.length; i += BATCH_SIZE) {
        const batch = events.slice(i, i + BATCH_SIZE);
        await Promise.all(batch.map(async (event) => {
            try {
                let sender = txSenderCache.get(event.transactionHash);
                if (!sender) {
                    const tx = await provider.getTransaction(event.transactionHash);
                    sender = (tx?.from || "").toLowerCase();
                    if (sender) {
                        txSenderCache.set(event.transactionHash, sender);
                    }
                }
                if (!sender) return;

                if (addressFilterSet && !addressFilterSet.has(sender)) return;

                const receipt = await provider.getTransactionReceipt(event.transactionHash);

                let ts = blockTsCache.get(event.blockNumber);
                if (!ts) {
                    const block = await provider.getBlock(event.blockNumber);
                    ts = block.timestamp;
                    blockTsCache.set(event.blockNumber, ts);
                }

                const gasUsed = receipt.gasUsed;
                const gasPrice = receipt.gasPrice ?? receipt.effectiveGasPrice ?? 0n;
                const gasCost = gasUsed * gasPrice;
                const day = formatDay(ts);

                totals.txCount += 1;
                totals.gasUsed += gasUsed;
                totals.gasCost += gasCost;

                const senderAgg = bySender.get(sender) || { txCount: 0, gasUsed: 0n, gasCost: 0n };
                senderAgg.txCount += 1;
                senderAgg.gasUsed += gasUsed;
                senderAgg.gasCost += gasCost;
                bySender.set(sender, senderAgg);

                const dayAgg = byDay.get(day) || { txCount: 0, gasUsed: 0n, gasCost: 0n };
                dayAgg.txCount += 1;
                dayAgg.gasUsed += gasUsed;
                dayAgg.gasCost += gasCost;
                byDay.set(day, dayAgg);
            } catch {
                // Ignore failed lookups for individual txs.
            } finally {
                processedEvents += 1;
                if (processedEvents % 5000 === 0 || processedEvents === events.length) {
                    process.stdout.write(`Processed events: ${processedEvents}/${events.length}\r`);
                }
            }
        }));
    }
    process.stdout.write("\n");

    if (totals.txCount === 0) {
        console.log("No matching sequencer submissions after sender filtering.");
        return;
    }

    console.log("");
    console.log("Summary");
    console.log(`- Submission txs: ${totals.txCount}`);
    console.log(`- Gas used: ${totals.gasUsed.toString()}`);
    console.log(`- Gas spent (ETH): ${formatEth(totals.gasCost)}`);
    if (totals.gasUsed > 0n) {
        const avgGasPrice = totals.gasCost / totals.gasUsed;
        console.log(`- Avg gas price (gwei): ${ethers.formatUnits(avgGasPrice, "gwei")}`);
    }

    console.log("");
    console.log("Daily");
    console.log(`${"Date".padEnd(12)} | ${"Tx".padStart(6)} | ${"Gas Used".padStart(15)} | ${"ETH Spent".padStart(18)}`);
    console.log("-".repeat(60));
    const dayRows = Array.from(byDay.entries()).sort(([a], [b]) => a.localeCompare(b));
    for (const [day, stats] of dayRows) {
        console.log(
            `${day.padEnd(12)} | ${String(stats.txCount).padStart(6)} | ${stats.gasUsed.toString().padStart(15)} | ${formatEth(stats.gasCost).padStart(18)}`
        );
    }

    console.log("");
    console.log("By Sender");
    console.log(`${"Sender".padEnd(44)} | ${"Tx".padStart(6)} | ${"ETH Spent".padStart(18)}`);
    console.log("-".repeat(76));
    const senderRows = Array.from(bySender.entries())
        .sort((a, b) => (a[1].gasCost > b[1].gasCost ? -1 : 1));
    for (const [sender, stats] of senderRows) {
        console.log(
            `${sender.padEnd(44)} | ${String(stats.txCount).padStart(6)} | ${formatEth(stats.gasCost).padStart(18)}`
        );
    }
}

main().catch((error) => {
    console.error(`Error: ${error.message || String(error)}`);
    process.exit(1);
});
