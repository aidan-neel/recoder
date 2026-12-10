import type { XAxis, YAxis } from '~/lib/benchmarks/axes';
import { metricByKey, type Model } from '~/lib/benchmarks/metrics';

interface PlotTableProps {
	shown: readonly Model[];
	frontier: readonly Model[];
	x: XAxis;
	y: YAxis;
}

/** The plot's numbers as a table for screen readers, in the order the frontier ranks them. */
export function PlotTable({ shown, frontier, x, y }: PlotTableProps) {
	const onFrontier = new Set(frontier.map((model) => model.id));
	const sign = metricByKey(y.key).better === 'higher' ? -1 : 1;
	const rows = [...shown].sort((a, b) => sign * (a[y.key] - b[y.key]));

	return (
		<table className="sr-only">
			<caption>
				{y.title} against {x.title.toLowerCase()}, one row per model shown
			</caption>
			<thead>
				<tr>
					<th scope="col">Model</th>
					<th scope="col">{y.label}</th>
					<th scope="col">{x.label}</th>
					<th scope="col">On the {x.noun} frontier</th>
				</tr>
			</thead>
			<tbody>
				{rows.map((model) => (
					<tr key={model.id}>
						<th scope="row">{model.name}</th>
						<td>{metricByKey(y.key).format(model[y.key])}</td>
						<td>{metricByKey(x.key).format(model[x.key])}</td>
						<td>{onFrontier.has(model.id) ? 'Yes' : 'No'}</td>
					</tr>
				))}
			</tbody>
		</table>
	);
}
