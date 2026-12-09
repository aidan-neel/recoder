import type { Metadata } from 'next';

import { BenchmarksPage } from '~/components/benchmarks/benchmarks-page';
import { INTRO } from '~/lib/benchmarks/prose';
import { SITE_URL } from '~/lib/site';

const URL = `${SITE_URL}/benchmarks`;

export const metadata: Metadata = {
	title: 'Benchmarks · Recoder',
	description: INTRO,
	alternates: { canonical: URL },
	openGraph: { title: 'Recoder benchmarks', description: INTRO, url: URL, type: 'article' }
};

export default function Benchmarks() {
	return <BenchmarksPage />;
}
