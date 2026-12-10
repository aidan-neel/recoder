import { Icon, Pill, StaticMarkdown } from '@recoder/ui';

import { DocBar } from '~/components/docs/doc-bar';
import { DOC_CODE } from '~/components/docs/doc-code';
import { DATA_STATUS, RUN } from '~/lib/benchmarks/data';
import { benchmarksMarkdown } from '~/lib/benchmarks/markdown';
import { INTRO, LIMITS, METHOD, MOCK_NOTE } from '~/lib/benchmarks/prose';
import { BENCHMARK_SECTIONS } from '~/lib/benchmarks/sections';

import { DatasetStrip } from './dataset-strip';
import { BenchSection } from './figure';
import { FocusProvider } from './focus-context';
import { FrontierFigure } from './frontier-figure';
import { KeyCallouts } from './key-callouts';
import { Leaderboard } from './leaderboard';
import { SignalMatrix } from './signal-matrix';

function Prose({ children }: { children: string }) {
	return (
		<StaticMarkdown className="docs-prose bench-prose" code={DOC_CODE}>
			{children}
		</StaticMarkdown>
	);
}

const META = [
	RUN.date,
	`${RUN.prs} held-out PRs`,
	`${RUN.bugPrs} bug · ${RUN.controls} clean`,
	`${RUN.repos} repos`,
	`Judge ${RUN.judge} (${RUN.judgeEffort})`,
	`Effort ${RUN.effort}`,
	'Two-pass harness'
];

/**
 * The benchmarks: the run's title and facts, four leaders, then numbered
 * sections whose figures all follow one focused model: the frontier, the
 * leaderboard, the signal matrix and the dataset, then the method and limits.
 */
export function BenchmarksPage() {
	const [frontier, leaderboard, signals, dataset, method] = BENCHMARK_SECTIONS;

	return (
		<>
			<DocBar
				crumb="Research"
				title="Benchmarks"
				sections={BENCHMARK_SECTIONS.map(({ id, title }) => ({ id, title }))}
				markdown={benchmarksMarkdown()}
			/>
			<FocusProvider>
				<article className="bench-column">
					<header className="bench-intro">
						<h1 className="bench-title">{RUN.name}</h1>
						<p className="bench-meta">
							{META.map((item) => (
								<span key={item}>{item}</span>
							))}
							{DATA_STATUS === 'mock' && (
								<Pill tone="medium" icon={<Icon name="info" />} title={MOCK_NOTE}>
									Design mock data
								</Pill>
							)}
						</p>
						<Prose>{INTRO}</Prose>
					</header>
					<div className="bench-wide">
						<KeyCallouts />
					</div>
					<BenchSection section={frontier}>
						<FrontierFigure />
					</BenchSection>
					<BenchSection section={leaderboard}>
						<Leaderboard />
					</BenchSection>
					<BenchSection section={signals}>
						<SignalMatrix />
					</BenchSection>
					<BenchSection section={dataset}>
						<DatasetStrip />
					</BenchSection>
					<BenchSection
						section={method}
						lede={
							<>
								<Prose>{METHOD}</Prose>
								<h3 className="bench-subhead">Limits</h3>
								<Prose>{LIMITS}</Prose>
								{MOCK_NOTE && <p className="bench-footnote">{MOCK_NOTE}</p>}
							</>
						}
					/>
				</article>
			</FocusProvider>
		</>
	);
}
