import type { MetadataRoute } from 'next';

import { BENCHMARKS_NAV } from '~/lib/benchmarks/sections';
import { docHref, docs } from '~/lib/docs';
import { SITE_URL } from '~/lib/site';

/** The home page, every docs page and the benchmarks. */
export default function sitemap(): MetadataRoute.Sitemap {
	return [
		{ url: SITE_URL },
		...docs.map((doc) => ({ url: `${SITE_URL}${docHref(doc)}` })),
		{ url: `${SITE_URL}${BENCHMARKS_NAV.href}` }
	];
}
