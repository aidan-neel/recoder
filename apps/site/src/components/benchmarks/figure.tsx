import type { ReactNode } from 'react';

import { BENCHMARK_SECTIONS } from '~/lib/benchmarks/sections';

interface FigureProps {
	number: number;
	caption: ReactNode;
	children: ReactNode;
}

/** A numbered figure: the chart or table, then its number and a one-line caption in the code face. */
export function Figure({ number, caption, children }: FigureProps) {
	return (
		<figure className="bench-figure">
			{children}
			<figcaption className="bench-caption">
				<span className="bench-caption-number">Figure {number}</span>
				<span>{caption}</span>
			</figcaption>
		</figure>
	);
}

interface SectionProps {
	section: (typeof BENCHMARK_SECTIONS)[number];
	/** Text that sits in the gutter grid beside the title, above the wide figure. */
	lede?: ReactNode;
	children?: ReactNode;
}

/**
 * A numbered section: its number and title in the gutter, linking to itself,
 * an optional lede beside them, and the figure across the column's full width.
 */
export function BenchSection({ section, lede, children }: SectionProps) {
	const { id, title } = section;
	const number = BENCHMARK_SECTIONS.indexOf(section) + 1;

	return (
		<section id={id} className="bench-section" aria-labelledby={`${id}-title`}>
			<header className="bench-gutter">
				<span className="bench-number" aria-hidden>
					{String(number).padStart(2, '0')}
				</span>
				<h2 id={`${id}-title`} className="bench-heading">
					<a href={`#${id}`} className="docs-anchor">
						{title}
					</a>
				</h2>
			</header>
			<div className="bench-lede">{lede}</div>
			{children && <div className="bench-wide">{children}</div>}
		</section>
	);
}
