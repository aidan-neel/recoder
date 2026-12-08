import { basename, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { NO_SPEND_CAP } from '../../agents/benchmark-spend.js';
import { agentById } from '../../agents/registry.js';
import { judgeModel } from '../../eval/benchmark-scoring.js';
import { captureIdentity } from '../../eval/identity-capture.js';
import { withHash, UNKNOWN, type StageModel } from '../../eval/identity.js';
import { serverIdentity } from '../../eval/server-identity.js';
import { fileVersion } from '../../eval/source-hash.js';
import type { PrLabel } from '../../eval/task-set.js';
import { configForOrchestrator, configForSubagent, type ModelConfig } from '../../models/models.js';
import { vllmEndpointIdentity } from '../../models/vllm/vllm-models.js';
import { effectiveReportLowSeverity, effectiveReviewEnv } from '../../review/session/review-settings.js';
import { parseReviewArgs } from '../args/review-args.js';
import { bootHeadless } from '../run/boot.js';
import { MODEL_LOOKUP_LIMIT_MS, type ModelLookup } from '../run/model-choices.js';
import { withRunScope } from '../run/run-scope.js';
import { subagentCapOf } from '../run/run-settings.js';
import { openRunSignal } from '../run/run-signal.js';
import { isCompiledBinary } from '../self-command.js';
import { benchmarkDatasetIdentity } from './dataset.js';
import type { BenchConfig } from './run-state.js';
import { benchExecution } from './run-state.js';

export function benchReviewOptions(config: BenchConfig, root: string, id: string) {
	const forge = pathToFileURL(join(root, 'forges', `${id}.git`)).href;
	const args = ['--pull', `${forge}#pull/1`, '--full', '--reviewer', config.reviewer];

	if (!config.execution) args.push('--no-exec');
	if (config.reviewerEffort) args.push('--reviewer-effort', config.reviewerEffort);
	if (config.specialist) args.push('--worker', config.specialist);
	if (config.specialistEffort) args.push('--worker-effort', config.specialistEffort);

	const { options } = parseReviewArgs(args, process.cwd(), 'program');

	options.tuning.followReviewer = !config.specialist;

	return options;
}

/** The native review levers a bench arm sets in its own environment, which its workers inherit. */
const NATIVE_ARM_FLAGS = [
	'RECODER_NATIVE_SAMPLES',
	'RECODER_NATIVE_VENDOR_PROMPT',
	'RECODER_NATIVE_DEEP',
	'RECODER_NATIVE_BASE',
	'RECODER_NATIVE_CMD_TIMEOUT_SEC',
	'RECODER_NATIVE_PASS_TIMEOUT_SEC',
	'RECODER_BENCHMARK_ATTEMPT_TIMEOUT_MS',
	'RECODER_NATIVE_LENSES',
	'RECODER_NATIVE_ENSEMBLE',
	'RECODER_NATIVE_SKEPTIC_MODEL',
	'RECODER_NATIVE_SKEPTIC_STRICT_VOTES',
	'RECODER_NATIVE_TWO_PASS_EXCLUDE'
] as const;

/**
 * The flags every bench worker runs with: the fixed benchmark settings, and the native levers set for this arm, so a
 * run's identity tells its arms apart. A blank lever is unset; `0` is kept, since it turns off a lever that is on by
 * default.
 */
export function benchWorkerFlags(config: BenchConfig, environment: NodeJS.ProcessEnv = process.env) {
	const arm = Object.fromEntries(
		NATIVE_ARM_FLAGS.flatMap((name) => {
			const value = environment[name]?.trim();

			return value ? [[name, value]] : [];
		})
	);

	return {
		...arm,
		RECODER_EVAL_BLIND: '1',
		RECODER_EXEC: benchExecution(config.execution) ? 'on' : 'off',
		RECODER_REVIEWER_TOOLS: 'none',
		RECODER_REVIEWER_MODE: 'native',
		RECODER_NATIVE_REVIEW_VARIANT: config.mode === 'native' ? 'compact' : config.mode,
		RECODER_BENCHMARK_ALL_HARNESSES: '1'
	};
}

/**
 * The toolchain folder a native arm mounts at `/tools`, by name only: which type checkers a pass can run changes its
 * results, while the folder's full path is the operator's own.
 */
export function benchToolchainFlag(environment: NodeJS.ProcessEnv = process.env): Record<string, string> {
	const dir = environment.RECODER_NATIVE_TOOLCHAIN_DIR?.trim();

	return dir ? { nativeToolchain: basename(dir) } : {};
}

function stage({ model, provider, reasoningEffort, runtime, contextWindow, vllm, baseUrl }: ModelConfig): StageModel {
	return {
		model,
		provider: vllm ? 'opencode' : (provider ?? 'openai-compatible'),
		...(vllm && { endpoint: vllmEndpointIdentity(baseUrl) }),
		effort: reasoningEffort ?? 'default',
		sampling: runtime ?? 'default',
		contextSize: contextWindow
	};
}

async function agentVersion(provider: string): Promise<string | undefined> {
	const agent = agentById(provider);

	if (!agent) return undefined;

	const status = await agent.quickStatus();

	return status.installed ? (status.version ?? UNKNOWN) : 'not installed';
}

export async function captureBenchIdentity(
	config: BenchConfig,
	root: string,
	labels: PrLabel[],
	signal: AbortSignal,
	listed: ModelLookup['listed'] = new Map(),
	readServer = serverIdentity,
	readAgent = agentVersion
) {
	const { tuning, timeoutMs } = benchReviewOptions(config, root, config.cases[0]!);

	/**
	 * The dataset fingerprint re-reads every file, so it starts first and runs beside the server and model capture. It
	 * is awaited only after them, so its failure is marked handled here and is still thrown at that await.
	 */
	const fingerprint = benchmarkDatasetIdentity(root);

	fingerprint.catch(() => undefined);

	bootHeadless();

	const judge = judgeModel(config.judge, config.judgeEffort, signal).model;

	return withRunScope(
		tuning,
		{ stop: openRunSignal(signal, timeoutMs), limitMs: MODEL_LOOKUP_LIMIT_MS, listed },
		async () => {
			const selected = new Set(config.cases);
			const { maxFiles, maxDiffChars, maxFileChars } = effectiveReviewEnv();

			const models = {
				orchestrator: stage(configForOrchestrator()),
				specialist: stage(configForSubagent())
			};

			const providers = new Set([...Object.values(models).map(({ provider }) => provider), judge.provider]);

			providers.delete('opencode');

			const [server, versions] = await Promise.all([
				readServer(),
				Promise.all([...providers].map(async (provider) => [provider, await readAgent(provider)] as const))
			]);

			const { RECODER_REVIEW_NETWORK_ALLOWLIST: _productAllowlist, ...serverFlags } = server.flags;

			const agents = Object.fromEntries(
				versions.filter((entry): entry is readonly [string, string] => entry[1] !== undefined)
			);

			const binary = isCompiledBinary() ? fileVersion(process.execPath) : undefined;

			const captured = await captureIdentity({
				dataset: root,
				tasks: labels.filter(({ id }) => selected.has(id)),
				taskSet: config.subset,
				adjudications: {},
				settings: {
					resolvedModels: models,
					limits: {
						maxFiles,
						maxDiffChars,
						maxFileChars,
						subagentCap: subagentCapOf(tuning),
						tokenBudget: tuning.budget,
						reportLowSeverity: effectiveReportLowSeverity(),
						benchmarkBudgetUsd: config.budgetCap ?? NO_SPEND_CAP
					}
				},
				judge,
				harness: server.code,
				server: {
					...server,
					flags: {
						...serverFlags,
						...benchWorkerFlags(config),
						...benchToolchainFlag(),
						benchmarkNetwork: String(!!config.network)
					}
				},
				execution: {
					mode: config.subset === 'full' ? 'full' : 'partial',
					auto: false,
					concurrency: config.concurrency,
					timeoutMs: timeoutMs ?? server.policy.analysisDeadlineMs ?? 0,
					runsPerPr: 1,
					baselineCache: false
				}
			});

			const { hash: _hash, version: _version, ...fields } = captured;

			return withHash({
				...fields,
				code: binary ? { server: binary, harness: binary } : captured.code,
				tools: { ...captured.tools, agents },
				caches: binary
					? Object.fromEntries(
							Object.entries(captured.caches).map(([key, value]) => [key, value === UNKNOWN ? binary : value])
						)
					: captured.caches,
				dataset: { ...captured.dataset, labels: await fingerprint }
			});
		}
	);
}
