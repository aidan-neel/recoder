import type { NavPage } from '~/lib/docs';

/** The benchmarks page's sections in page order; the ids are the anchors the nav and the search link to. */
export const BENCHMARK_SECTIONS = [
	{ id: 'frontier', title: 'Frontier' },
	{ id: 'results', title: 'Results' },
	{ id: 'lift', title: 'Raw vs Recoder' },
	{ id: 'flash-and-deep', title: 'Flash and Deep' },
	{ id: 'methodology', title: 'Methodology' },
	{ id: 'limitations', title: 'Limitations' }
] as const;

export const BENCHMARKS_NAV: NavPage = {
	href: '/benchmarks',
	title: 'Benchmarks',
	sections: BENCHMARK_SECTIONS.map(({ id, title }) => ({ id, title }))
};
