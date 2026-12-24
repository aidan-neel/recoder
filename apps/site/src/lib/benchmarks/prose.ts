import { HELD_OUT, HELD_OUT_CASES, LANGUAGES, SOL_PARTIAL, type ModelId } from './data';
import { distinctPerPr, LARGE_SET, SEARCH_SETS } from './flash-deep';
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

const opus56 = resultFor('opus-5-6', 'recoder', 'high');
const opus55High = resultFor('opus', 'recoder', 'high');
const astra62 = resultFor('astra-6-2', 'recoder', 'high');
const astra63 = resultFor('astra-6-3', 'recoder', 'high');
const helium = resultFor('helium', 'recoder', 'high');
const terra = resultFor('terra', 'recoder', 'xhigh');
const solRaw = resultFor('sol', 'raw', 'xhigh');
const partial = SOL_PARTIAL.arm;
const partialRaw = SOL_PARTIAL.rawSamePrs;
const rust = LANGUAGES.find((language) => language.name === 'Rust');
const rustPrs = rust ? rust.bugPrs + rust.controls : 0;
const [large, small] = SEARCH_SETS;
const [largeFlash, largeDeep] = large.runs;
const [smallFlash, smallDeep] = small.runs;
const caseList = HELD_OUT_CASES.join(',');

export const INTRO = `How many real bugs Recoder's native review finds in pull requests it has never seen, compared with earlier models and raw CLIs, and what each review costs. One run per arm on ${HELD_OUT.prs} held-out PRs: the four latest high-effort runs use Recoder's two-pass default on \`main\` judged by Gemini 4 Neon, alongside the earlier Terra-judged baseline arms. All of those are Flash, the default review; [Deep](#flash-and-deep) searches harder and finds twice as many bugs on large pull requests.`;

export const FRONTIER = `At high effort on Recoder's current two-pass default, ${astra62.modelInfo.name} leads at ${formatBugs(astra62.bugsPerPr)} bugs per PR (${astra62.clusters} ±4-line clusters) for ${formatUsd(astra62.reviewerUsd)}, followed by ${astra63.modelInfo.name} at ${formatBugs(astra63.bugsPerPr)} (${astra63.controlFalsePositives} control false positives) and ${helium.modelInfo.name} at ${formatBugs(helium.bugsPerPr)}. ${opus56.modelInfo.name} reaches ${formatBugs(opus56.bugsPerPr)} bugs per PR with ${formatFalse(opus56)} judged false and ${opus56.controlFalsePositives} control false positives at ${formatUsd(opus56.reviewerUsd)}, up from ${formatBugs(opus55High.bugsPerPr)} for ${opus55High.modelInfo.name}. At xhigh, Recoder beats the raw harness for every full run (${XHIGH_FULL.map(xhighGain).join(', ')}), and ${terra.modelInfo.name} on Recoder is the cheapest way past 2 bugs per PR at ${formatUsd(terra.reviewerUsd)}.`;

export const RESULTS = `At high effort, ${astra62.modelInfo.name} finds the most bugs (${formatBugs(astra62.bugsPerPr)} per PR, ${astra62.clusters} clusters), ${astra63.modelInfo.name} finds ${formatBugs(astra63.bugsPerPr)} with ${astra63.controlFalsePositives} control false positives, and ${opus56.modelInfo.name} keeps the lowest false-positive share among the Neon-judged runs at ${formatFalse(opus56)}. At xhigh, the raw ${solRaw.modelInfo.name} harness leads full Terra-judged runs at ${formatBugs(solRaw.bugsPerPr)} bugs per PR (${formatFalse(solRaw)} false).`;

export const LIFT = `In all six paired raw-versus-Recoder comparisons, Recoder finds more bugs and more ±4-line clusters than the raw harness, has a smaller share of findings judged false, and finds at least as many of the labeled bugs. ${modelById(partial.model).name} is not settled: its Recoder run stopped after ${partial.scored} PRs, where it found ${formatBugs(bugsPerPr(partial))} bugs per PR against ${formatBugs(bugsPerPr(partialRaw))} for the raw harness on the same PRs, with ${formatFalse(partial)} judged false against ${formatFalse(partialRaw)}, and ${partial.controlFalsePositives} false positive on a clean control PR.`;

export const FLASH_AND_DEEP = `**Flash** is the default: two passes over the whole change, the second looking for what the first missed. **Deep** splits the change into slices, sends a reviewer into each one, searches again knowing what was found, and has a separate reviewer check every bug before you see it.

On ${large.prs} large pull requests Deep found ${distinctPerPr(large, largeDeep)} distinct bugs per PR against ${distinctPerPr(large, largeFlash)} for Flash, and more on every one of them, for ${formatUsd(largeDeep.usd)} against ${formatUsd(largeFlash.usd)} a review. On the ${small.prs} held-out PRs, which are mostly small, it found ${smallDeep.distinct} bugs against ${smallFlash.distinct}, a gap too narrow to settle. Use Flash for everyday changes and Deep when a change is large or risky.

Deep ran the code merged as \`c7a918d5\` and Flash an earlier commit of the same change. Both were scored by a stricter judge than the rest of this page: GPT-6.3 Astra at medium effort with the whole repository and the means to run code, merging findings that name the same bug. These numbers do not compare with the figures above. The large set is ${large.prs} merged PRs of ${LARGE_SET.minLines} to ${LARGE_SET.maxLines} changed lines from ${LARGE_SET.repos.map((repo) => `\`${repo}\``).join(', ')}, picked because several of their bugs were later fixed upstream, so an average large PR likely holds fewer.`;

export const METHODOLOGY = `The held-out split holds ${HELD_OUT.prs} pull requests from \`real-pr-curated\`, a set of ${HELD_OUT.curated} PRs from ${HELD_OUT.curatedRepos} open-source repositories. Each of the ${HELD_OUT.bugPrs} bug PRs introduced a bug that its project later fixed upstream; the ${HELD_OUT.controls} control PRs are clean changes, where any finding is a false alarm. Recoder's settings were chosen on a separate ${HELD_OUT.devPrs}-PR dev split.

Every review ran blind and offline. The reviewer sees the PR's base and head, never the upstream fix, and has no network, while offline functional checks run inside the isolated sandbox.

**Raw harness.** Recoder's own captured review prompt for each PR, sent to the model's CLI (\`claude -p\` or \`codex exec\`) with that CLI's default system prompt and tools, in an offline sandbox. It has none of Recoder's pipeline: no Recoder toolset, no anchoring of findings to the diff, no merging of duplicates and no second look.

**Recoder.** Current \`main\` runs Recoder's two-pass exclusion default across every native adapter (Claude Code, Codex, Antigravity, Devin and OpenCode): a second pass sees what the first found and looks for other bugs. The four latest high-effort rows (${opus56.modelInfo.name}, ${astra63.modelInfo.name}, ${astra62.modelInfo.name} and ${helium.modelInfo.name}) ran on that default at \`470f5540\`. At xhigh, GPT-6.1 Terra and GPT-6.2 Sol ran the two-pass default at \`cf31d518\`, and Claude Sonnet 5.5 and Claude Opus 5.5 ran its byte-identical precursor at \`a5df9293\`. The earlier high-effort rows for Sonnet 5.5, Opus 5.5 and Terra ran the prior three-lens default at \`cba86bcd\`.

**Scoring.** The four latest high-effort rows were scored by **Gemini 4 Neon** at high effort through Antigravity; the earlier baseline and xhigh rows were scored by **GPT-6.1 Terra** at high effort through Codex, using the same judge prompts. A finding that matches a labeled bug counts toward labeled recall; any other finding the judge confirms counts as an additional bug. Bugs per PR is all confirmed bugs over scored PRs. The false-positive share counts findings judged false; findings judged real but not bugs, such as style suggestions, count as neither. ±4-line clusters merge confirmed findings in one file within 4 lines of each other, a conservative lower bound on distinct bugs.

**Price.** The reviewer's tokens at catalog list prices, averaged over scored PRs. Each point's tooltip also shows the total with the judge included. Machine time is not counted.

### Reproduce

The latest high-effort Recoder rows run from \`main\` with a 15-minute attempt limit and Gemini 4 Neon as the judge. Swap \`--reviewer\` for \`codex:gpt-6.2-astra\`, \`codex:gpt-6.3-astra\` or \`antigravity:gemini-helium\` to run the other models.

\`\`\`sh
bun run recoder bench dataset add frontier-pr-v1
bun run recoder bench dataset verify real-pr-curated
export RECODER_BENCHMARK_ATTEMPT_TIMEOUT_MS=900000
bun run recoder -p bench run --dataset real-pr-curated --only ${caseList} --mode native --reviewer claude-code:claude-opus-5-6 --reviewer-effort high --judge antigravity:gemini-4-neon --judge-effort high --budget-cap none --yes
\`\`\``;

export const LIMITATIONS = `- **Two judges across waves.** The four new high-effort runs (${opus56.modelInfo.name}, ${astra62.modelInfo.name}, ${astra63.modelInfo.name}, ${helium.modelInfo.name}) were scored by Gemini 4 Neon (high), while the earlier baseline and xhigh rows were scored by GPT-6.1 Terra (high). Each row and tooltip names its judge; small gaps across different judges are not directly comparable.
- **Same-family judging.** Gemini 4 Neon belongs to the same model family as ${helium.modelInfo.name}, and GPT-6.1 Terra judged its own earlier rows.
- **One run per arm.** There are no confidence intervals. With ${HELD_OUT.prs} PRs, a gap of a few confirmed bugs between two arms is a lead, not a settled result.
- **A small, public set.** ${HELD_OUT.prs} held-out PRs from ${new Set(LANGUAGES.flatMap((language) => language.repos)).size} repositories, with only ${rustPrs} PRs in Rust. The PRs are public, so a model may have seen the code or the upstream fix in training.
- **A partial run.** ${modelById(partial.model).name} on Recoder: ${SOL_PARTIAL.reason} Its point and row are marked and are not comparable with full runs.
- **Different commits across waves.** The earlier high-effort rows for Sonnet 5.5, Opus 5.5 and Terra ran the older three-lens default (\`cba86bcd\`), while the four new high-effort rows and the xhigh rows ran the two-pass default.`;
