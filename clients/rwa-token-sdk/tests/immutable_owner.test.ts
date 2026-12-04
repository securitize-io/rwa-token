import { BN } from "@coral-xyz/anchor";
import {
	AuthorityType, createInitializeAccount3Instruction, createInitializeImmutableOwnerInstruction,
	createSetAuthorityInstruction, ExtensionType,
	getAccount, getAccountLen, getAssociatedTokenAddressSync, getImmutableOwner, TOKEN_2022_PROGRAM_ID,
} from "@solana/spl-token";
import { Keypair, PublicKey, SystemProgram } from "@solana/web3.js";
import { describe, expect, test } from "vitest";
import { assetControllerProgramId, getSeizeTokensIx, getWalletIdentityAccountPda } from "../src";
import { createPruningFixture } from "./helpers/pruning";

type Fixture = Awaited<ReturnType<typeof createPruningFixture>>;

const ata = (fixture: Fixture, owner: PublicKey) => getAssociatedTokenAddressSync(
	fixture.mint, owner, true, TOKEN_2022_PROGRAM_ID,
);
const tokenAccount = (fixture: Fixture, address: PublicKey) => getAccount(
	fixture.connection, address, "confirmed", TOKEN_2022_PROGRAM_ID,
);

async function attachOffCurveAuthority(fixture: Fixture, owner = fixture.recipient) {
	const [authority] = PublicKey.findProgramAddressSync([
		Buffer.from("immutable-owner-test"), fixture.mint.toBuffer(), owner.publicKey.toBuffer(),
	], assetControllerProgramId);
	expect(PublicKey.isOnCurve(authority.toBytes())).toBe(false);
	const instruction = await fixture.client.identityRegistry.attachWalletToIdentity({
		payer: fixture.payer.publicKey.toBase58(), authority: fixture.authority.publicKey.toBase58(),
		assetMint: fixture.assetMint, owner: owner.publicKey.toBase58(), wallet: authority.toBase58(),
	});
	await fixture.send([instruction], [fixture.authority]);
	// An off-curve authority need not have an allocated account to receive tokens.
	expect(await fixture.connection.getAccountInfo(authority, "confirmed")).toBeNull();
	return authority;
}

async function createDestination(fixture: Fixture, owner: PublicKey, immutable: boolean) {
	const account = Keypair.generate();
	// Reserve ImmutableOwner's space in both cases; allocation alone must not satisfy the check.
	const space = getAccountLen([ExtensionType.TransferHookAccount, ExtensionType.ImmutableOwner]);
	await fixture.send([
		SystemProgram.createAccount({
			fromPubkey: fixture.payer.publicKey, newAccountPubkey: account.publicKey, space,
			lamports: await fixture.connection.getMinimumBalanceForRentExemption(space), programId: TOKEN_2022_PROGRAM_ID,
		}),
		...(immutable ? [createInitializeImmutableOwnerInstruction(account.publicKey, TOKEN_2022_PROGRAM_ID)] : []),
		createInitializeAccount3Instruction(account.publicKey, fixture.mint, owner, TOKEN_2022_PROGRAM_ID),
	], [account]);
	expect(account.publicKey.equals(ata(fixture, owner))).toBe(false);
	expect(getImmutableOwner(await tokenAccount(fixture, account.publicKey)) !== null).toBe(immutable);
	return account.publicKey;
}

async function transfer(fixture: Fixture, destination: PublicKey, amount: bigint, source = ata(fixture, fixture.sender.publicKey)) {
	const destinationOwner = (await tokenAccount(fixture, destination)).owner;
	const instructions = await fixture.client.assetController.transfer({
		from: fixture.sender.publicKey.toBase58(), to: destinationOwner.toBase58(), assetMint: fixture.assetMint,
		amount: new BN(amount.toString()), decimals: 0,
	});
	// Keep the SDK's owner-based identity metas while selecting explicit token accounts.
	const instruction = instructions[instructions.length - 1];
	instruction.keys[0].pubkey = source;
	instruction.keys[2].pubkey = destination;
	return fixture.send(instructions, [fixture.sender]);
}

async function seize(fixture: Fixture, destination: PublicKey) {
	const instructions = await getSeizeTokensIx({
		from: fixture.sender.publicKey.toBase58(), to: fixture.recipient.publicKey.toBase58(),
		assetMint: fixture.assetMint, authority: fixture.authority.publicKey.toBase58(),
		amount: new BN(10), reason: "ImmutableOwner regression",
	}, fixture.provider);
	// Keep the SDK's identity metas while selecting the recipient's non-associated account.
	const destinationMeta = instructions[instructions.length - 1].keys.find(meta => meta.pubkey.equals(
		ata(fixture, fixture.recipient.publicKey),
	));
	if (!destinationMeta) throw new Error("Seizure destination is missing");
	destinationMeta.pubkey = destination;
	const walletIdentityMeta = instructions[instructions.length - 1].keys.find(meta => meta.pubkey.equals(
		getWalletIdentityAccountPda(fixture.assetMint, fixture.recipient.publicKey.toBase58()),
	));
	if (!walletIdentityMeta) throw new Error("Recipient wallet identity is missing");
	walletIdentityMeta.pubkey = getWalletIdentityAccountPda(
		fixture.assetMint, (await tokenAccount(fixture, destination)).owner.toBase58(),
	);
	return fixture.send(instructions, [fixture.authority]);
}

async function lockAll(fixture: Fixture) {
	const lock = await fixture.client.policyEngine.addLock({
		payer: fixture.payer.publicKey.toBase58(), authority: fixture.authority.publicKey.toBase58(),
		assetMint: fixture.assetMint, owner: fixture.sender.publicKey.toBase58(),
		amount: new BN(10), lockTime: new BN(0), reason: new BN(1), reasonString: "ImmutableOwner regression",
	});
	await fixture.send(lock.ixs, [fixture.authority]);
}

async function snapshot(fixture: Fixture, destinations: PublicKey[]) {
	return {
		financial: await fixture.snapshot(),
		destinations: (await fixture.connection.getMultipleAccountsInfo(destinations, "confirmed")).map(account => {
			if (!account) throw new Error("Destination account is missing");
			return { owner: account.owner.toBase58(), lamports: account.lamports, data: account.data.toString("base64") };
		}),
	};
}

function expectProgramError(action: Promise<unknown>, message: string) {
	return expect(action).rejects.toMatchObject({
		transactionError: { logs: expect.arrayContaining([expect.stringContaining(message)]) },
	});
}

describe("immutable transfer destinations", () => {
	test("allows transfers to the recipient's associated token account", async () => {
		const fixture = await createPruningFixture({ us: 0, nonUs: 0 });
		await fixture.issue([0]);
		const destination = ata(fixture, fixture.recipient.publicKey);
		expect(getImmutableOwner(await tokenAccount(fixture, destination))).not.toBeNull();
		await transfer(fixture, destination, 4n);
		expect((await tokenAccount(fixture, destination)).amount).toBe(4n);
		expect((await fixture.readTracker()).totalAmount.toNumber()).toBe(6);
		expect((await fixture.readTracker(fixture.recipient)).totalAmount.toNumber()).toBe(4);
	}, 90_000);

	test("rejects on-curve authorities without an initialized ImmutableOwner extension", async () => {
		const fixture = await createPruningFixture({ us: 0, nonUs: 0 });
		await fixture.issue([0]);
		const destination = await createDestination(fixture, fixture.recipient.publicKey, false);
		const before = await snapshot(fixture, [destination]);
		await expectProgramError(transfer(fixture, destination, 4n), "MissingImmutableOwner");
		expect(await snapshot(fixture, [destination])).toEqual(before);
	}, 90_000);

	test.each([false, true])("allows off-curve authorities with ImmutableOwner=%s", async immutable => {
		const fixture = await createPruningFixture({ us: 0, nonUs: 0 });
		await fixture.issue([0]);
		const authority = await attachOffCurveAuthority(fixture);
		const destination = await createDestination(fixture, authority, immutable);
		// The token account is on-curve: the exemption must inspect its authority instead.
		expect(PublicKey.isOnCurve(destination.toBytes())).toBe(true);
		await transfer(fixture, destination, 4n);
		expect((await tokenAccount(fixture, destination)).amount).toBe(4n);
		expect((await fixture.readTracker()).totalAmount.toNumber()).toBe(6);
		expect((await fixture.readTracker(fixture.recipient)).totalAmount.toNumber()).toBe(4);
	}, 90_000);

	test("still enforces identity locks for off-curve authorities", async () => {
		const fixture = await createPruningFixture({ us: 0, nonUs: 0 });
		await fixture.issue([0]);
		await lockAll(fixture);
		const authority = await attachOffCurveAuthority(fixture);
		const destination = await createDestination(fixture, authority, false);
		const before = await snapshot(fixture, [destination]);
		await expectProgramError(transfer(fixture, destination, 4n), "TokensLocked");
		expect(await snapshot(fixture, [destination])).toEqual(before);
	}, 90_000);

	test("allows immutable non-associated destinations and rejects changing their owner", async () => {
		const fixture = await createPruningFixture({ us: 0, nonUs: 0 });
		await fixture.issue([0]);
		const destination = await createDestination(fixture, fixture.recipient.publicKey, true);
		await transfer(fixture, destination, 4n);
		expect((await tokenAccount(fixture, destination)).amount).toBe(4n);
		expect((await fixture.readTracker()).totalAmount.toNumber()).toBe(6);
		expect((await fixture.readTracker(fixture.recipient)).totalAmount.toNumber()).toBe(4);
		const before = await snapshot(fixture, [destination]);
		await expectProgramError(fixture.send([createSetAuthorityInstruction(
			destination, fixture.recipient.publicKey, AuthorityType.AccountOwner, Keypair.generate().publicKey,
			[], TOKEN_2022_PROGRAM_ID,
		)], [fixture.recipient]), "The owner authority cannot be changed");
		expect(await snapshot(fixture, [destination])).toEqual(before);
	}, 90_000);

	test("requires immutable ownership for locked self-transfers and preserves identity locks", async () => {
		const fixture = await createPruningFixture({ us: 0, nonUs: 0 });
		await fixture.issue([0]);
		await lockAll(fixture);
		const mutable = await createDestination(fixture, fixture.sender.publicKey, false);
		const immutable = await createDestination(fixture, fixture.sender.publicKey, true);
		const before = await snapshot(fixture, [mutable, immutable]);
		await expectProgramError(transfer(fixture, ata(fixture, fixture.recipient.publicKey), 10n), "TokensLocked");
		await expectProgramError(transfer(fixture, mutable, 10n), "MissingImmutableOwner");
		expect(await snapshot(fixture, [mutable, immutable])).toEqual(before);
		const trackerBefore = await fixture.readTracker();
		await transfer(fixture, immutable, 10n);
		expect((await tokenAccount(fixture, ata(fixture, fixture.sender.publicKey))).amount).toBe(0n);
		expect((await tokenAccount(fixture, immutable)).amount).toBe(10n);
		expect(await fixture.readTracker()).toEqual(trackerBefore);
		const moved = await snapshot(fixture, [immutable]);
		await expectProgramError(transfer(fixture, ata(fixture, fixture.recipient.publicKey), 10n, immutable), "TokensLocked");
		expect(await snapshot(fixture, [immutable])).toEqual(moved);
	}, 90_000);

	test("requires immutable ownership for permanent-delegate transfers to on-curve authorities", async () => {
		const fixture = await createPruningFixture({ us: 0, nonUs: 0 });
		await fixture.issue([0]);
		await lockAll(fixture);
		const mutable = await createDestination(fixture, fixture.recipient.publicKey, false);
		const immutable = await createDestination(fixture, fixture.recipient.publicKey, true);
		const before = await snapshot(fixture, [mutable, immutable]);
		await expectProgramError(seize(fixture, mutable), "MissingImmutableOwner");
		expect(await snapshot(fixture, [mutable, immutable])).toEqual(before);
		await seize(fixture, immutable);
		expect((await tokenAccount(fixture, immutable)).amount).toBe(10n);
		expect((await fixture.readTracker()).totalAmount.toNumber()).toBe(0);
		expect((await fixture.readTracker(fixture.recipient)).totalAmount.toNumber()).toBe(10);
	}, 90_000);

	test("allows same-identity transfers to mutable accounts with off-curve authorities", async () => {
		const fixture = await createPruningFixture({ us: 0, nonUs: 0 });
		await fixture.issue([0]);
		await lockAll(fixture);
		const authority = await attachOffCurveAuthority(fixture, fixture.sender);
		const destination = await createDestination(fixture, authority, false);
		const trackerBefore = await fixture.readTracker();
		await transfer(fixture, destination, 10n);
		expect((await tokenAccount(fixture, ata(fixture, fixture.sender.publicKey))).amount).toBe(0n);
		expect((await tokenAccount(fixture, destination)).amount).toBe(10n);
		expect(await fixture.readTracker()).toEqual(trackerBefore);
	}, 90_000);

	test("allows permanent-delegate transfers to mutable accounts with off-curve authorities", async () => {
		const fixture = await createPruningFixture({ us: 0, nonUs: 0 });
		await fixture.issue([0]);
		await lockAll(fixture);
		const authority = await attachOffCurveAuthority(fixture);
		const destination = await createDestination(fixture, authority, false);
		await seize(fixture, destination);
		expect((await tokenAccount(fixture, destination)).amount).toBe(10n);
		expect((await fixture.readTracker()).totalAmount.toNumber()).toBe(0);
		expect((await fixture.readTracker(fixture.recipient)).totalAmount.toNumber()).toBe(10);
	}, 90_000);
});
