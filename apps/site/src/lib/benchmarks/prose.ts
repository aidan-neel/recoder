import { DATA_STATUS, LANGUAGES, RUN, SOURCES } from './data';
import { MODELS } from './metrics';

/**
 * The page's running text as Markdown. Every number is read from `data.ts`,
 * so the words cannot disagree with the figures beside them.
 */

const languageList = LANGUAGES.map((language) => language.name).join(', ');
const sourceList = SOURCES.map((source) => `${source.name} (${source.bugPrs + source.controls})`).join(', ');

export const INTRO = `How many real bugs ${MODELS.length} models find in ${RUN.prs} pull requests they have never seen, what each review costs, and how long it takes. Every model runs through the ${RUN.harness} at reasoning effort ${RUN.effort}, and one judge scores every finding.`;

export const MOCK_NOTE =
	DATA_STATUS === 'mock'
		? 'Every per-model number on this page is design mock data at the real scales, not a result. The dataset facts are real.'
		: '';

export const METHOD = `${RUN.name} holds ${RUN.prs} held-out pull requests from ${RUN.repos} open-source repositories in ${languageList}: ${RUN.bugPrs} PRs that each introduced a bug its project later fixed, and ${RUN.controls} clean controls, where any finding is a false alarm. They come from ${sourceList}.

Each model reviews every PR once through the ${RUN.harness} at reasoning effort ${RUN.effort}: a finding pass, then an exclusion pass that drops what it cannot support. Time and tokens are measured per PR from the first request to the final report, and price is the reviewer's tokens at each provider's list rate.

The judge, ${RUN.judge} at effort ${RUN.judgeEffort}, matches each published finding to the labeled bug or rules it real or false. Bugs per PR counts every confirmed bug over all ${RUN.prs} PRs. A ±4 cluster merges confirmed findings in one file within four lines of each other, so one bug reported three ways counts once.`;

export const LIMITS = `- **A small sample.** ${RUN.prs} PRs and one run per model. A gap under about 0.2 bugs per PR is inside run-to-run noise.
- **The judge is a contestant.** ${RUN.judge} scores its own findings as well as everyone else's. Its row is marked, and a second judge is planned.
- **One effort.** Every model ran at ${RUN.effort}. A model that gains more from a higher effort is not shown at its best.`;
