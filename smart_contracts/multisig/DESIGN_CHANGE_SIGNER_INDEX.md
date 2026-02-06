# Design Change: Per-Signer Encrypted Transaction Storage

## Summary

The contract has been updated to support **per-signer encrypted transactions**. When transactions are encrypted by the admin using each signer's individual public key (ECDH), the resulting ciphertexts are different for each signer. The contract now includes a `signer_index` in the `TransactionGroup` type to distinguish between different signer versions.

## Problem Addressed

### Original Design Issue

```
Without signer_index:
Box key: "txn:{nonce}:{txn_index}"

When admin encrypts transaction #0 for Alice:
  "txn:group_123:0" → encrypted_by_alice_key

When admin encrypts transaction #0 for Bob:
  "txn:group_123:0" → encrypted_by_bob_key  ← OVERWRITES Alice's version!

Result: Only the last signer's version is stored
```

### New Solution

```
With signer_index:
Box key: "txn:{nonce}:{txn_index}:{signer_index}"

When admin encrypts transaction #0 for Alice (index 0):
  "txn:group_123:0:0" → encrypted_by_alice_key

When admin encrypts transaction #0 for Bob (index 1):
  "txn:group_123:0:1" → encrypted_by_bob_key  ← Separate storage!

When admin encrypts transaction #0 for Charlie (index 2):
  "txn:group_123:0:2" → encrypted_by_charlie_key

Result: Each signer can retrieve their own version
```

## Changes Made to Contract

### 1. Updated `TransactionGroup` Type

**File**: `contract.algo.ts`, lines 4-11

```typescript
type TransactionGroup = {
    nonce: uint64,                  // Transaction group identifier
    index: Uint8,                   // Transaction position (0-9)
    signer_index: Uint8             // ★ NEW: Signer position (0-15)
};
```

**Why**: Box key now includes signer index: `{nonce}:{txn_index}:{signer_index}`

### 2. Updated `arc55_getTransaction()` Method

**File**: `contract.algo.ts`, lines 174-188

**Before:**
```typescript
arc55_getTransaction(transactionGroup: uint64, transactionIndex: Uint8): bytes
```

**After:**
```typescript
arc55_getTransaction(
  transactionGroup: uint64,
  transactionIndex: Uint8,
  signerIndex: Uint8              // ★ NEW: Must specify which signer's version
): bytes
```

**Usage:**
```typescript
// Alice (signer 0) retrieves transaction 2 for group 123
const txn = contract.arc55_getTransaction(123, 2, 0)

// Bob (signer 1) retrieves the SAME transaction 2, but gets his version
const txn = contract.arc55_getTransaction(123, 2, 1)
```

### 3. Updated `arc55_addTransaction()` Method

**File**: `contract.algo.ts`, lines 355-426

**Before:**
```typescript
arc55_addTransaction(
  costs: gtxn.PaymentTxn,
  transactionGroup: uint64,
  index: Uint8,
  transaction: bytes
): void
```

**After:**
```typescript
arc55_addTransaction(
  costs: gtxn.PaymentTxn,
  transactionGroup: uint64,
  index: Uint8,
  signerIndex: Uint8,             // ★ NEW: Which signer this version is for
  transaction: bytes
): void
```

**Admin Workflow:**
```typescript
// Admin encrypts transaction 0 for each signer
const txn0Bytes = transactionToSign.toByte()

// Encrypt for Alice (index 0)
const encrypted_for_alice = ECDH_encrypt(txn0Bytes, alice_pubkey)
await contract.arc55_addTransaction(
  costs,
  groupNonce,
  0,              // transaction index
  0,              // ★ signer index = Alice
  encrypted_for_alice
)

// Encrypt for Bob (index 1)  
const encrypted_for_bob = ECDH_encrypt(txn0Bytes, bob_pubkey)
await contract.arc55_addTransaction(
  costs,
  groupNonce,
  0,              // same transaction index
  1,              // ★ signer index = Bob
  encrypted_for_bob
)

// Encrypt for Charlie (index 2)
const encrypted_for_charlie = ECDH_encrypt(txn0Bytes, charlie_pubkey)
await contract.arc55_addTransaction(
  costs,
  groupNonce,
  0,              // same transaction index
  2,              // ★ signer index = Charlie
  encrypted_for_charlie
)
```

### 4. Updated `arc55_removeTransaction()` Method

**File**: `contract.algo.ts`, lines 441-480

**Before:**
```typescript
arc55_removeTransaction(transactionGroup: uint64, index: Uint8): void
```

**After:**
```typescript
arc55_removeTransaction(
  transactionGroup: uint64,
  index: Uint8,
  signerIndex: Uint8              // ★ NEW: Which signer's version to remove
): void
```

**MBR Refund Update:**
```typescript
// Updated key size calculation:
// Old: uint64 (8) + Uint8 (1) = 9 bytes
// New: uint64 (8) + Uint8 (1) + Uint8 (1) = 10 bytes
const mbrTxnDecrease: uint64 = (2500) + (400 * (10 + txnLength))
```

### 5. Updated `arc55_mbrTxnIncrease()` Method

**File**: `contract.algo.ts`, lines 248-265

**Before:**
```typescript
// Key size: 9 bytes
const mbrTxnRequired: uint64 = (2500) + (400 * (9 + transactionSize))
```

**After:**
```typescript
// Key size: 10 bytes (added signer_index byte)
const mbrTxnRequired: uint64 = (2500) + (400 * (10 + transactionSize))
```

## Box Storage Layout

### Example: 3-Transaction Group, 3 Signers

**Before (Single Version Per Transaction):**
```
"txn:group_123:0" → transaction_0_bytes
"txn:group_123:1" → transaction_1_bytes
"txn:group_123:2" → transaction_2_bytes
```

**After (Per-Signer Encrypted Versions):**
```
// Transaction 0, Alice's version (signer 0)
"txn:group_123:0:0" → encrypted_0_for_alice

// Transaction 0, Bob's version (signer 1)
"txn:group_123:0:1" → encrypted_0_for_bob

// Transaction 0, Charlie's version (signer 2)
"txn:group_123:0:2" → encrypted_0_for_charlie

// Transaction 1, Alice's version
"txn:group_123:1:0" → encrypted_1_for_alice

// Transaction 1, Bob's version
"txn:group_123:1:1" → encrypted_1_for_bob

// Transaction 1, Charlie's version
"txn:group_123:1:2" → encrypted_1_for_charlie

// ... and so on for transaction 2
```

**Total Boxes for 3 Transactions × 3 Signers:**
- 9 transaction boxes (3 × 3)
- 3 signature boxes (one per signer)
- 1 metadata box
- **Total: 13 boxes** (vs. 4 boxes in unencrypted case)

## MBR Cost Impact

### Per-Transaction MBR Increase

With one additional byte in the box key:

```
MBR = 2,500 + 400 * (key_size + value_size)

Old (single version):
key_size = 9 bytes
MBR = 2,500 + 400 * (9 + transaction_size)

New (per-signer):
key_size = 10 bytes
MBR = 2,500 + 400 * (10 + transaction_size)

Difference: 400 * 1 = 400 µALGO per transaction per signer
```

### Example Cost for Small Group

**3 transactions, 3 signers, 250 bytes per transaction:**

```
Per transaction: 2,500 + 400 * (10 + 250) = 2,500 + 104,000 = 106,500 µALGO

Total for group: 3 transactions × 3 signers × 106,500 = 959,500 µALGO ≈ 0.96 ALGO

Without signer separation (3 transactions only):
Total: 3 × (2,500 + 400 * (9 + 250)) = 3 × 103,900 = 311,700 µALGO ≈ 0.31 ALGO

Cost multiplier: 3 signers = 3× storage needed
```

## Encryption Workflow with Per-Signer Storage

### Step 1: Admin Generates Group

```typescript
const groupNonce = await contract.arc55_newTransactionGroup()
// groupNonce = 123
```

### Step 2: Admin Encrypts and Stores for Each Signer

```typescript
const signers = [alice_pubkey, bob_pubkey, charlie_pubkey]
const txn0_bytes = paymentTxn0.toByte()

for (let signerIndex = 0; signerIndex < signers.length; signerIndex++) {
  // Encrypt with each signer's public key
  const encrypted = await ECDH_encrypt(
    txn0_bytes,
    signers[signerIndex],
    admin_private_key
  )
  
  // Store in box: txn:{nonce}:{txn_index}:{signer_index}
  await contract.arc55_addTransaction({
    costs: mbrPayment,
    groupNonce: 123,
    index: 0,                      // transaction index
    signerIndex: signerIndex,      // ★ signer-specific
    transaction: encrypted
  })
}
```

### Step 3: Each Signer Retrieves and Decrypts Their Version

```typescript
// Alice (index 0) retrieves
const encrypted_alice = await contract.arc55_getTransaction(123, 0, 0)
const decrypted_alice = await ECDH_decrypt(
  encrypted_alice,
  alice_private_key
)

// Bob (index 1) retrieves
const encrypted_bob = await contract.arc55_getTransaction(123, 0, 1)
const decrypted_bob = await ECDH_decrypt(
  encrypted_bob,
  bob_private_key
)

// Charlie (index 2) retrieves
const encrypted_charlie = await contract.arc55_getTransaction(123, 0, 2)
const decrypted_charlie = await ECDH_decrypt(
  encrypted_charlie,
  charlie_private_key
)

// All three should decrypt to the same original transaction
assert(decrypted_alice === txn0_bytes)
assert(decrypted_bob === txn0_bytes)
assert(decrypted_charlie === txn0_bytes)
```

## Backward Compatibility

### Migration Path

This change **breaks backward compatibility** with existing contracts. If you have deployed contracts without `signer_index`, you must:

1. **Deploy a new contract** with this updated design
2. **Migrate active groups** by:
   - Fetching transactions from old contract
   - Re-encrypting for each signer with new method
   - Storing in new contract with `signer_index`
3. **Archive old contract** or maintain both temporarily

### Migration Strategy

```typescript
// Old contract method
const txn = oldContract.arc55_getTransaction(nonce, index)

// New contract method (for each signer)
for (let signerIndex = 0; signerIndex < signerCount; signerIndex++) {
  const encrypted = ECDH_encrypt(txn, signers[signerIndex], admin_key)
  await newContract.arc55_addTransaction(
    costs,
    nonce,
    index,
    signerIndex,
    encrypted
  )
}
```

## Testing Considerations

### New Test Scenarios

1. **Per-Signer Retrieval:**
   - Alice retrieves transaction with her index
   - Bob retrieves same transaction with his index
   - Both get different ciphertexts

2. **ECDH Decryption:**
   - Alice decrypts her version successfully
   - Bob decrypts his version successfully
   - Cross-decryption fails (Alice can't decrypt Bob's version)

3. **MBR Calculation:**
   - Verify increased MBR due to larger key (10 vs 9 bytes)
   - Ensure 400 µALGO extra per transaction per signer

4. **Removal:**
   - Remove Alice's version leaves Bob's intact
   - Removing Bob's version refunds correct MBR (10 byte key)

### Example Test

```typescript
test('each signer retrieves their own encrypted version', async () => {
  // Setup
  const groupNonce = await contract.arc55_newTransactionGroup()
  const txnBytes = paymentTxn.toByte()
  
  // Admin encrypts for each signer
  for (let i = 0; i < 3; i++) {
    const encrypted = await encryptor.encryptForSigner(txnBytes, i)
    await contract.arc55_addTransaction({
      costs: mbrPayment,
      groupNonce,
      index: 0,
      signerIndex: i,
      transaction: encrypted
    })
  }
  
  // Each signer retrieves their version
  const alice_encrypted = await contract.arc55_getTransaction(groupNonce, 0, 0)
  const bob_encrypted = await contract.arc55_getTransaction(groupNonce, 0, 1)
  const charlie_encrypted = await contract.arc55_getTransaction(groupNonce, 0, 2)
  
  // Verify they're different (different ECDH ciphertexts)
  expect(alice_encrypted).not.toEqual(bob_encrypted)
  expect(bob_encrypted).not.toEqual(charlie_encrypted)
  
  // Each decrypts to original
  const alice_decrypted = await decryptor.decrypt(alice_encrypted, 0)
  const bob_decrypted = await decryptor.decrypt(bob_encrypted, 1)
  const charlie_decrypted = await decryptor.decrypt(charlie_encrypted, 2)
  
  expect(alice_decrypted).toEqual(txnBytes)
  expect(bob_decrypted).toEqual(txnBytes)
  expect(charlie_decrypted).toEqual(txnBytes)
})
```

## Summary of Changes

| Component | Change | Impact |
|-----------|--------|--------|
| **Type: TransactionGroup** | Added `signer_index: Uint8` | Box keys now 3-part: `{nonce}:{txn_index}:{signer_index}` |
| **Method: arc55_getTransaction()** | Added `signerIndex` param | Signers must specify their index to retrieve |
| **Method: arc55_addTransaction()** | Added `signerIndex` param | Admin stores separate version for each signer |
| **Method: arc55_removeTransaction()** | Added `signerIndex` param | Removal targets specific signer's version |
| **Method: arc55_mbrTxnIncrease()** | Updated key size: 9→10 bytes | MBR increases by 400 µALGO per transaction per signer |
| **Box Key Format** | Old: `{nonce}:{index}` | New: `{nonce}:{index}:{signer_index}` |
| **Storage Multiplier** | 1 version per transaction | N versions per transaction (N = signer count) |

## Next Steps

1. **Update tests** to include `signerIndex` in all method calls
2. **Implement ECDH encryption** in client library using each signer's public key
3. **Update documentation** explaining per-signer encryption workflow
4. **Plan migration** for any existing deployed contracts
5. **Test MBR calculations** with realistic transaction sizes
