# Aztec Swiss Army Knife

A community toolkit for Aztec node operators. Covers prover reward claiming, activity and proof analysis, sequencer gas reporting, and a JSON-RPC fee-floor proxy for better transaction reliability. For detailed usage of every script, see [`docs/guide.md`](docs/guide.md).

Made by **Shubham | BlackNodes**

---

## Contents

**Part 1 — Prover Toolkit**

| Script | Purpose |
|---|---|
| `scripts/prover/claim_rewards.js` | Scan epochs for unclaimed prover rewards and optionally send claim transactions |
| `scripts/prover/check_activity.js` | Check activity scores and shares for prover addresses |
| `scripts/prover/count_proofs.js` | Analyze proof submissions and reward distribution over the last 10 epochs |

**Part 2 — Sequencer Toolkit**

| Script | Purpose |
|---|---|
| `scripts/sequencer/sequencer_gas_spent.js` | Report gas spent by sequencer addresses on `L2BlockProposed` submissions |

**Part 3 — Others**

| Script | Purpose |
|---|---|
| `eth_fee_floor_proxy.py` | JSON-RPC proxy that floors `eth_maxPriorityFeePerGas` responses |

---

## Prerequisites

- **Node.js 20+** for all `.js` scripts
- **Python 3.10+** for `eth_fee_floor_proxy.py`
- An **RPC endpoint** with archive and log access
- `abi.json` placed at `scripts/prover/abi.json` and/or `config/abi.json`

```bash
npm install
# No Python dependencies — eth_fee_floor_proxy.py uses stdlib only
```

---

## Part 1 — Prover Toolkit

### 1. Prover Reward Claimer — `claim_rewards.js`

![Prover Toolkit](config/image.png)

This is the main script. It runs in two phases:

1. **Scan** — queries the rollup contract epoch by epoch to find unclaimed rewards. Progress is saved to `scripts/prover/claim_state.json` so interrupted scans can resume.
2. **Claim** — loads private keys, chunks the unclaimed epochs, and sends `claimProverRewards` transactions. State is updated after each successful claim so retries are safe.

Without `--claim`, the script scans only and prints a summary. No transactions are sent.

#### Single address scan

```bash
node scripts/prover/claim_rewards.js 0xYourAddress --rpc https://your-rpc
```

#### File of addresses, custom epoch range

```bash
node scripts/prover/claim_rewards.js \
  --file config/addresses.txt \
  --rpc https://your-rpc \
  --start 900 --end 980
```

#### Scan + claim

```bash
node scripts/prover/claim_rewards.js \
  --file config/addresses.txt \
  --rpc https://your-rpc \
  --claim \
  --keys config/private_keys.txt
```

#### All options

| Flag | Default | Description |
|---|---|---|
| `<address>` | — | Single prover address to scan |
| `--file, -f <path>` | — | File of addresses, one per line |
| `--rpc <url>` | `$AZTEC_RPC_URL` / `$ETHEREUM_HOSTS` | Ethereum RPC endpoint |
| `--rollup <address>` | `0x603b...ca12` | Rollup contract address |
| `--claim, -c` | off | Send claim transactions (scan-only without this) |
| `--keys, -k <path>` | auto-detected | Private keys file (line N maps to address line N) |
| `--chunk-size, -s <n>` | `50` | Epochs per claim transaction |
| `--start <n>` | last scanned + 1 | Scan from this epoch (inclusive) |
| `--end <n>` | current epoch − 1 | Scan to this epoch (inclusive) |
| `--only-address <a>` | — | Restrict scan+claim to one address from the input set |
| `--concurrency <n>` | `13` | Number of addresses processed in parallel |
| `--tx-timeout-secs <n>` | `180` | Per-transaction confirmation timeout |
| `--skip-scan` | off | Skip scan phase and use existing `claim_state.json` |
| `--rescan-all` | off | Rebuild state from epoch 1 |
| `--watch-rpc <url>` | — | Secondary RPC polled for receipt confirmation |

**Key-to-address pairing:** line 1 of `private_keys.txt` must correspond to line 1 of `addresses.txt`, and so on.

---

### 2. Activity & Shares Check — `check_activity.js`

Quick read-only check of activity scores and share counts. Fetches data from the rollup's booster contract. Useful for monitoring whether provers are staying active before running the full claim flow.

#### Single address

```bash
node scripts/prover/check_activity.js 0xYourAddress --rpc https://your-rpc
```

#### File of addresses

```bash
node scripts/prover/check_activity.js \
  --file config/addresses.txt \
  --rpc https://your-rpc
```

#### What it prints per address

- **Shares** — current share count in the rollup
- **Activity Score** — score used for reward boost calculation
- **Last Active Epoch** — most recent epoch in which the address was active

It also prints the on-chain booster config once at startup (increment, maxScore, max shares `k`, minimum shares).

#### Options

| Flag | Description |
|---|---|
| `<address>` | Single address |
| `--file, -f <path>` | File of addresses |
| `--rpc <url>` | RPC endpoint |
| `--rollup <address>` | Rollup contract (optional override) |

---

### 3. Proof Counter & Reward Analyzer — `count_proofs.js`

Scans `L2ProofVerified` events over the last 25 epochs worth of L1 blocks and reports proof submissions and reward amounts for the last 10 complete epochs.

```bash
node scripts/prover/count_proofs.js --rpc https://your-rpc
```

#### What it reports

- Total `L2ProofVerified` events found in the scan window
- Unique prover addresses
- Per-epoch breakdown:
  - Total proof count
  - Each prover's address, reward amount (in AZTEC), and current ETH balance

#### Options

| Flag | Description |
|---|---|
| `--rpc <url>` | RPC endpoint (required) |
| `--rollup <address>` | Rollup contract (optional override) |

> Requires an archive RPC — it queries historical log ranges.

---

## Part 2 — Sequencer Toolkit

### 4. Sequencer Gas Report — `sequencer_gas_spent.js`

Fetches `L2BlockProposed` events and looks up the transaction sender, gas used, and gas cost for each submission. Aggregates results by day and by sender address.

#### Last 7 days, all sequencers

```bash
node scripts/sequencer/sequencer_gas_spent.js --rpc https://your-rpc --days 7
```

#### Filter to one address

```bash
node scripts/sequencer/sequencer_gas_spent.js \
  --rpc https://your-rpc \
  --address 0xYourSequencer \
  --days 15
```

#### Filter from a file

```bash
node scripts/sequencer/sequencer_gas_spent.js \
  --rpc https://your-rpc \
  --file config/sequencer_addresses.txt \
  --days 30
```

#### Explicit block range

```bash
node scripts/sequencer/sequencer_gas_spent.js \
  --rpc https://your-rpc \
  --from-block 8000000 \
  --to-block 8050000
```

#### Options

| Flag | Default | Description |
|---|---|---|
| `--rpc <url>` | `$AZTEC_RPC_URL` / `$ETHEREUM_HOSTS` | RPC endpoint (required) |
| `--rollup <address>` | `0x603b...ca12` | Rollup contract |
| `--days <n>` | `7` | Lookback window in days |
| `--from-block <n>` | — | Explicit start block (overrides `--days`) |
| `--to-block <n>` | latest | Explicit end block |
| `--address <a>` | — | Filter to one sequencer address |
| `--file <path>` | — | Filter to addresses in file |

#### Output

```
Summary
- Submission txs: 142
- Gas used: 43820000
- Gas spent (ETH): 0.00312
- Avg gas price (gwei): 0.071

Daily
Date         |     Tx |        Gas Used |         ETH Spent
------------------------------------------------------------
2025-01-20   |     21 |       6420000   |       0.000456...

By Sender
Sender                                       |     Tx |         ETH Spent
...
```

---

## Part 3 — Others

### 5. Fee Floor Proxy — `eth_fee_floor_proxy.py`

A lightweight Python JSON-RPC proxy (no third-party dependencies) that sits between your tooling and your Ethereum node. It intercepts `eth_maxPriorityFeePerGas` responses and raises any value below your configured floor — preventing your node software from submitting transactions with an unacceptably low priority fee.

```bash
python3 eth_fee_floor_proxy.py \
  --listen 0.0.0.0 \
  --port 8546 \
  --upstream http://127.0.0.1:8545 \
  --floor-wei 0x77359400
```

Then point your sequencer or other tooling to `http://127.0.0.1:8546` instead of your node directly.

#### Options

| Flag | Default | Description |
|---|---|---|
| `--listen <host>` | `127.0.0.1` | Interface to bind to |
| `--port <n>` | `8546` | Port to listen on |
| `--upstream <url>` | — | Your actual Ethereum RPC (required) |
| `--floor-wei <hex\|int>` | — | Minimum priority fee in wei (required) |
| `--timeout <n>` | `30` | Upstream request timeout in seconds |
| `--quiet` | off | Suppress request logs |

`0x77359400` = 2 Gwei. Adjust to whatever floor your sequencer needs.

Supports both single and batch JSON-RPC requests. All other methods pass through unmodified.

---

## Configuration

### RPC

Never hardcoded. Pass `--rpc <url>` or set one of:

```bash
export AZTEC_RPC_URL=https://your-rpc
# or
export ETHEREUM_HOSTS=https://your-rpc
```

### Rollup contract

Default: `0x603bb2c05d474794ea97805e8de69bccfb3bca12`

Override with `--rollup <address>` on any script.

### ABI

Place `abi.json` at either:
- `scripts/prover/abi.json` ← checked first by prover scripts
- `config/abi.json` ← fallback for all scripts

### Config files layout

```
config/
  abi.json
  addresses.txt           # one prover address per line
  private_keys.txt        # line N corresponds to addresses.txt line N
  sequencer_addresses.txt
```

### State file

`scripts/prover/claim_state.json` — tracks the last scanned epoch and unclaimed epoch list per address. Auto-created on first run. Gitignored.

---