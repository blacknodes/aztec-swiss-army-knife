const { ethers } = require("ethers");
const fs = require("fs");
const path = require("path");

// Configuration
const DEFAULT_ROLLUP_ADDRESS = "0x603bb2c05d474794ea97805e8de69bccfb3bca12";
const ABI_PATH = path.join(__dirname, "abi.json");

function printHelp() {
    console.log("Usage:");
    console.log("  node count_proofs.js [options]");
    console.log("");
    console.log("Options:");
    console.log("  --rpc <url>        RPC URL (or set AZTEC_RPC_URL / ETHEREUM_HOSTS)");
    console.log(`  --rollup <address> Rollup contract (default: ${DEFAULT_ROLLUP_ADDRESS})`);
    console.log("  -h, --help         Show this help");
}

function parseArgs() {
    const args = process.argv.slice(2);
    let rpcUrl = process.env.AZTEC_RPC_URL || process.env.ETHEREUM_HOSTS || "";
    let contractAddress = process.env.AZTEC_ROLLUP_ADDRESS || DEFAULT_ROLLUP_ADDRESS;

    for (let i = 0; i < args.length; i++) {
        if (args[i] === "--rpc") {
            rpcUrl = args[i + 1];
            i++;
        } else if (args[i] === "--rollup") {
            contractAddress = args[i + 1];
            i++;
        } else if (args[i] === "--help" || args[i] === "-h") {
            printHelp();
            process.exit(0);
        } else {
            console.error(`Unknown option: ${args[i]}`);
            process.exit(1);
        }
    }

    if (!rpcUrl) {
        console.error("Error: Missing RPC URL. Pass --rpc <url> or set AZTEC_RPC_URL.");
        process.exit(1);
    }
    if (!ethers.isAddress(contractAddress)) {
        console.error("Error: Invalid rollup address. Pass --rollup <address>.");
        process.exit(1);
    }

    return { rpcUrl, contractAddress };
}

async function main() {
    const { rpcUrl, contractAddress } = parseArgs();
    const provider = new ethers.JsonRpcProvider(rpcUrl);

    let abi;
    try {
        abi = JSON.parse(fs.readFileSync(ABI_PATH, "utf8"));
    } catch (e) {
        console.error(`Error reading ABI from ${ABI_PATH}:`, e.message);
        process.exit(1);
    }

    const contract = new ethers.Contract(contractAddress, abi, provider);

    // ---------------------------------------------------
    // 1. Fetch Contract Constants and Current State
    // ---------------------------------------------------
    console.log("Fetching current epoch and config...");

    // Constants for local calculation
    const genesisTime = Number(await contract.getGenesisTime());
    const slotDuration = Number(await contract.getSlotDuration());
    const epochDuration = Number(await contract.getEpochDuration());
    const currentEpoch = Number(await contract.getCurrentEpoch());

    // Derived values
    const secondsPerEpoch = epochDuration * slotDuration;

    // Convert to blocks (approx 12s per block on Eth mainnet)
    const l1BlockTime = 12;
    const blocksPerEpoch = Math.ceil(secondsPerEpoch / l1BlockTime);
    const searchBlockRange = blocksPerEpoch * 25; // Search last 25 epochs

    console.log(`Current Epoch: ${currentEpoch}`);
    console.log(`Genesis Time: ${genesisTime}`);
    console.log(`Epoch Duration (slots): ${epochDuration}`);
    console.log(`Slot Duration (seconds): ${slotDuration}`);
    console.log(`Estimated Seconds per Epoch: ${secondsPerEpoch}`);
    console.log(`Estimated Blocks search range (25 epochs): ${searchBlockRange}`);

    const startEpoch = Math.max(1, currentEpoch - 10);
    console.log(`Looking for proofs from Epoch ${startEpoch} to ${currentEpoch}`);

    // Fetch current L1 block
    const currentBlock = await provider.getBlockNumber();
    const fromBlock = currentBlock - searchBlockRange;

    console.log(`Scanning L1 blocks from ${fromBlock} to ${currentBlock}...`);

    // Event: L2ProofVerified(uint256 indexed blockNumber, address indexed proverId)
    const filter = contract.filters.L2ProofVerified();
    const events = await contract.queryFilter(filter, fromBlock, currentBlock);

    console.log(`Found ${events.length} L2ProofVerified events. Filtering by epoch...`);

    let proofsInRange = 0;
    const uniqueProvers = new Set();
    const epochProvers = {}; // epoch -> Set(prover)
    const epochProofCounts = {}; // epoch -> count

    const BATCH_SIZE = 20;
    console.log(`Processing ${events.length} events in batches of ${BATCH_SIZE}...`);

    for (let i = 0; i < events.length; i += BATCH_SIZE) {
        const batch = events.slice(i, i + BATCH_SIZE);
        process.stdout.write(`Processing batch ${i / BATCH_SIZE + 1}/${Math.ceil(events.length / BATCH_SIZE)}...\r`);

        await Promise.all(batch.map(async (event) => {
            const prover = event.args[1];

            try {
                // Fetch L1 block to get timestamp
                const block = await event.getBlock();
                const timestamp = block.timestamp;

                // Local Epoch Calculation
                const timeDiff = timestamp - genesisTime;
                if (timeDiff < 0) return;

                const slot = Math.floor(timeDiff / slotDuration);
                const epoch = Math.floor(slot / epochDuration);

                if (epoch >= startEpoch && epoch <= currentEpoch) {
                    proofsInRange++;
                    uniqueProvers.add(prover);

                    if (!epochProvers[epoch]) epochProvers[epoch] = new Set();
                    epochProvers[epoch].add(prover);

                    epochProofCounts[epoch] = (epochProofCounts[epoch] || 0) + 1;
                }
            } catch (err) {
                console.error(`Error processing event at block ${event.blockNumber}:`, err.message);
            }
        }));
    }
    console.log("\nFinished processing events.");

    console.log("\nFetching rewards for provers...");
    const reportData = {}; // epoch -> { totalProofs, provers: [{ address, reward }] }

    // Fetch rewards for each epoch
    for (let epoch = startEpoch; epoch <= currentEpoch; epoch++) {
        const provers = epochProvers[epoch] ? Array.from(epochProvers[epoch]) : [];
        const proofCount = epochProofCounts[epoch] || 0;

        reportData[epoch] = {
            totalProofs: proofCount,
            provers: []
        };

        if (provers.length > 0) {
            console.log(`Fetching rewards for Epoch ${epoch} (${provers.length} provers)...`);

            // Batch reward requests
            for (let i = 0; i < provers.length; i += BATCH_SIZE) {
                const batch = provers.slice(i, i + BATCH_SIZE);
                await Promise.all(batch.map(async (prover) => {
                    try {
                        const [reward, balance] = await Promise.all([
                            contract.getSpecificProverRewardsForEpoch(epoch, prover),
                            provider.getBalance(prover)
                        ]);
                        reportData[epoch].provers.push({
                            address: prover,
                            reward: ethers.formatEther(reward),
                            ethBalance: ethers.formatEther(balance)
                        });
                    } catch (e) {
                        console.error(`Failed to fetch reward for ${prover} at epoch ${epoch}:`, e.message);
                        reportData[epoch].provers.push({
                            address: prover,
                            reward: "Error",
                            ethBalance: "Error"
                        });
                    }
                }));
            }
        }
    }

    console.log("\n---------------------------------------------------");
    console.log(`REPORT: Last 10 Epochs (${startEpoch} - ${currentEpoch})`);
    console.log("---------------------------------------------------");
    console.log(`Total Proofs Submitted: ${proofsInRange}`);
    console.log(`Unique Provers: ${uniqueProvers.size}`);
    console.log("\nBreakdown by Epoch:");

    for (let epoch = startEpoch; epoch <= currentEpoch; epoch++) {
        const data = reportData[epoch];
        console.log(`\nEpoch ${epoch}:`);
        console.log(`  Total Proofs: ${data.totalProofs}`);
        if (data.provers.length > 0) {
            console.log(`  Provers:`);
            data.provers.forEach(p => {
                console.log(`    - ${p.address} (Reward: ${p.reward} Aztec) (ETH: ${p.ethBalance})`);
            });
        } else {
            console.log(`  Provers: None`);
        }
    }
    console.log("---------------------------------------------------");
}

main();
