# On-Chain Multisig Solution Architecture

## Overview

This document describes the architecture of an ARC-55 compliant on-chain multisig contract that enables secure, collaborative transaction signing and execution on the Algorand blockchain. The solution allows multiple parties to collectively sign and store transactions before broadcasting them to the network.

## High-Level Design

```
┌─────────────────────────────────────────────────────────────┐
│         On-Chain Multisig Contract (ARC-55)                 │
├─────────────────────────────────────────────────────────────┤
│                                                               │
│  ┌──────────────────────────────────────────────────────┐   │
│  │  Global State                                        │   │
│  │  - nonce (multisig setup status)                    │   │
│  │  - threshold (signatures required)                   │   │
│  │  - signers[0..15] (up to 16 authorized signers)      │   │
│  └──────────────────────────────────────────────────────┘   │
│                                                               │
│  ┌──────────────────────────────────────────────────────┐   │
│  │  Box Storage (Dynamic)                              │   │
│  │  ┌─────────────────────────────────────────────────┐ │   │
│  │  │ Transaction Boxes                              │ │   │
│  │  │ Key: "txn:<group_nonce>:<index>"              │ │   │
│  │  │ Value: encoded transaction bytes               │ │   │
│  │  └─────────────────────────────────────────────────┘ │   │
│  │                                                      │   │
│  │  ┌─────────────────────────────────────────────────┐ │   │
│  │  │ Signature Boxes                                │ │   │
│  │  │ Key: "sig:<group_nonce>:<signer_address>"    │ │   │
│  │  │ Value: concatenated signature bytes (64*N)     │ │   │
│  │  └─────────────────────────────────────────────────┘ │   │
│  │                                                      │   │
│  │  ┌─────────────────────────────────────────────────┐ │   │
│  │  │ Metadata Boxes                                 │ │   │
│  │  │ Key: "meta:<group_nonce>"                     │ │   │
│  │  │ Value: group size (uint16)                     │ │   │
│  │  └─────────────────────────────────────────────────┘ │   │
│  └──────────────────────────────────────────────────────┘   │
│                                                               │
└─────────────────────────────────────────────────────────────┘
```

## State Management

### Global State

The contract maintains configuration data in global state:

```
┌──────────────────────────────────┐
│     Global State (6 uint64)       │
│     (6 byte-slices)               │
├──────────────────────────────────┤
│ nonce: uint64                     │
│ ├─ Counter for setup             │
│ ├─ Used to prevent re-init       │
│ └─ Increments after setup        │
├──────────────────────────────────┤
│ threshold: uint64                 │
│ ├─ Minimum signatures needed     │
│ ├─ Example: 3 for 3-of-4         │
│ └─ Range: 1 to 16                │
├──────────────────────────────────┤
│ signer_0 to signer_3: bytes      │
│ ├─ Algorand address (32 bytes)   │
│ ├─ Up to 4 signers stored here   │
│ └─ Additional signers in boxes   │
└──────────────────────────────────┘
```

**Example State After Setup:**
```
nonce        = 1              (setup complete)
threshold    = 3              (3-of-4 required)
signer_0     = "ALICE_ADDR"
signer_1     = "BOB_ADDR"
signer_2     = "CHARLIE_ADDR"
signer_3     = "DAVE_ADDR"
```

### Box Storage

The contract uses boxes for dynamic storage of transactions and signatures. Boxes provide:
- ✅ Flexible storage without fixed schema limits
- ✅ Per-byte rental cost (key + value)
- ✅ Lifecycle tied to minimum balance requirements (MBR)

#### Box Structure

##### Transaction Boxes

Store the actual transaction bytes to be signed:

```
┌─────────────────────────────────────────────────────┐
│ Box: "txn:group_nonce:0"                            │
├─────────────────────────────────────────────────────┤
│ Key: "txn:<group_nonce>:<index>"  (variable length) │
│ Value: Transaction encoded bytes   (256+ bytes)     │
│                                                     │
│ Contains:                                           │
│ ├─ Transaction type (pay, axfer, etc)              │
│ ├─ Sender (multisig address)                       │
│ ├─ Receiver                                         │
│ ├─ Amount                                           │
│ ├─ Group ID (assigned atomically)                  │
│ ├─ Note/metadata                                    │
│ └─ All transaction parameters                      │
│                                                     │
│ Size: ~200-300 bytes per transaction               │
└─────────────────────────────────────────────────────┘

┌─────────────────────────────────────────────────────┐
│ Box: "txn:group_nonce:1" ... "txn:group_nonce:9"   │
│ (Multiple transactions in a group)                  │
└─────────────────────────────────────────────────────┘

Cost Formula:
MBR_cost = 2,500 (base) + 400 * (key_size + value_size)
Example: txn of 256 bytes with key "txn:nonce:0" (14 bytes)
         MBR = 2,500 + 400 * (14 + 256) = 2,500 + 108,000 = 110,500 µALGO
```

##### Signature Boxes

Store signatures collected from signers:

```
┌──────────────────────────────────────────────────────┐
│ Box: "sig:group_nonce:ALICE_ADDRESS"                │
├──────────────────────────────────────────────────────┤
│ Key: "sig:<group_nonce>:<signer_address>"  (64 bytes)│
│ Value: Concatenated signatures (64 bytes * N)       │
│                                                      │
│ Contains:                                            │
│ ├─ Signature 1 (64 bytes from signer 0)            │
│ ├─ Signature 2 (64 bytes from signer 1)            │
│ └─ Signature 3 (64 bytes from signer 2)            │
│                                                      │
│ Layout (if 3 signatures):                           │
│ [sig_0 (64 bytes)][sig_1 (64 bytes)][sig_2 (64 bytes)]
│                                                      │
│ Total: 192 bytes for 3 signatures                   │
└──────────────────────────────────────────────────────┘

Cost Formula:
Example: 3 signatures (192 bytes) with key "sig:nonce:addr" (35 bytes)
         MBR = 2,500 + 400 * (35 + 192) = 2,500 + 90,800 = 93,300 µALGO
```

##### Metadata Box

Tracks the group size to support transaction retrieval:

```
┌─────────────────────────────────────────────────────┐
│ Box: "meta:group_nonce"                             │
├─────────────────────────────────────────────────────┤
│ Key: "meta:<group_nonce>"                           │
│ Value: group_size as uint16 (2 bytes)               │
│                                                     │
│ Usage:                                              │
│ ├─ Stores count of transactions (0-65535)         │
│ ├─ Allows iterating through all transactions       │
│ └─ Clients can fetch: txn:nonce:0 .. txn:nonce:N  │
│                                                     │
│ Example: For group with 10 transactions:            │
│ Value = 10 (uint16 encoding)                        │
└─────────────────────────────────────────────────────┘

Cost Formula:
MBR = 2,500 + 400 * (17 + 2) = 2,500 + 7,600 = 10,100 µALGO
```

## Data Flow

### Phase 1: Setup

```
Client                      Contract                    State
  │                            │                          │
  ├─ arc55Setup()              │                          │
  │  (threshold, signers[])────▶│                          │
  │                            │                          │
  │                            ├─ Check nonce == 0        │
  │                            │  (not already set)       │
  │                            │                          │
  │                            ├─ Store threshold        ◀─┼─ Global State
  │                            │  Store signers          ◀─┼─ Updated
  │                            │  Increment nonce to 1   ◀─┼
  │                            │                          │
  │                       ◀────├─ return app_id           │
  │ (setup complete)           │                          │
```

### Phase 2: Create Transaction Group

```
Signer                      Contract                    Box Storage
  │                            │                          │
  ├─ arc55NewTransactionGroup()│                          │
  │  ()                       ─▶│                          │
  │                            │                          │
  │                            ├─ Generate group_nonce    │
  │                            │  (e.g., hash-based)      │
  │                            │                          │
  │                            ├─ Create "meta:nonce"    ◀─┼─ Box Created
  │                            │  Value = 0 (empty group) │
  │                            │                          │
  │                       ◀────├─ return group_nonce      │
  │ (group ID to use)          │                          │
```

### Phase 3: Add Transactions

```
Client                      Contract                    Box Storage
  │                            │                          │
  ├─ Payment MBR ─────────────▶│ (fee for box storage)    │
  │                            │                          │
  ├─ arc55AddTransaction()      │                          │
  │  (txn_bytes, idx)          │                          │
  │  + MBR payment ────────────▶│                          │
  │                            │                          │
  │                            ├─ Validate:              │
  │                            │  - nonce initialized    │
  │                            │  - sender is signer     │
  │                            │                          │
  │                            ├─ Create "txn:nonce:idx"◀─┼─ Box Created
  │                            │  Store transaction      ◀─┼─ with txn_bytes
  │                            │  Update "meta:nonce"    ◀─┼─ size++
  │                            │                          │
  │                       ◀────├─ return success          │
  │ (next transaction)         │                          │
```

### Phase 4: Collect Signatures

```
Signers                     Contract                    Box Storage
  │                            │                          │
  ├─ Signer1 creates sig ──────▶│ arc55SetSignatures()     │
  │  + Payment MBR ────────────▶│  (group_nonce, sigs[]) ├─┐
  │                            │                         │ │
  │                            ├─ Validate:             │ │
  │                            │  - sender is signer    │ │
  │                            │  - nonce exists        │ │
  │                            │                        │ │
  │                            ├─ Create "sig:nonce:signer"
  │                            │  Store sig bytes       ◀─┼─ Box Created
  │                            │  (64 * signature_count) │ │
  │                       ◀────├─ return success         │ │
  │                            │                        │ │
  ├─ Signer2 creates sig ──────▶│ arc55SetSignatures()  │ │
  │  + Payment MBR ────────────▶│  (different signer)   ├─┤
  │                            │  Creates new sig box  ◀─┼─
  │                       ◀────├─ return success        │
  │                            │                        │
  └─ Signer3 creates sig ──────▶│ arc55SetSignatures()  │
     + Payment MBR ────────────▶│  (threshold met!)     ├─┘
                                │                        │
                                │  Now ready for broadcast
```

### Phase 5: Retrieve and Broadcast

```
Client/Relay                Contract              Network
  │                            │                    │
  ├─ arc55GetTransaction()      │                    │
  │  (nonce, 0..9) ───────────▶│                    │
  │                            │                    │
  │                       ◀────├─ [txn_bytes]       │
  │ (fetch all 10 txns)        │                    │
  │                            │                    │
  ├─ arc55GetSignatures()       │                    │
  │  (nonce, signer) ──────────▶│                    │
  │                            │                    │
  │                       ◀────├─ [sig_bytes]       │
  │ (fetch all sigs)           │                    │
  │                            │                    │
  ├─ Client-side assembly:     │                    │
  │  - Decode txn bytes        │                    │
  │  - Build multisig object   │                    │
  │  - Attach signatures       │                    │
  │  - Create atomic group     │                    │
  │                            │                    │
  └─ Submit to network ────────────────────────────▶│
     (all 10 txns signed)                            │
                                                    ├─ Execute
                                                    ├─ Confirm
                                                    │
```

## Storage Layout Examples

### Example 1: Simple 3-of-4 Multisig

**Setup:**
- 4 signers: Alice, Bob, Charlie, Dave
- Threshold: 3
- Creates 1 transaction group with 2 payments

```
Global State:
┌────────────────────────────────────┐
│ nonce = 1                          │
│ threshold = 3                      │
│ signer_0 = alice_addr (32 bytes)  │
│ signer_1 = bob_addr (32 bytes)    │
│ signer_2 = charlie_addr (32 bytes)│
│ signer_3 = dave_addr (32 bytes)   │
└────────────────────────────────────┘

Box Storage:
┌─────────────────────────────────────────────┐
│ "meta:nonce_123456" → 2 (2 transactions)    │
├─────────────────────────────────────────────┤
│ "txn:nonce_123456:0" → [payment_1_bytes]    │
│   └─ 250 bytes                              │
├─────────────────────────────────────────────┤
│ "txn:nonce_123456:1" → [payment_2_bytes]    │
│   └─ 250 bytes                              │
├─────────────────────────────────────────────┤
│ "sig:nonce_123456:alice_addr" → [sig1]      │
│   └─ 64 bytes (1 signature)                 │
├─────────────────────────────────────────────┤
│ "sig:nonce_123456:bob_addr" → [sig2]        │
│   └─ 64 bytes (1 signature)                 │
├─────────────────────────────────────────────┤
│ "sig:nonce_123456:charlie_addr" → [sig3]    │
│   └─ 64 bytes (1 signature)                 │
└─────────────────────────────────────────────┘

Total MBR Cost:
- Metadata: 2,500 + 400*(17+2) = 10,100
- Txn 1: 2,500 + 400*(25+250) = 112,500
- Txn 2: 2,500 + 400*(25+250) = 112,500
- Sig Alice: 2,500 + 400*(45+64) = 45,100
- Sig Bob: 2,500 + 400*(45+64) = 45,100
- Sig Charlie: 2,500 + 400*(45+64) = 45,100
─────────────────────────────────────
Total: 373,400 µALGO ≈ 0.37 ALGO
```

### Example 2: Large Multisig (10 Transactions, 4 Signers)

**Setup:**
- 4 signers
- Threshold: 3
- 10 payment transactions in one group

```
Box Storage Structure:

Group Metadata:
  "meta:nonce_XYZ" → 10

Transactions (10 total):
  "txn:nonce_XYZ:0" → [250 bytes]
  "txn:nonce_XYZ:1" → [250 bytes]
  "txn:nonce_XYZ:2" → [250 bytes]
  ...
  "txn:nonce_XYZ:9" → [250 bytes]

Signatures (3 signers × 3 signatures each):
  "sig:nonce_XYZ:alice_addr" → [sig1|sig2|sig3] (192 bytes)
  "sig:nonce_XYZ:bob_addr" → [sig1|sig2|sig3] (192 bytes)
  "sig:nonce_XYZ:charlie_addr" → [sig1|sig2|sig3] (192 bytes)

Approximate Sizes:
- Metadata: 10 KB
- Transactions: 10 × 113 KB = 1.13 MB
- Signatures: 3 × 45 KB = 135 KB
─────────────────────────────────
Total Cost: ~1.4 ALGO in MBR

Client-Side Assembly:
1. Retrieve all 10 transaction bytes
2. Retrieve 3 signature blobs
3. Decode transactions
4. Build multisig metadata
5. Attach signatures to first txn
6. Assign group ID
7. Submit all 10 txns atomically
```

## Access Control

### Authorization Checks

```
┌──────────────────────────────────────┐
│     Authorization Hierarchy          │
├──────────────────────────────────────┤
│                                      │
│ ┌──────────────────────────────────┐ │
│ │ Admin-Only                       │ │
│ │ ├─ updateApplication()           │ │
│ │ └─ deleteApplication()           │ │
│ │    (requires: Txn.sender ==      │ │
│ │     Global.creatorAddress)       │ │
│ └──────────────────────────────────┘ │
│                                      │
│ ┌──────────────────────────────────┐ │
│ │ Setup (Once-Only)                │ │
│ │ ├─ arc55Setup()                  │ │
│ │    (requires: nonce == 0)        │ │
│ │    (sets threshold, signers)     │ │
│ └──────────────────────────────────┘ │
│                                      │
│ ┌──────────────────────────────────┐ │
│ │ Signer-Protected                 │ │
│ │ ├─ arc55NewTransactionGroup()    │ │
│ │ ├─ arc55AddTransaction()         │ │
│ │ └─ arc55SetSignatures()          │ │
│ │    (requires: Txn.sender in      │ │
│ │     authorized signers list)     │ │
│ └──────────────────────────────────┘ │
│                                      │
│ ┌──────────────────────────────────┐ │
│ │ Public Read (No Auth)            │ │
│ │ ├─ arc55GetThreshold()           │ │
│ │ ├─ arc55GetTransaction()         │ │
│ │ └─ arc55GetSignatures()          │ │
│ └──────────────────────────────────┘ │
│                                      │
└──────────────────────────────────────┘
```

### Signer Validation

```
When arc55AddTransaction() is called:

1. Check Authorization:
   ┌─────────────────────────────────┐
   │ for i in 0..15:                 │
   │   if global_state[signer_i] == 0:
   │     continue                    │
   │   if global_state[signer_i] == Txn.sender:
   │     ✓ AUTHORIZED               │
   │     proceed to step 2           │
   │                                 │
   │ if not found:                   │
   │   ✗ UNAUTHORIZED                │
   │     fail with error             │
   └─────────────────────────────────┘

2. Check Group Exists:
   ┌─────────────────────────────────┐
   │ if global_state[nonce] == 0:    │
   │   ✗ Group not initialized       │
   │     fail                        │
   └─────────────────────────────────┘

3. Store Transaction:
   ┌─────────────────────────────────┐
   │ Create box:                     │
   │ key = "txn:{nonce}:{index}"    │
   │ value = transaction_bytes       │
   │                                 │
   │ Update metadata:                │
   │ "meta:{nonce}" = size++        │
   └─────────────────────────────────┘
```

## Minimum Balance Requirements (MBR)

The contract tracks MBR costs for clients to fund:

### Transaction Storage

```
arc55MbrTxnIncrease(transactionSize):
  ├─ Input: size of encoded transaction in bytes
  ├─ Calculate: 2,500 + 400 * (key_len + value_len)
  ├─ Key format: "txn:{nonce}:{index}"
  ├─ Key length: varies with nonce, typically 25-30 bytes
  └─ Returns: MBR cost in microAlgos

Example:
  txn_bytes = 256
  key = "txn:nonce_xyz:0" = 24 bytes
  MBR = 2,500 + 400 * (24 + 256)
      = 2,500 + 400 * 280
      = 2,500 + 112,000
      = 114,500 µALGO
```

### Signature Storage

```
arc55MbrSigIncrease(signaturesSize):
  ├─ Input: total size of all signatures in bytes
  ├─ Signatures: 64 bytes per signature
  ├─ Calculate: 2,500 + 400 * (key_len + value_len)
  ├─ Key format: "sig:{nonce}:{signer_address}"
  ├─ Key length: typically 45-50 bytes
  ├─ Value length: 64 * number_of_signatures
  └─ Returns: MBR cost in microAlgos

Example:
  3 signatures = 192 bytes total
  key = "sig:nonce_xyz:ALICE_ADDRESS" = 45 bytes
  MBR = 2,500 + 400 * (45 + 192)
      = 2,500 + 400 * 237
      = 2,500 + 94,800
      = 97,300 µALGO
```

## Transaction Flow Sequence

```
Timeline of Operations:

[Day 1] Alice, Bob, Charlie decide to send 10 payments from multisig account
         └─ Create group: arc55NewTransactionGroup()
            └─ group_nonce = "abc123def456"

[Day 1] Alice adds 10 payment txns to group
         ├─ Pays MBR for each (10 × 0.11 ALGO = 1.1 ALGO)
         └─ Calls arc55AddTransaction() 10 times

[Day 2] Alice reviews transactions, signs all with her private key
         ├─ Generates signature from signed txn bytes
         └─ Calls arc55SetSignatures([sig_alice])
            └─ Pays MBR for signature storage (0.10 ALGO)

[Day 3] Bob reviews, approves, signs
         └─ Calls arc55SetSignatures([sig_bob])
            └─ Pays MBR (0.10 ALGO)

[Day 3] Charlie reviews, approves, signs
         └─ Calls arc55SetSignatures([sig_charlie])
            └─ Threshold MET (3-of-4)!
            └─ Pays MBR (0.10 ALGO)

[Day 4] Relay node or one of signers:
         1. Fetches all 10 txn bytes from contract
         2. Fetches all 3 signature blobs from contract
         3. Assembles multisig transactions client-side
         4. Submits atomic group to network
         └─ Transactions execute successfully

[Day 5] Dave didn't need to sign (threshold was 3)
```

## Security Considerations

### No On-Chain Signature Verification

```
Why signatures are verified OFF-CHAIN:

❌ On-Chain Verification (Not Done):
   - Algorand doesn't have ed25519 verify opcode
   - Would require expensive simulation
   - Impractical for AVM

✅ Off-Chain Verification (Our Approach):
   - Signatures stored as-is in boxes
   - Client assembles multisig structure
   - algosdk verifies multisig format
   - Network validates signatures on broadcast
   
Verification happens at:
1. Client-side: Check signatures are valid format
2. Network-side: Verify signatures match transaction
3. Consensus: All nodes validate signatures
```

### Box Malleability

```
⚠️ Contract doesn't verify transaction correctness:

What's stored:
  ✓ Raw transaction bytes (as-is)
  ✓ Raw signature bytes (as-is)

Contract assumptions:
  ✓ Signers know what they're signing
  ✓ Clients verify before broadcasting
  ✓ Network validates final signatures

Potential scenarios:
  ✓ Client fetches txn, decodes, modifies, re-encodes
    └─ Signature would be invalid on broadcast
    └─ Network rejects transaction

  ✓ Client swaps signatures between groups
    └─ Multisig validation fails
    └─ Network rejects

  ✓ Client creates invalid multisig structure
    └─ Network rejects

  → Network validation is the ultimate check
```

### State Persistence

```
Once set, state cannot be modified:

Setup Phase:
  arc55Setup() sets:
  ├─ nonce = 1 (prevents re-init)
  ├─ threshold
  └─ signers[0..N]

  These values are IMMUTABLE
  └─ no update method

Implications:
  ✓ Signers and threshold fixed forever
  ✓ Contract behavior deterministic
  ✓ No admin override of configuration
  └─ Cannot remove signers or change threshold
```

## Operations Reference

### Setup

```typescript
arc55Setup(threshold: uint64, addresses: Address[])
├─ Validates: nonce == 0 (first time only)
├─ Stores: threshold in global state
├─ Stores: up to 4 addresses in global state
├─ Stores: remaining addresses in boxes if > 4
├─ Sets: nonce = 1 (prevents re-initialization)
└─ Cost: ~5,000 µALGO (small txn)
```

### Transaction Management

```typescript
arc55NewTransactionGroup()
├─ Generates: unique group_nonce
├─ Creates: "meta:{nonce}" box with size=0
└─ Returns: group_nonce for client tracking

arc55AddTransaction(costs: txn, groupNonce: bytes, index: uint64, transaction: bytes)
├─ Validates: sender is registered signer
├─ Validates: group exists (nonce initialized)
├─ Stores: txn bytes in box "txn:{nonce}:{index}"
├─ Updates: "meta:{nonce}" with new size
├─ Requires: costs payment for MBR
└─ Cost: variable based on txn size (0.1-1 ALGO per txn)

arc55RemoveTransaction(groupNonce: bytes, transactionIndex: uint64)
├─ Validates: sender is signer
├─ Removes: transaction box
├─ Updates: metadata
└─ Cost: refund depends on cleanup
```

### Signature Management

```typescript
arc55SetSignatures(costs: txn, groupNonce: bytes, signatures: bytes[])
├─ Validates: sender is registered signer
├─ Validates: group exists
├─ Stores: all sigs in box "sig:{nonce}:{sender_addr}"
│          as concatenated 64-byte chunks
├─ Requires: costs payment for MBR
└─ Cost: variable based on signature count (0.1-0.5 ALGO)

arc55GetSignatures(groupNonce: bytes, signer: Address)
├─ Retrieves: "sig:{nonce}:{signer}" box value
├─ Returns: concatenated signature bytes
├─ Client parses: each 64-byte chunk
└─ Cost: free (read operation)

arc55ClearSignatures(groupNonce: bytes, signer: Address)
├─ Validates: sender == signer or is admin
├─ Removes: signature box
├─ Enables: signer to change/revoke signatures
└─ Cost: minimal
```

### Query Operations

```typescript
arc55GetThreshold()
├─ Returns: minimum signatures required
└─ Cost: free

arc55GetTransaction(groupNonce: bytes, transactionIndex: uint64)
├─ Retrieves: "txn:{nonce}:{index}" box
├─ Returns: raw transaction bytes
└─ Cost: free

arc55GetSignatures(groupNonce: bytes, signer: Address)
├─ Retrieves: all signatures from one signer
├─ Returns: concatenated bytes
└─ Cost: free
```

## Client-Side Assembly

After collecting all pieces from the contract, clients must:

```
1. Decode Transaction Bytes
   ├─ Use algosdk.decodeUnsignedTransaction()
   └─ Get Transaction objects

2. Build Multisig Metadata
   ├─ version = 1
   ├─ threshold = get from contract
   └─ addrs = [signer_0, signer_1, ..., signer_N]

3. Create Multisig Blob
   ├─ algosdk.createMultisigTransaction(txn, metadata)
   └─ Get base multisig structure

4. Append Signatures
   ├─ for each collected signature:
   │  └─ algosdk.appendSignRawMultisigSignature()
   └─ Each signer's address must match configured signers

5. Assign Group ID
   ├─ algosdk.assignGroupID()
   ├─ Apply to all transactions
   └─ Ensures atomic execution

6. Submit to Network
   ├─ Send all transactions
   └─ Network validates signatures
```

## Advantages & Limitations

### Advantages ✅

| Feature | Benefit |
|---------|---------|
| **On-Chain Storage** | Immutable record of all transactions |
| **Flexible Storage** | Boxes support arbitrary transaction types |
| **Multi-Party Coordination** | Multiple signers, configurable threshold |
| **Separation of Concerns** | Signing happens off-chain, verification on-chain |
| **Scalability** | Supports 10+ transactions in single group |
| **Cost Transparent** | MBR costs calculated for client convenience |

### Limitations ⚠️

| Limitation | Impact | Mitigation |
|-----------|--------|-----------|
| **No On-Chain Verification** | Malformed signatures rejected only at network | Clients validate before broadcast |
| **Limited Signer Count** | ~16 signers (4 in global, rest in boxes) | Sufficient for most multisig use cases |
| **Immutable Configuration** | Cannot change threshold/signers | Deploy new contract if changes needed |
| **MBR Costs** | Box storage requires upfront payment | Calculate costs, pay MBR before storing |
| **Transaction Size** | Each txn ~200-300 bytes stored | 10 txns = ~3KB in boxes |

## Testing & Examples

The test suite (`msig.app.algo.e2e.spec.ts`) demonstrates:

1. **Non-Signer Authorization**: Validates that unauthorized accounts cannot create groups
2. **Setup Idempotency**: Ensures setup can only happen once
3. **Multi-Transaction Groups**: Shows storing and retrieving 10 transactions
4. **Signature Collection**: Demonstrates how multiple signers contribute
5. **Threshold Validation**: Verifies 3-of-4 requirement is met before broadcast

Example test scenarios:
- ✅ Alice, Bob, Charlie sign (3/4) → threshold met
- ✅ 10 payments, each with different amount
- ✅ Retrieve all transactions and signatures client-side
- ✅ Assemble multisig structure for broadcast
- ✅ Validate all pieces are available and correct

## Conclusion

This on-chain multisig solution provides a flexible, secure framework for collaborative transaction signing on Algorand. By separating storage (on-chain) from verification (off-chain network validation), it achieves efficiency while maintaining security and auditability.

The architecture leverages ARC-55 patterns and Algorand's unique box storage to enable real-world multisig use cases without requiring on-chain cryptographic verification.
