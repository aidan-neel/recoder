import type { NavPage } from '~/lib/docs';

export const BENCHMARK_SECTIONS = [
	{ id: 'frontier', title: 'The frontier' },
	{ id: 'leaderboard', title: 'Leaderboard' },
	{ id: 'signals', title: 'Signal matrix' },
	{ id: 'dataset', title: 'Dataset' },
	{ id: 'method', title: 'Method and limits' }
] as const;

export const BENCHMARKS_NAV: NavPage = {
	href: '/benchmarks',
	title: 'Benchmarks',
	sections: BENCHMARK_SECTIONS.map(({ id, title }) => ({ id, title }))
};
