import { ScrollArea } from '@recoder/ui';
import { HELD_OUT, LANGUAGES } from '~/lib/benchmarks/data';

import { Figure } from './figure';

/** Figure 4: the held-out PRs by language, bug PRs and clean controls, with the repositories they come from. */
export function DatasetFigure() {
	return (
		<Figure
			number={4}
			caption={`The ${HELD_OUT.prs} held-out PRs: ${HELD_OUT.bugPrs} each introduced one labeled bug, and ${HELD_OUT.controls} are clean controls.`}
		>
			<ScrollArea orientation="horizontal" className="bench-table-scroll">
				<table className="bench-table bench-dataset">
					<thead>
						<tr>
							<th scope="col">Language</th>
							<th scope="col" data-numeric>
								Bug PRs
							</th>
							<th scope="col" data-numeric>
								Controls
							</th>
							<th scope="col">Repositories</th>
						</tr>
					</thead>
					<tbody>
						{LANGUAGES.map((language) => (
							<tr key={language.name}>
								<th scope="row" className="bench-model-name">
									{language.name}
								</th>
								<td className="bench-num">{language.bugPrs}</td>
								<td className="bench-num">{language.controls}</td>
								<td className="bench-repos">{language.repos.join(', ')}</td>
							</tr>
						))}
					</tbody>
				</table>
			</ScrollArea>
		</Figure>
	);
}
