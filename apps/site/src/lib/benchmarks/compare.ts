import { formatBugs, formatRatio, METRICS, type Metric, type Model } from './metrics';

/** One metric set side by side for two models: who wins, by how much, and how far apart they sit. */
export interface DeltaRow {
	metric: Metric;
	a: string;
	b: string;
	winner: 'a' | 'b' | null;
	/** The gap as a share of the larger value, 0 to 1, which sets the bar's length. */
	gap: number;
	/** "Sol 1.6× more", "Terra 2 fewer", or "Even". */
	note: string;
}

const EVEN = formatRatio(1);

/** How many times one value is the other, or null when the smaller is zero and a ratio would mean nothing. */
function ratioOf(first: number, second: number): number | null {
	const low = Math.min(first, second);

	return low > 0 ? Math.max(first, second) / low : null;
}

function deltaRow(metric: Metric, a: Model, b: Model): DeltaRow {
	const [left, right] = [a[metric.key], b[metric.key]];
	const formatted = { a: metric.format(left), b: metric.format(right) };
	const ratio = ratioOf(left, right);
	const even = formatted.a === formatted.b || (ratio !== null && formatRatio(ratio) === EVEN);

	if (even) return { metric, ...formatted, winner: null, gap: 0, note: 'Even' };

	const aWins = metric.better === 'higher' ? left > right : left < right;
	const winner = aWins ? a : b;
	const size = ratio === null ? metric.delta(Math.abs(left - right)) : formatRatio(ratio);

	return {
		metric,
		...formatted,
		winner: aWins ? 'a' : 'b',
		gap: Math.abs(left - right) / Math.max(left, right),
		note: `${winner.short} ${size} ${metric.word}`
	};
}

/** Every metric for the pair, in `METRICS` order. */
export function deltaRows(a: Model, b: Model): DeltaRow[] {
	return METRICS.map((metric) => deltaRow(metric, a, b));
}

/** The pair's headline difference: who finds more, and by how many bugs per PR. */
function bugsSentence(a: Model, b: Model): string {
	const difference = formatBugs(Math.abs(a.bugs - b.bugs));

	if (difference === formatBugs(0)) return `${a.short} and ${b.short} find the same number of bugs per PR.`;

	const [lead, other] = a.bugs > b.bugs ? [a, b] : [b, a];

	return `${lead.short} finds ${difference} more bugs per PR than ${other.short}.`;
}

/** How `b` compares to `a` on one cost, or null when the ratio rounds to even. */
function costPhrase(a: number, b: number, better: string, worse: string): { text: string; good: boolean } | null {
	const ratio = formatRatio(Math.max(a, b) / Math.min(a, b));

	if (ratio === EVEN) return null;

	return b < a ? { text: `${ratio} ${better}`, good: true } : { text: `${ratio} ${worse}`, good: false };
}

/** What the second model gives up or gains on price and speed against the first. */
function costSentence(a: Model, b: Model): string {
	const price = costPhrase(a.usd, b.usd, 'cheaper', 'pricier');
	const speed = costPhrase(a.meanSeconds, b.meanSeconds, 'faster', 'slower');

	if (price && speed) {
		const joint = price.good === speed.good ? 'and' : 'but';

		return `${b.short} is ${price.text} ${joint} ${speed.text} than ${a.short}.`;
	}

	if (price) return `${b.short} is ${price.text} than ${a.short} at about the same speed.`;
	if (speed) return `${b.short} costs about the same as ${a.short} and is ${speed.text}.`;

	return `${b.short} costs about the same as ${a.short} and takes about as long.`;
}

/** The compare rail's plain-English verdict for a pinned `a` and a picked `b`. */
export function verdict(a: Model, b: Model): string {
	return `${bugsSentence(a, b)} ${costSentence(a, b)}`;
}
