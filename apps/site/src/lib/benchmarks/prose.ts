import { HELD_OUT, HELD_OUT_CASES, LANGUAGES, SOL_PARTIAL, type ModelId } from './data';
import { bugsPerPr, formatBugs, formatFalse, formatUsd, modelById, resultFor } from './metrics';

/**
 * The benchmarks page's running text, as Markdown the kit renders with the
 * docs' code blocks. Every number is read from `data.ts`, so the text can
 * never disagree with the figures beside it.
 */

const XHIGH_FULL: readonly ModelId[] = ['sonnet', 'opus', 'terra'];

/** "Claude Sonnet 5.5 goes from 1.45 to 1.73" for one model at xhigh. */
function xhighGain(model: ModelId): string {
	const raw = resultFor(model, 'raw', 'xhigh');
	const recoder = resultFor(model, 'recoder', 'xhigh');

	return `${raw.modelInfo.name} from ${formatBugs(raw.bugsPerPr)} to ${formatBugs(recoder.bugsPerPr)}`;
}

const terra = resultFor('terra', 'recoder', 'xhigh');
const solRaw = resultFor('sol', 'raw', 'xhigh');
const partial = SOL_PARTIAL.arm;
const partialRaw = SOL_PARTIAL.rawSamePrs;
const rust = LANGUAGES.find((language) => language.name === 'Rust');
const rustPrs = rust ? rust.bugPrs + rust.controls : 0;
const caseList = HELD_OUT_CASES.join(',');

export const INTRO = `How many real bugs Recoder's native review finds in pull requests it has never seen, compared with the same models run through their own CLIs, and what each review costs. These are the configurations in [pull request #281](https://github.com/aidan-neel/recoder/pull/281), not yet in a release. One run per arm on ${HELD_OUT.prs} held-out PRs, scored by one judge.`;

export const FRONTIER = `At xhigh, Recoder finds more bugs per PR than the raw harness for every model with a full run (${XHIGH_FULL.map(xhighGain).join(', ')}), and a smaller share of its findings is judged false for all three. Recoder costs more per PR at both efforts. ${terra.modelInfo.name} on Recoder is the cheapest way past 2 bugs per PR, at ${formatUsd(terra.reviewerUsd)}.`;

export const RESULTS = `At xhigh, the raw ${solRaw.modelInfo.name} harness finds the most bugs of any full run, ${formatBugs(solRaw.bugsPerPr)} per PR, with ${formatFalse(solRaw)} of its findings judged false. No complete arm had a false positive on a clean control PR.`;

export const LIFT = `In all six full comparisons, Recoder finds more bugs and more ±4-line clusters than the raw harness, has a smaller share of findings judged false, and finds at least as many of the labeled bugs. ${modelById(partial.model).name} is not settled: its Recoder run stopped after ${partial.scored} PRs, where it found ${formatBugs(bugsPerPr(partial))} bugs per PR against ${formatBugs(bugsPerPr(partialRaw))} for the raw harness on the same PRs, with ${formatFalse(partial)} judged false against ${formatFalse(partialRaw)}, and ${partial.controlFalsePositives} false positive on a clean control PR.`;

export const METHODOLOGY = `The held-out split holds ${HELD_OUT.prs} pull requests from \`real-pr-curated\`, a set of ${HELD_OUT.curated} PRs from ${HELD_OUT.curatedRepos} open-source repositories. Each of the ${HELD_OUT.bugPrs} bug PRs introduced a bug that its project later fixed upstream; the ${HELD_OUT.controls} control PRs are clean changes, where any finding is a false alarm. Recoder's settings were chosen on a separate ${HELD_OUT.devPrs}-PR dev split.

Every review ran blind and offline. The reviewer sees the PR's base and head, never the upstream fix, and has no network, but it can run the project's tests with pinned offline toolchains for Go, Node, Bun, Rust and Python.

**Raw harness.** Recoder's own captured review prompt for each PR, sent to the model's CLI (\`claude -p\` or \`codex exec\`) with that CLI's default system prompt and tools, in an offline sandbox. It has none of Recoder's pipeline: no Recoder toolset, no anchoring of findings to the diff, no merging of duplicates and no second look.

**Recoder.** Both efforts ran native review from the branch of [pull request #281](https://github.com/aidan-neel/recoder/pull/281), which is not merged; the release on main reviews differently. At xhigh, GPT-6.1 Terra and GPT-6.2 Sol ran its two-pass default at \`cf31d518\`: a second pass sees what the first found and looks for other bugs. Claude Sonnet 5.5 and Claude Opus 5.5 ran the flagged precursor of that default at \`a5df9293\`, whose prompts are byte-identical. At high, all three ran the earlier default at \`cba86bcd\`: one pass for each of three lenses (logic, contracts, state) and a refute-only skeptic on the same model.

**Scoring.** GPT-6.1 Terra at high effort, through Codex, judges every published finding against the PR's code with the same prompts for every arm. A finding that matches a labeled bug counts toward labeled recall; any other finding the judge confirms counts as an additional bug. Bugs per PR is all confirmed bugs over scored PRs. The false-positive share counts findings judged false; findings judged real but not bugs, such as style suggestions, count as neither. ±4-line clusters merge confirmed findings in one file within 4 lines of each other, a conservative lower bound on distinct bugs.

**Price.** The reviewer's tokens at list prices, averaged over scored PRs. The judge adds $0.004 to $0.010 per PR, shown in each point's tip. Machine time is not counted.

### Reproduce

The xhigh Recoder rows run from \`cf31d518\` with an offline toolchain directory (Go, Node, Bun, Rust and Python builds) and a 15-minute attempt limit. Swap the reviewer for \`claude-code:claude-sonnet-5-5\` or \`claude-code:claude-opus-5-5\` to run the other models.

\`\`\`sh
git checkout cf31d518 && bun install
bun run recoder bench dataset add frontier-pr-v1
bun run recoder bench dataset verify real-pr-curated
export RECODER_NATIVE_TOOLCHAIN_DIR=/path/to/toolchain RECODER_BENCHMARK_ATTEMPT_TIMEOUT_MS=900000
bun run recoder -p bench run --dataset real-pr-curated --only ${caseList} --mode native --reviewer codex:gpt-6.1-terra --reviewer-effort xhigh --judge codex:gpt-6.1-terra --judge-effort high --budget-cap 50 --yes
\`\`\``;

export const LIMITATIONS = `- **One run per arm.** There are no confidence intervals. With ${HELD_OUT.prs} PRs, a gap of a few confirmed bugs between two arms is a lead, not a settled result.
- **A small, public set.** ${HELD_OUT.prs} held-out PRs from ${new Set(LANGUAGES.flatMap((language) => language.repos)).size} repositories, with only ${rustPrs} PRs in Rust. The PRs are public, so a model may have seen the code or the upstream fix in training.
- **One judge.** Every verdict comes from GPT-6.1 Terra, which is also one of the reviewers and may favor findings like its own.
- **A partial run.** ${modelById(partial.model).name} on Recoder: ${SOL_PARTIAL.reason} Its point and row are marked and are not comparable with full runs.
- **Not a release.** Every Recoder row comes from an unmerged branch, and the xhigh and high rows from different commits, so the effort switch compares more than effort.`;
