# Aztec Swiss Army Knife Guide

This guide explains how to run every current script in this repo.

## 1) Prerequisites

- Node.js 20+ (for `scripts/*/*.js`)
- Python 3.10+ (for `eth_fee_floor_proxy.py`)
- RPC endpoint with archive/log access for the target block ranges
- `abi.json` available in one of:
  - `scripts/prover/abi.json`
  - `config/abi.json`

Install dependencies in repo root:

```bash
npm install
pip install -r requirements.txt
```

## 2) Repository Layout

- `scripts/prover/claim_rewards.js`  
  Main prover scanner + claimer.
- `scripts/prover/check_activity.js`  
  Activity/shares helper.
- `scripts/prover/count_proofs.js`  
  Proof counting / reward analysis.
- `scripts/sequencer/sequencer_gas_spent.js`  
  Gas spent report for sequencer submissions (`L2BlockProposed`).
- `eth_fee_floor_proxy.py`  
  JSON-RPC proxy enforcing `eth_maxPriorityFeePerGas` minimum.
- `config/`  
  Suggested place for `abi.json`, `private_keys.txt`, and address files.
- `docs/`  
  Documentation files.

## 3) Prover Scripts

### 3.1 `claim_rewards.js`

Show help:

```bash
node scripts/prover/claim_rewards.js --help
```

Scan one address:

```bash
node scripts/prover/claim_rewards.js 0xYourAddress \
  --rpc https://your-rpc
```

Scan a file of addresses:

```bash
node scripts/prover/claim_rewards.js --file config/addresses.txt \
  --rpc https://your-rpc \
  --start 900 --end 980
```

Scan + claim:

```bash
node scripts/prover/claim_rewards.js --file config/addresses.txt \
  --rpc https://your-rpc \
  --start 900 --end 980 \
  --claim -k config/private_keys.txt
```

Notes:
- Default rollup is hardcoded in script and can be overridden with `--rollup`.
- RPC is not hardcoded; pass `--rpc` or set `AZTEC_RPC_URL`.
- `claim_state.json` stores scan progress/state.

### 3.2 `check_activity.js`

```bash
node scripts/prover/check_activity.js --help
```

Use this for quick activity/share checks without running claim flow.

### 3.3 `count_proofs.js`

```bash
node scripts/prover/count_proofs.js --rpc https://your-rpc --help
```

Use this to analyze proofs and rewards distribution over selected ranges.

## 4) Sequencer Script

### `sequencer_gas_spent.js`

Show help:

```bash
node scripts/sequencer/sequencer_gas_spent.js --help
```

Last 7 days (all sequencers):

```bash
node scripts/sequencer/sequencer_gas_spent.js --rpc https://your-rpc --days 7
```

Filter to one sequencer:

```bash
node scripts/sequencer/sequencer_gas_spent.js \
  --rpc https://your-rpc \
  --address 0xYourSequencer \
  --days 15
```

Filter from file:

```bash
node scripts/sequencer/sequencer_gas_spent.js \
  --rpc https://your-rpc \
  --file config/sequencer_addresses.txt \
  --days 30
```

## 5) Fee Floor Proxy

### `eth_fee_floor_proxy.py`

Runs a JSON-RPC proxy and floors `eth_maxPriorityFeePerGas` responses.

```bash
python3 eth_fee_floor_proxy.py \
  --listen 0.0.0.0 \
  --port 8546 \
  --upstream http://127.0.0.1:8545 \
  --floor-wei 0x77359400
```

Then point tools/apps to:

```text
http://127.0.0.1:8546
```

## 6) Recommended Config Files

- `config/abi.json`
- `config/private_keys.txt`
- `config/addresses.txt`
- `config/sequencer_addresses.txt`

`private_keys.txt` should map line-by-line to addresses file when using batch claim mode.

## 7) Public Repo Safety Checklist

Before pushing public:

- Remove personal/private RPC endpoints from scripts or docs
- Remove private keys, wallet lists, or sensitive addresses
- Keep only generic examples in docs (`https://your-rpc`)
- Confirm no secrets in shell history files committed by mistake
