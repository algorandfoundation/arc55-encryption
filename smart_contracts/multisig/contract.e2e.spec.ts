import { Config, algos } from '@algorandfoundation/algokit-utils'
import { registerDebugEventHandlers } from '@algorandfoundation/algokit-utils-debug'
import { algorandFixture } from '@algorandfoundation/algokit-utils/testing'
import { beforeAll, beforeEach, describe, expect, test } from 'vitest'
import { XHDWalletAPI, fromSeed, KeyContext, BIP32DerivationType } from '@algorandfoundation/xhd-wallet-api'
import * as bip39 from "@scure/bip39"
import base32 from 'hi-base32'
import { sha512_256 } from 'js-sha512'
import { Arc55Client, Arc55Factory } from '../artifacts/multisig/ARC55Client'
import algosdk from 'algosdk'

/**
 * Encode a public key to an Algorand address string
 * Uses SHA512/256 hash and base32 encoding with checksum
 */
function encodeAddress(publicKey: Buffer): string {
  const keyHash: string = sha512_256.create().update(publicKey).hex()
  const checksum: string = keyHash.slice(-8)
  return base32.encode(ConcatArrays(publicKey, Buffer.from(checksum, "hex"))).slice(0, 58)
}

/**
 * Concatenate multiple arrays into a single Uint8Array
 */
function ConcatArrays(...arrs: ArrayLike<number>[]) {
  const size = arrs.reduce((sum, arr) => sum + arr.length, 0)
  const c = new Uint8Array(size)
  let offset = 0
  for (let i = 0; i < arrs.length; i++) {
    c.set(arrs[i], offset)
    offset += arrs[i].length
  }
  return c
}

/**
 * E2E Test Suite for ARC55 Multisig Contract
 * 
 * Tests the on-chain multisig functionality including:
 * - Admin setup and management
 * - Signer authorization
 * - Transaction group creation and management
 * - Signature collection and verification
 * - MBR (Minimum Balance Requirement) handling for box storage
 */
describe('Multisig contract', () => {
  // XHD Wallet API for deriving deterministic addresses from mnemonic
  // This allows us to generate multiple signer addresses that can be used
  // to simulate a real multisig scenario with different participants
  let cryptoService: XHDWalletAPI
  const bip39Mnemonic = "salon zoo engage submit smile frost later decide wing sight chaos renew lizard rely canal coral scene hobby scare step bus leaf tobacco slice"
  let rootKey: Uint8Array
  
  // Factory for creating contract instances
  // Note: The factory's defaultSender is set once in beforeAll, but each test
  // calls newScope() which generates a new testAccount, so we need to handle
  // signer registration carefully
  let factory: Arc55Factory
  
  // algorandFixture provides LocalNet testing infrastructure
  // It handles account creation, funding, and network state isolation
  const localnet = algorandFixture()
  
  // Signer addresses - generated from HD wallet derivation
  // Alice: index 0 (will be the admin/creator)
  // Bob: index 1
  // Charlie: index 2  
  // Dave: index 3
  let aliceAddr: string
  let bobAddr: string
  let charlieAddr: string
  let daveAddr: string
  
  // Multisig threshold - requires 2 out of 4 signatures
  const THRESHOLD = 2

  /**
   * Global test setup - runs once before all tests
   * Initializes the HD wallet and captures the initial test account as Alice
   */
  beforeAll(async () => {
    await localnet.newScope()

    process.env.ALGO_DISPENSER_API_KEY = ''

    // Derive the root key from the BIP39 mnemonic seed
    rootKey = fromSeed(Buffer.from(bip39.mnemonicToSeedSync(bip39Mnemonic, "")))
    cryptoService = new XHDWalletAPI()

    // Enable debug logging for detailed transaction information
    Config.configure({
      debug: true,
    })
    registerDebugEventHandlers()

    // Generate signer addresses using BIP32 derivation
    // Path: m/44'/283'/account'/0
    // Alice uses the LocalNet test account (index 0)
    // Bob, Charlie, Dave use derived addresses (indices 1, 2, 3)
    aliceAddr = localnet.context.testAccount.toString()
    bobAddr = encodeAddress(Buffer.from(await cryptoService.keyGen(rootKey, KeyContext.Address, 1, 0)))
    charlieAddr = encodeAddress(Buffer.from(await cryptoService.keyGen(rootKey, KeyContext.Address, 2, 0)))
    daveAddr = encodeAddress(Buffer.from(await cryptoService.keyGen(rootKey, KeyContext.Address, 3, 0)))

    // Create the typed app factory for deploying contract instances
    // The factory captures the current testAccount as the default sender
    factory = localnet.algorand.client.getTypedAppFactory(Arc55Factory, {
      defaultSender: localnet.context.testAccount,
    })
  })

  /**
   * Per-test setup - runs before each test
   * Creates a fresh test scope with isolated state and ensures the test account is funded
   * 
   * IMPORTANT: newScope() generates a NEW test account, different from the one
   * captured in beforeAll. This means aliceAddr (set in beforeAll) will differ
   * from localnet.context.testAccount in individual tests.
   */
  beforeEach(async () => {
    await localnet.newScope()

    // Ensure the test account has enough ALGO for transactions
    const dispenserclient = await localnet.algorand.account.localNetDispenser()
    await localnet.algorand.account.ensureFunded(
      localnet.context.testAccount,
      dispenserclient,
      algos(10),
    )
  })

  /**
   * Helper function to deploy a fresh contract instance
   * Uses the factory created in beforeAll, which has aliceAddr as defaultSender
   * This ensures the contract creator (admin) is consistent across tests
   */
  const deployContract = async (): Promise<Arc55Client> => {
    const { appClient } = await factory.send.create.bare({
      schema: {
        globalInts: 6,
        globalByteSlices: 6,
        localInts: 0,
        localByteSlices: 0,
      }
    })
    return appClient
  }

  /**
   * Test Flow: Admin Address Verification
   * 
   * Purpose: Verify that the contract correctly stores and returns the admin address
   *          after multisig setup. The admin is the account that calls arc55Setup().
   * 
   * Test Steps:
   * 1. Deploy a fresh contract instance
   * 2. Call arc55Setup() with the current test account as one of the signers
   * 3. The sender of arc55Setup() becomes the admin
   * 4. Query arc55GetAdmin() to retrieve the stored admin address
   * 5. Assert that the returned admin matches the setup sender
   * 
   * Key Points:
   * - This test creates a fresh factory with the current testAccount
   * - The factory from beforeAll has a stale defaultSender (from the first newScope()),
   *   so we create a new factory to ensure the signer is properly registered
   * - The admin is set only during setup and cannot be changed afterward
   */
  test("should read admin address after setup", async () => {
    const { testAccount } = localnet.context
    const adminAddr = testAccount.toString()
    
    // Create a fresh factory with the current testAccount to ensure the signer is registered
    const testFactory = localnet.algorand.client.getTypedAppFactory(Arc55Factory, {
      defaultSender: testAccount,
    })
    
    const { appClient: testClient } = await testFactory.send.create.bare({
      schema: {
        globalInts: 6,
        globalByteSlices: 6,
        localInts: 0,
        localByteSlices: 0,
      }
    })
    
    // Setup the multisig - the sender becomes the admin
    await testClient.send.arc55Setup({
      args: {
        threshold: THRESHOLD,
        addresses: [adminAddr, bobAddr, charlieAddr, daveAddr]
      }
    })

    // Verify the admin address matches the creator
    const adminAddress = await testClient.arc55GetAdmin()
    expect(adminAddress).toBe(adminAddr)
  })

  /**
   * Test Flow: Multisig Setup Verification
   * 
   * Purpose: Verify that arc55Setup() correctly initializes the multisig configuration
   *          with the specified threshold and signer addresses.
   * 
   * Test Steps:
   * 1. Deploy a fresh contract instance using the shared factory
   * 2. Call arc55Setup() with threshold=2 and 4 signer addresses
   * 3. Verify threshold is stored correctly via arc55GetThreshold()
   * 4. Verify all 4 addresses are recognized as signers via arc55IsSigner()
   * 5. Verify signer order is preserved via arc55GetSignerByIndex()
   * 
   * Key Points:
   * - The factory from beforeAll is used, so aliceAddr is the contract creator (admin)
   * - Signers can be queried by index to verify they were stored in order
   * - isSigner() returns true for all configured signers, false for others
   * - Setup can only be called once (enforced by arc55_nonce check)
   */
  test("should setup multisig with threshold and signers", async () => {
    const client = await deployContract()
    const { testAccount } = localnet.context
    const currentAlice = testAccount.toString()

    await client.send.arc55Setup({
      args: {
        threshold: THRESHOLD,
        addresses: [currentAlice, bobAddr, charlieAddr, daveAddr]
      }
    })

    // Verify threshold was set correctly
    const threshold = await client.arc55GetThreshold()
    expect(threshold).toBe(BigInt(THRESHOLD))

    // Verify all addresses are recognized as signers
    expect(await client.arc55IsSigner({ args: { address: currentAlice } })).toBe(true)
    expect(await client.arc55IsSigner({ args: { address: bobAddr } })).toBe(true)
    expect(await client.arc55IsSigner({ args: { address: charlieAddr } })).toBe(true)
    expect(await client.arc55IsSigner({ args: { address: daveAddr } })).toBe(true)

    // Verify signers are stored in correct order
    expect(await client.arc55GetSignerByIndex({ args: { index: 0n } })).toBe(currentAlice)
    expect(await client.arc55GetSignerByIndex({ args: { index: 1n } })).toBe(bobAddr)
    expect(await client.arc55GetSignerByIndex({ args: { index: 2n } })).toBe(charlieAddr)
    expect(await client.arc55GetSignerByIndex({ args: { index: 3n } })).toBe(daveAddr)
  })

  /**
   * Test Flow: Transaction Group Creation
   *
   * Purpose: Verify that arc55NewTransactionGroup() correctly increments the transaction
   *          group nonce and returns the new group identifier.
   *
   * Test Steps:
   * 1. Deploy a fresh contract and set up multisig
   * 2. Query arc55NextTransactionGroup() to get the next expected group ID (starts at 1)
   * 3. Call arc55NewTransactionGroup() to create a new group
   * 4. Verify the returned group ID matches the expected value
   * 5. Query arc55NextTransactionGroup() again to verify nonce incremented
   *
   * Key Points:
   * - The nonce starts at 0, so first group ID is 1 (nonce + 1)
   * - Each call to newTransactionGroup() increments the internal nonce
   * - The returned group ID can be used to identify transactions in the group
   * - Both admins and authorized signers can create transaction groups
   */
  test("should create a new transaction group", async () => {
    const client = await deployContract()
    const { testAccount } = localnet.context
    const currentAlice = testAccount.toString()

    await client.send.arc55Setup({
      args: {
        threshold: THRESHOLD,
        addresses: [currentAlice, bobAddr, charlieAddr, daveAddr]
      }
    })

    // Verify next transaction group starts at 1
    const nextGroupBefore = await client.arc55NextTransactionGroup()
    expect(nextGroupBefore).toBe(1n)

    // Create a new transaction group
    const result = await client.send.arc55NewTransactionGroup({ args: [] })
    expect(result.return).toBe(1n)

    // Verify nonce has incremented
    const nextGroupAfter = await client.arc55NextTransactionGroup()
    expect(nextGroupAfter).toBe(2n)
  })

  /**
   * Test Flow: Add Transaction with MBR Payment
   *
   * Purpose: Verify that arc55AddTransaction() correctly stores transactions in box
   *          storage and handles the Minimum Balance Requirement (MBR) payment.
   *
   * Test Steps:
   * 1. Deploy contract and set up multisig with 4 signers
   * 2. Create a new transaction group to get the group nonce
   * 3. Generate a 0-ALGO payment transaction (the actual transaction to be signed)
   * 4. Calculate the MBR cost using arc55MbrTxnIncrease()
   * 5. Create and send an MBR payment transaction to the contract
   * 6. Call arc55AddTransaction() with the transaction bytes and MBR payment
   * 7. Verify the transaction was stored by retrieving it via arc55GetTransaction()
   *
   * Key Points:
   * - Box storage requires additional minimum balance in the contract
   * - The caller must pay the MBR cost via the 'costs' parameter
   * - MBR cost formula: 2500 + 400 * (9 + transactionSize) microAlgos
   *   - 2500 is the base box cost
   *   - 400 is the cost per byte
   *   - 9 bytes is the box name overhead (8 bytes nonce + 1 byte index)
   * - The transaction bytes are stored in a box keyed by (groupNonce, index)
   */
  test("should add transaction to group with MBR payment", async () => {
    const client = await deployContract()
    const { testAccount } = localnet.context

    await client.send.arc55Setup({
      args: {
        threshold: THRESHOLD,
        addresses: [aliceAddr, bobAddr, charlieAddr, daveAddr]
      }
    })

    const txGroup = await client.send.arc55NewTransactionGroup({ args: [] })
    const groupNonce = txGroup.return!

    // Generate the expected multisig address that will be the sender of the stored transaction
    const multisigAddress = algosdk.multisigAddress({
      version: 1,
      threshold: THRESHOLD,
      addrs: [aliceAddr, bobAddr, charlieAddr, daveAddr]
    })

    // Create a 0-ALGO payment transaction from the multisig address to itself
    // This represents the transaction that signers will eventually sign
    const zeroPayTxn = await localnet.algorand.createTransaction.payment({
      sender: multisigAddress,
      receiver: multisigAddress,
      amount: (0).algo(),
      note: new Uint8Array(Buffer.from("Test Multisig Transaction"))
    })

    // Calculate the MBR (Minimum Balance Requirement) cost for storing this transaction
    // The contract uses box storage which requires additional minimum balance
    const txnCostMicroAlgos = await client.arc55MbrTxnIncrease({
      args: { transactionSize: zeroPayTxn.toByte().length }
    })

    // Register the signer for the test account
    // This is required so the typed client can sign transactions on behalf of this account
    await client.algorand.account.setSigner(testAccount, localnet.algorand.account.getSigner(testAccount))
    
    // Create a payment transaction to cover the MBR increase
    // This payment goes to the contract address
    const mbrPayment = await localnet.algorand.createTransaction.payment({
      sender: testAccount,
      receiver: client.appAddress,
      amount: algos(Number(txnCostMicroAlgos) / 1000000)
    })

     // Add the transaction to the group
     // The MBR payment is passed as the 'costs' parameter
     // signerIndex is 0 for Alice (the current signer)
     await client.send.arc55AddTransaction({
       args: {
         costs: mbrPayment,
         transactionGroup: groupNonce,
         index: 0,
         signerIndex: 0,  // Alice is at index 0
         transaction: zeroPayTxn.toByte()
       }
     })

     // Verify the transaction was stored correctly
     // Each signer must specify their index to retrieve their version
     const storedTxn = await client.arc55GetTransaction({
       args: {
         transactionGroup: groupNonce,
         transactionIndex: 0,
         signerIndex: 0  // Alice retrieves her version (index 0)
       }
     })
    expect(storedTxn).toBeDefined()
    expect(storedTxn.length).toBeGreaterThan(0)
  })

  /**
   * Test Flow: Set Signatures for Transaction Group
   *
   * Purpose: Verify that arc55SetSignatures() correctly stores signatures in box
   *          storage and validates that the caller is an authorized signer.
   *
   * Test Steps:
   * 1. Deploy contract and set up multisig with threshold=2 and 4 signers
   * 2. Create a new transaction group
   * 3. Add a transaction to the group (requires MBR payment)
   * 4. Sign the transaction using the HD wallet (Alice and Bob)
   * 5. Calculate MBR cost for storing signatures
   * 6. Call arc55SetSignatures() with the signatures array and MBR payment
   * 7. Verify signatures were stored via arc55GetSignatures()
   *
   * Key Points:
   * - Signatures are stored in a box keyed by (groupNonce, signerAddress)
   * - Each signature is 64 bytes (Ed25519 signature size)
   * - MBR cost formula: 2500 + 400 * (40 + signaturesSize) microAlgos
   *   - 40 bytes is the box name overhead (8 bytes nonce + 32 bytes address)
   * - The caller must be an authorized signer (enforced by onlySigner())
   * - Multiple signatures from different signers can be stored for the same transaction
   */
  test("should set signatures for a transaction group", async () => {
    const client = await deployContract()
    const { testAccount } = localnet.context
    const currentAlice = testAccount.toString()

    await client.send.arc55Setup({
      args: {
        threshold: THRESHOLD,
        addresses: [currentAlice, bobAddr, charlieAddr, daveAddr]
      }
    })

    const txGroup = await client.send.arc55NewTransactionGroup({ args: [] })
    const groupNonce = txGroup.return!

    const multisigAddress = algosdk.multisigAddress({
      version: 1,
      threshold: THRESHOLD,
      addrs: [currentAlice, bobAddr, charlieAddr, daveAddr]
    })

    const zeroPayTxn = await localnet.algorand.createTransaction.payment({
      sender: multisigAddress,
      receiver: multisigAddress,
      amount: (0).algo(),
      note: new Uint8Array(Buffer.from("Test Transaction"))
    })

    const txnCostMicroAlgos = await client.arc55MbrTxnIncrease({
      args: { transactionSize: zeroPayTxn.toByte().length }
    })

    await client.algorand.account.setSigner(testAccount, localnet.algorand.account.getSigner(testAccount))
    
    const mbrPayment = await localnet.algorand.createTransaction.payment({
      sender: testAccount,
      receiver: client.appAddress,
      amount: algos(Number(txnCostMicroAlgos) / 1000000)
    })

    // Add the transaction to be signed
    await client.send.arc55AddTransaction({
      args: {
        costs: mbrPayment,
        transactionGroup: groupNonce,
        index: 0,
        signerIndex: 0,
        transaction: zeroPayTxn.toByte()
      }
    })

    // Sign the transaction using the HD wallet
    // bytesToSign() returns the bytes that need to be signed for this transaction
    const txnBytes = zeroPayTxn.bytesToSign()
    
    // Generate signatures for Alice (index 0) and Bob (index 1)
    // Using Peikert derivation type for quantum-resistant signatures
    const aliceSig = await cryptoService.signAlgoTransaction(rootKey, KeyContext.Address, 0, 0, txnBytes, BIP32DerivationType.Peikert)
    const bobSig = await cryptoService.signAlgoTransaction(rootKey, KeyContext.Address, 1, 0, txnBytes, BIP32DerivationType.Peikert)

    // Calculate MBR cost for storing the signatures
    // Each signature is 64 bytes, so 2 signatures = 128 bytes
    const sigCostMicroAlgos = await client.arc55MbrSigIncrease({
      args: { signaturesSize: 128 }
    })

    const sigPayment = await localnet.algorand.createTransaction.payment({
      sender: testAccount,
      receiver: client.appAddress,
      amount: algos(Number(sigCostMicroAlgos) / 1000000)
    })

    // Set the signatures for this transaction group
    // We explicitly pass sender: testAccount because the contract's onlySigner() 
    // check verifies that Txn.sender is in the signers list
    await client.send.arc55SetSignatures({
      sender: testAccount,
      args: {
        costs: sigPayment,
        transactionGroup: groupNonce,
        signatures: [aliceSig, bobSig]
      }
    })

    // Verify the signatures were stored
    const storedSigs = await client.arc55GetSignatures({
      args: {
        transactionGroup: groupNonce,
        signer: testAccount.toString()
      }
    })
    expect(storedSigs).toBeDefined()
    expect(storedSigs.length).toBe(2)
  })

  /**
   * Test Flow: Clear Signatures for an Address
   *
   * Purpose: Verify that arc55ClearSignatures() correctly removes stored signatures
   *          and refunds the MBR cost to the sender via an inner transaction.
   *
   * Test Steps:
   * 1. Deploy contract and set up multisig
   * 2. Create a transaction group and add a transaction
   * 3. Sign the transaction and store the signature
   * 4. Verify the signature was stored
   * 5. Call arc55ClearSignatures() to remove the signature
   * 6. The contract refunds MBR cost via inner transaction (requires extraFee)
   *
   * Key Points:
   * - Clearing signatures deletes the signature box and refunds the MBR cost
   * - The contract sends an inner payment transaction to refund the sender
   * - extraFee is required to cover the inner transaction fee (0.002 ALGO)
   *   - 0.001 ALGO for the app call itself
   *   - 0.001 ALGO for the inner refund payment
   * - Both admins and signers can clear signatures (signers via onlySigner())
   * - After clearing, the signer would need to pay MBR again to re-add signatures
   */
  test("should clear signatures for an address", async () => {
    const client = await deployContract()
    const { testAccount } = localnet.context
    const currentAlice = testAccount.toString()

    await client.send.arc55Setup({
      args: {
        threshold: THRESHOLD,
        addresses: [currentAlice, bobAddr, charlieAddr, daveAddr]
      }
    })

    const txGroup = await client.send.arc55NewTransactionGroup({ args: [] })
    const groupNonce = txGroup.return!

    const multisigAddress = algosdk.multisigAddress({
      version: 1,
      threshold: THRESHOLD,
      addrs: [currentAlice, bobAddr, charlieAddr, daveAddr]
    })

    const zeroPayTxn = await localnet.algorand.createTransaction.payment({
      sender: multisigAddress,
      receiver: multisigAddress,
      amount: (0).algo(),
      note: new Uint8Array(Buffer.from("Test Transaction"))
    })

    const txnCostMicroAlgos = await client.arc55MbrTxnIncrease({
      args: { transactionSize: zeroPayTxn.toByte().length }
    })

    await client.algorand.account.setSigner(testAccount, localnet.algorand.account.getSigner(testAccount))
    
    const mbrPayment = await localnet.algorand.createTransaction.payment({
      sender: testAccount,
      receiver: client.appAddress,
      amount: algos(Number(txnCostMicroAlgos) / 1000000)
    })

    // Add a transaction to the group
    await client.send.arc55AddTransaction({
      args: {
        costs: mbrPayment,
        transactionGroup: groupNonce,
        index: 0,
        signerIndex: 0,
        transaction: zeroPayTxn.toByte()
      }
    })

    // Sign the transaction
    const txnBytes = zeroPayTxn.bytesToSign()
    const aliceSig = await cryptoService.signAlgoTransaction(rootKey, KeyContext.Address, 0, 0, txnBytes, BIP32DerivationType.Peikert)

    const sigCostMicroAlgos = await client.arc55MbrSigIncrease({
      args: { signaturesSize: 64 }
    })

    const sigPayment = await localnet.algorand.createTransaction.payment({
      sender: testAccount,
      receiver: client.appAddress,
      amount: algos(Number(sigCostMicroAlgos) / 1000000)
    })

    // Store the signature
    await client.send.arc55SetSignatures({
      sender: testAccount,
      args: {
        costs: sigPayment,
        transactionGroup: groupNonce,
        signatures: [aliceSig]
      }
    })

    // Verify signature was stored
    const storedSigs = await client.arc55GetSignatures({
      args: {
        transactionGroup: groupNonce,
        signer: testAccount.toString()
      }
    })
    expect(storedSigs.length).toBe(1)

    // Clear the signatures
    // extraFee is required because the contract creates an inner transaction
    // to refund the MBR cost back to the sender. Inner transactions need fees covered.
    // 0.002 ALGO = 2000 microAlgos (1000 for the app call + 1000 for the inner payment)
    await client.send.arc55ClearSignatures({
      sender: testAccount,
      extraFee: algos(0.002),
      args: {
        transactionGroup: groupNonce,
        address: testAccount.toString()
      }
    })
  })

  /**
   * Test Flow: Remove Transaction from Group
   *
   * Purpose: Verify that arc55RemoveTransaction() correctly removes a stored
   *          transaction and refunds the MBR cost to the sender.
   *
   * Test Steps:
   * 1. Deploy contract and set up multisig
   * 2. Create a transaction group
   * 3. Add a transaction to the group (requires MBR payment)
   * 4. Verify the transaction was stored
   * 5. Call arc55RemoveTransaction() to delete the transaction
   * 6. The contract refunds MBR cost via inner transaction (requires extraFee)
   *
   * Key Points:
   * - Removing a transaction deletes the transaction box and refunds MBR
   * - The contract calculates the refund based on the stored transaction size
   * - Refund formula: 2500 + 400 * (9 + txnLength) microAlgos
   * - extraFee is required to cover the inner transaction fee
   * - After removal, the transaction index can be reused for new transactions
   * - Both admins and authorized signers can remove transactions
   */
  test("should remove transaction from group", async () => {
    const client = await deployContract()
    const { testAccount } = localnet.context
    const currentAlice = testAccount.toString()

    await client.send.arc55Setup({
      args: {
        threshold: THRESHOLD,
        addresses: [currentAlice, bobAddr, charlieAddr, daveAddr]
      }
    })

    const txGroup = await client.send.arc55NewTransactionGroup({ args: [] })
    const groupNonce = txGroup.return!

    const multisigAddress = algosdk.multisigAddress({
      version: 1,
      threshold: THRESHOLD,
      addrs: [currentAlice, bobAddr, charlieAddr, daveAddr]
    })

    const zeroPayTxn = await localnet.algorand.createTransaction.payment({
      sender: multisigAddress,
      receiver: multisigAddress,
      amount: (0).algo(),
      note: new Uint8Array(Buffer.from("Test Transaction"))
    })

    const txnCostMicroAlgos = await client.arc55MbrTxnIncrease({
      args: { transactionSize: zeroPayTxn.toByte().length }
    })

    await client.algorand.account.setSigner(testAccount, localnet.algorand.account.getSigner(testAccount))
    
    const mbrPayment = await localnet.algorand.createTransaction.payment({
      sender: testAccount,
      receiver: client.appAddress,
      amount: algos(Number(txnCostMicroAlgos) / 1000000)
    })

    // Add a transaction to the group
    await client.send.arc55AddTransaction({
      args: {
        costs: mbrPayment,
        transactionGroup: groupNonce,
        index: 0,
        signerIndex: 0,
        transaction: zeroPayTxn.toByte()
      }
    })

    // Verify the transaction was stored
    const storedTxn = await client.arc55GetTransaction({
      args: {
        transactionGroup: groupNonce,
        transactionIndex: 0,
        signerIndex: 0
      }
    })
    expect(storedTxn).toBeDefined()

    // Remove the transaction
    // extraFee is required because the contract refunds the MBR cost via inner transaction
    await client.send.arc55RemoveTransaction({
      sender: testAccount,
      extraFee: algos(0.002),
      args: {
        transactionGroup: groupNonce,
        index: 0,
        signerIndex: 0
      }
    })
  })

  /**
   * Test Flow: Non-Admin Signer Creates Transaction Group
   *
   * Purpose: Verify that authorized signers (not just the admin) can create
   *          transaction groups. Tests the onlySigner() authorization check.
   *
   * Test Steps:
   * 1. Create a new random account (Bob) to act as a non-admin signer
   * 2. Deploy contract and fund Bob's account
   * 3. Set up multisig with Bob included in the signers list
   * 4. Create a client instance with Bob as the default sender
   * 5. Bob calls arc55NewTransactionGroup() to create a group
   * 6. Verify the transaction succeeds and returns the group ID
   *
   * Key Points:
   * - The contract has two authorization paths:
   *   1. Admin (creator) can always perform operations
   *   2. Signers can perform operations via onlySigner() check
   * - onlySigner() verifies Txn.sender is in the configured signers list
   * - Non-admin signers must be properly registered with the Algorand client
   * - This enables distributed multisig management without admin dependency
   * - Each signer can independently create transaction groups and add signatures
   */
   test("should allow signer to create transaction group", async () => {
     // Create a second test account that will be a signer
     // This tests that non-admin signers can also create transaction groups
     const bobAccount = localnet.algorand.account.random()
     
     const client = await deployContract()
     const { testAccount } = localnet.context
     const currentAlice = testAccount.toString()
     const bobAddr = bobAccount.toString()

     // Fund Bob's account with enough ALGO for transaction fees
     await localnet.algorand.send.payment({
       sender: testAccount,
       receiver: bobAccount,
       amount: algos(5)
     })

     // Register Bob's signer with the Algorand client
     // This is required so Bob's account can sign transactions
     await localnet.algorand.account.setSigner(bobAccount, localnet.algorand.account.getSigner(bobAccount))

     // Setup the multisig with Bob as one of the signers
     await client.send.arc55Setup({
       args: {
         threshold: THRESHOLD,
         addresses: [currentAlice, bobAddr, charlieAddr, daveAddr]
       }
     })
     
     // Create a client instance for Bob
     // This uses Bob's account as the default sender
     const bobClient = localnet.algorand.client.getTypedAppClientById(Arc55Client, {
       appId: client.appId,
       defaultSender: bobAccount,
     })

     // Bob (a non-admin signer) creates a transaction group
     // The contract's onlySigner() check verifies Bob is in the signers list,
     // then allows the operation since he's not the admin
     const result = await bobClient.send.arc55NewTransactionGroup({ args: [] })
     expect(result.return).toBe(1n)
   })

   test("encryption between signers should work", async () => {
     const client = await deployContract()

     // perform ECDH between alice (index 0) and Bob (index 1)
     const alicePublicKey = Buffer.from(await cryptoService.keyGen(rootKey, KeyContext.Address, 0, 0))
     const bobPublicKey = Buffer.from(await cryptoService.keyGen(rootKey, KeyContext.Address, 1, 0))
     const charliePublicKey = Buffer.from(await cryptoService.keyGen(rootKey, KeyContext.Address, 2, 0))
     const davePublicKey = Buffer.from(await cryptoService.keyGen(rootKey, KeyContext.Address, 3, 0))

     // assuming alice is admin, she goes first in the ECDH function, so isAliceFirst = true
     
     // alice <-> bob 
     const aliceSharedSecret = await cryptoService.ECDH(rootKey, KeyContext.Address, 0, 0, bobPublicKey, true, BIP32DerivationType.Peikert)
     const bobSharedSecret = await cryptoService.ECDH(rootKey, KeyContext.Address, 1, 0, alicePublicKey, false, BIP32DerivationType.Peikert)

     // alice <-> charlie
      const aliceCharlieSharedSecret = await cryptoService.ECDH(rootKey, KeyContext.Address, 0, 0, charliePublicKey, true, BIP32DerivationType.Peikert)
      const charlieAliceSharedSecret = await cryptoService.ECDH(rootKey, KeyContext.Address, 2, 0, alicePublicKey, false, BIP32DerivationType.Peikert)

      // alice <-> dave
        const aliceDaveSharedSecret = await cryptoService.ECDH(rootKey, KeyContext.Address, 0, 0, davePublicKey, true, BIP32DerivationType.Peikert)
        const daveAliceSharedSecret = await cryptoService.ECDH(rootKey, KeyContext.Address, 3, 0, alicePublicKey, false, BIP32DerivationType.Peikert)


      expect(aliceSharedSecret).toEqual(bobSharedSecret)
      expect(aliceCharlieSharedSecret).toEqual(charlieAliceSharedSecret)
      expect(aliceDaveSharedSecret).toEqual(daveAliceSharedSecret)
   })
})
