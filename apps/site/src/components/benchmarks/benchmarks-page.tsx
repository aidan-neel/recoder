import { StaticMarkdown } from '@recoder/ui';

import { DocBar } from '~/components/docs/doc-bar';
import { DOC_CODE } from '~/components/docs/doc-code';
import { HELD_OUT, MODELS } from '~/lib/benchmarks/data';
import { benchmarksMarkdown } from '~/lib/benchmarks/markdown';
import { FLASH_AND_DEEP, FRONTIER, INTRO, LIFT, LIMITATIONS, METHODOLOGY, RESULTS } from '~/lib/benchmarks/prose';
import { BENCHMARK_SECTIONS } from '~/lib/benchmarks/sections';

import { DatasetFigure } from './dataset-figure';
import { BenchSection } from './figure';
import { FlashDeepFigure } from './flash-deep-figure';
import { FrontierFigure } from './frontier-figure';
import { LiftFigure } from './lift-figure';
import { ResultsTable } from './results-table';

function Prose({ children }: { children: string }) {
	return (
		<StaticMarkdown className="docs-prose bench-prose" code={DOC_CODE}>
			{children}
		</StaticMarkdown>
	);
}

const META = [HELD_OUT.date, `${HELD_OUT.prs} held-out PRs`, `${MODELS.length} models`, `Judges: ${HELD_OUT.judges}`];

/**
 * The benchmarks: a title with the run's facts under it, then numbered
 * sections with their titles in a gutter (the frontier, every result, what
 * Recoder adds over the raw harness, what Deep adds over Flash, the method and
 * the limits), each figure numbered and captioned.
 */
export function BenchmarksPage() {
	const [frontier, results, lift, flashAndDeep, methodology, limitations] = BENCHMARK_SECTIONS;

	return (
		<>
			<DocBar
				crumb="Research"
				title="Benchmarks"
				sections={BENCHMARK_SECTIONS.map(({ id, title }) => ({ id, title }))}
				markdown={benchmarksMarkdown()}
			/>
			<article className="bench-column">
				<header className="bench-intro">
					<h1 className="bench-title">Benchmarks</h1>
					<p className="bench-meta">
						{META.map((item) => (
							<span key={item}>{item}</span>
						))}
					</p>
					<Prose>{INTRO}</Prose>
				</header>
				<BenchSection section={frontier}>
					<Prose>{FRONTIER}</Prose>
					<FrontierFigure />
				</BenchSection>
				<BenchSection section={results}>
					<Prose>{RESULTS}</Prose>
					<ResultsTable />
				</BenchSection>
				<BenchSection section={lift}>
					<Prose>{LIFT}</Prose>
					<LiftFigure />
				</BenchSection>
				<BenchSection section={flashAndDeep}>
					<Prose>{FLASH_AND_DEEP}</Prose>
					<FlashDeepFigure />
				</BenchSection>
				<BenchSection section={methodology}>
					<DatasetFigure />
					<Prose>{METHODOLOGY}</Prose>
				</BenchSection>
				<BenchSection section={limitations}>
					<Prose>{LIMITATIONS}</Prose>
				</BenchSection>
			</article>
		</>
	);
}
