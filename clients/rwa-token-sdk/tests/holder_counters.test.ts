import { BN } from "@coral-xyz/anchor";
import { ComputeBudgetProgram, type Signer, type TransactionInstruction } from "@solana/web3.js";
import { describe, expect, test } from "vitest";
import { getPolicyEnginePda, getPolicyEngineProgram, type IdentityFilter } from "../src";
import { createPruningFixture } from "./helpers/pruning";

async function createCounterFixture(max = 2) {
	const fixture = await createPruningFixture({ us: 0, nonUs: 0 });
	const args = {
		payer: fixture.payer.publicKey.toBase58(), authority: fixture.authority.publicKey.toBase58(),
		assetMint: fixture.assetMint,
	};
	const identityFilter: IdentityFilter = { simple: [{ single: [{
		level: { level: [1] }, target: { bothOr: {} }, mode: { include: {} },
	}] }] };
	const counters = await fixture.client.policyEngine.changeCounters({
		...args, removedCounters: Buffer.from([]),
		addedCounters: [{ id: 0, value: new BN(0), identityFilter }],
	});
	await fixture.send(counters.ixs, [fixture.authority]);
	const limits = await fixture.client.policyEngine.changeCounterLimits({
		...args, removedCounterLimits: Buffer.from([]),
		addedCounterLimits: [{ holdersLimit: { counterId: 0, min: new BN(0), max: new BN(max) } }],
	});
	await fixture.send(limits.ixs, [fixture.authority]);
	let sequence = 0;
	const send = (instructions: TransactionInstruction[], signers: Signer[]) => fixture.send([
		ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 }),
		// Give identical zero-amount calls distinct signatures within the same blockhash.
		ComputeBudgetProgram.setComputeUnitPrice({ microLamports: ++sequence }),
		...instructions,
	], signers);
	const issue = async (amount: number, owner = fixture.sender) => send(
		await fixture.client.assetController.issueTokenIxns({
			...args, owner: owner.publicKey.toBase58(), amount: new BN(amount), timestamp: new BN(0),
		}), [fixture.authority],
	);
	const transfer = async (amount: number, from = fixture.sender, to = fixture.recipient) => send(
		await fixture.client.assetController.transfer({
			from: from.publicKey.toBase58(), to: to.publicKey.toBase58(), assetMint: fixture.assetMint,
			amount: new BN(amount), decimals: 0,
		}), [from],
	);
	const revoke = async (amount: number) => send([
		await fixture.client.assetController.revokeTokenIxns({
			authority: args.authority, assetMint: args.assetMint, owner: fixture.sender.publicKey.toBase58(),
			amount: new BN(amount), reason: "Holder counter regression",
		}),
	], [fixture.authority]);
	const program = getPolicyEngineProgram(fixture.provider);
	const holders = async () => (await program.account.policyEngineAccount.fetch(
		getPolicyEnginePda(fixture.assetMint),
	)).counters[0].value.toNumber();
	const balances = async () => Promise.all([fixture.sender, fixture.recipient].map(async owner => (
		await fixture.readTracker(owner)
	).totalAmount.toNumber()));
	return { ...fixture, args, identityFilter, issue, transfer, revoke, holders, balances };
}

describe("holder counter transitions", () => {
	test("repeated zero transfers preserve balances and counters at the holder limit", async () => {
		const fixture = await createCounterFixture(1);
		await fixture.issue(10);
		const before = await fixture.snapshot();
		for (const [from, to] of [[fixture.sender, fixture.recipient], [fixture.recipient, fixture.sender]]) {
			for (let repeat = 0; repeat < 3; repeat++) {
				await fixture.transfer(0, from, to);
				expect(await fixture.holders()).toBe(1);
				expect(await fixture.snapshot()).toEqual(before);
			}
		}
	}, 90_000);

	test("zero transfers between empty identities leave the counter at zero", async () => {
		const fixture = await createCounterFixture(0);
		const before = await fixture.snapshot();
		for (let repeat = 0; repeat < 3; repeat++) {
			await fixture.transfer(0);
			expect(await fixture.holders()).toBe(0);
			expect(await fixture.snapshot()).toEqual(before);
		}
	}, 90_000);

	test("positive transfers count first entries and full exits once", async () => {
		const fixture = await createCounterFixture();
		await fixture.issue(10);
		for (const [amount, holders, balances] of [
			[2, 2, [8, 2]], [1, 2, [7, 3]], [7, 1, [0, 10]],
		] as const) {
			await fixture.transfer(amount);
			expect(await fixture.holders()).toBe(holders);
			expect(await fixture.balances()).toEqual(balances);
			const before = await fixture.snapshot();
			await fixture.transfer(0);
			expect(await fixture.snapshot()).toEqual(before);
		}
		await fixture.transfer(10, fixture.recipient, fixture.sender);
		expect(await fixture.holders()).toBe(1);
		expect(await fixture.balances()).toEqual([10, 0]);
	}, 90_000);

	test("a real first entry still enforces the holder limit and rolls back balances", async () => {
		const fixture = await createCounterFixture(1);
		await fixture.issue(10);
		const before = await fixture.snapshot();
		await expect(fixture.transfer(1)).rejects.toMatchObject({
			transactionError: { logs: expect.arrayContaining([expect.stringContaining("HoldersLimitExceeded")]) },
		});
		expect(await fixture.snapshot()).toEqual(before);
	}, 90_000);

	test("zero transfers still enforce transfer pause", async () => {
		const fixture = await createCounterFixture(1);
		await fixture.issue(10);
		const pause = await fixture.client.policyEngine.attachPolicy({
			...fixture.args, identityFilter: fixture.identityFilter, policyType: { transferPause: {} },
		});
		await fixture.send(pause.ixs, [fixture.authority]);
		const before = await fixture.snapshot();
		await expect(fixture.transfer(0)).rejects.toMatchObject({
			transactionError: { logs: expect.arrayContaining([expect.stringContaining("TransferPaused")]) },
		});
		expect(await fixture.snapshot()).toEqual(before);
	}, 90_000);

	test("zero issuance does not create a holder and positive issuance counts once", async () => {
		const fixture = await createCounterFixture(1);
		const empty = await fixture.snapshot();
		for (let repeat = 0; repeat < 3; repeat++) {
			await fixture.issue(0);
			expect(await fixture.holders()).toBe(0);
			expect(await fixture.snapshot()).toEqual(empty);
		}
		await fixture.issue(10);
		expect(await fixture.holders()).toBe(1);
		const funded = await fixture.snapshot();
		await fixture.issue(0);
		expect(await fixture.snapshot()).toEqual(funded);
		await fixture.issue(5);
		expect(await fixture.holders()).toBe(1);
		expect(await fixture.balances()).toEqual([15, 0]);
	}, 90_000);

	test("zero revocations preserve counts and a full revocation removes the holder once", async () => {
		const fixture = await createCounterFixture(1);
		const empty = await fixture.snapshot();
		for (let repeat = 0; repeat < 3; repeat++) {
			await fixture.revoke(0);
			expect(await fixture.holders()).toBe(0);
			expect(await fixture.snapshot()).toEqual(empty);
		}
		await fixture.issue(10);
		const funded = await fixture.snapshot();
		await fixture.revoke(0);
		expect(await fixture.snapshot()).toEqual(funded);
		await fixture.revoke(4);
		expect(await fixture.holders()).toBe(1);
		expect(await fixture.balances()).toEqual([6, 0]);
		await fixture.revoke(6);
		expect(await fixture.holders()).toBe(0);
		expect(await fixture.balances()).toEqual([0, 0]);
		const burned = await fixture.snapshot();
		await fixture.revoke(0);
		expect(await fixture.snapshot()).toEqual(burned);
	}, 90_000);
});
