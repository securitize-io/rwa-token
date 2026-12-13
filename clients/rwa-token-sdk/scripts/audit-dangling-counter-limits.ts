/**
 * Audit finding: Counter limits can reference missing counters.
 * Fix: programs/policy_engine/src/state/engine.rs, PolicyEngineAccount::update_counters
 * and PolicyEngineAccount::update_counter_limits (CounterInUse / CounterIdNotFound).
 */

import { createRequire } from "node:module";
import type { Idl } from "@coral-xyz/anchor";
import { Connection } from "@solana/web3.js";
import type { CounterLimit, PolicyEngineAccount } from "../src/policy-engine/types";
import idl from "../src/programs/idls/PolicyEngine.json";

// Anchor 0.30.1's ESM entry uses extensionless imports that Node cannot resolve.
const require = createRequire(import.meta.url);
const { Program }: typeof import("@coral-xyz/anchor") = require("@coral-xyz/anchor");

const usage = [
	"RPC_URL=<Solana RPC URL> ./node_modules/.bin/vite-node --script scripts/audit-dangling-counter-limits.ts",
	"Prints a JSON report from finalized account reads. Exit codes: 0 clean, 1 audit failed, 2 findings.",
].join("\n");

function counterIdsByLimitType(limit: CounterLimit) {
	if (limit.holdersLimit) {
		return { limitType: "holdersLimit", counterIds: [limit.holdersLimit.counterId] };
	}
	if (limit.groupedHoldersLimit) {
		return { limitType: "groupedHoldersLimit", counterIds: limit.groupedHoldersLimit.counters };
	}
	if (limit.percentageLimit) {
		const { higherCounterId, lowerCounterId } = limit.percentageLimit;
		return { limitType: "percentageLimit", counterIds: [higherCounterId, lowerCounterId] };
	}
	throw new Error(`Unrecognized counter limit variant: ${Object.keys(limit).join(", ")}`);
}

async function audit(rpcUrl: string) {
	const commitment = "finalized";
	const connection = new Connection(rpcUrl, commitment);
	const program = new Program(idl as Idl, { connection });
	const accountName = "policyEngineAccount";
	const accountCoder = program.coder.accounts;

	const [genesisHash, deployment] = await Promise.all([
		connection.getGenesisHash(),
		connection.getAccountInfoAndContext(program.programId, commitment),
	]);
	if (!deployment.value?.executable) {
		throw new Error(`No executable policy-engine program at ${program.programId.toBase58()} on this cluster`);
	}

	const { context, value: accounts } = await connection.getProgramAccounts(program.programId, {
		commitment,
		minContextSlot: deployment.context.slot,
		withContext: true,
		filters: [{ memcmp: accountCoder.memcmp(accountName) }],
	});

	const findings = [];
	let limitsScanned = 0;
	const sortedAccounts = [...accounts].sort((left, right) => left.pubkey.toBase58().localeCompare(right.pubkey.toBase58()));
	for (const { pubkey, account } of sortedAccounts) {
		const policyEngine = pubkey.toBase58();
		try {
			const state = accountCoder.decode<PolicyEngineAccount>(accountName, account.data);
			const existingIds = new Set(state.counters.map(({ id }) => id));
			limitsScanned += state.counterLimits.length;

			for (const [limitIndex, limit] of state.counterLimits.entries()) {
				const { limitType, counterIds } = counterIdsByLimitType(limit);
				const missingCounterIds = [...new Set(counterIds)].filter((id) => !existingIds.has(id));
				if (missingCounterIds.length > 0) {
					findings.push({
						policyEngine,
						assetMint: state.assetMint.toBase58(),
						authority: state.authority.toBase58(),
						limitIndex,
						limitType,
						missingCounterIds,
					});
				}
			}
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			throw new Error(`Could not audit policy-engine account ${policyEngine}: ${message}`);
		}
	}

	return {
		finding: "policy-engine-dangling-counter-limits",
		programId: program.programId.toBase58(),
		genesisHash,
		commitment,
		slot: context.slot,
		accountsScanned: accounts.length,
		limitsScanned,
		accountsWithFindings: new Set(findings.map(({ policyEngine }) => policyEngine)).size,
		findings,
	};
}

async function main() {
	const args = process.argv.slice(2);
	if (args.length === 1 && args[0] === "--help") {
		console.log(usage);
		return;
	}
	const rpcUrl = process.env.RPC_URL;
	if (args.length !== 0 || !rpcUrl) {
		console.error(usage);
		process.exitCode = 1;
		return;
	}
	try {
		const report = await audit(rpcUrl);
		console.log(JSON.stringify(report, null, 2));
		process.exitCode = report.findings.length > 0 ? 2 : 0;
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		console.error(`Audit failed: ${message.replaceAll(rpcUrl, "<RPC URL>")}`);
		process.exitCode = 1;
	}
}

void main();
