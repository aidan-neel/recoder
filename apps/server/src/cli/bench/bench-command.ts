import { EXIT } from '../exit.js';
import { writeStdout } from '../output/streams.js';
import { withSpinner } from '../terminal/spinner.js';
import type { Terminal } from '../terminal/terminal.js';
import type { BenchRequest } from './bench-args.js';
import { datasetSummaryView } from './bench-view.js';
import { addDataset, auditDataset, listDatasets, verifyDataset } from './dataset.js';

export async function runBenchCommand(request: BenchRequest, terminal: Terminal) {
	const print = (data: object, human: string) =>
		writeStdout(`${terminal.audience === 'program' ? JSON.stringify({ schemaVersion: 1, ...data }) : human}\n`);

	if (request.kind === 'add' || request.kind === 'verify') {
		const summary = await withSpinner(
			request.kind === 'add' ? 'Adding the dataset' : 'Checking the dataset',
			terminal,
			() => (request.kind === 'add' ? addDataset(request.source) : verifyDataset(request.name))
		);

		await print({ dataset: summary }, datasetSummaryView(summary, terminal.out));

		return EXIT.ok;
	}

	switch (request.kind) {
		case 'run':
			return (await import('./run-command.js')).runBenchmark(request.args, terminal);

		case 'list': {
			const datasets = await listDatasets();

			await print({ datasets }, datasets.join('\n') || 'No datasets installed. Use recoder bench dataset add.');
			break;
		}

		case 'audit': {
			const audit = await withSpinner(`Auditing ${request.caseId}`, terminal, () =>
				auditDataset(request.name, request.caseId, request.prompts)
			);

			await print({ audit }, `${audit.case}: passed blind audit (${audit.prompts} captured prompts checked).`);
			break;
		}
	}

	return EXIT.ok;
}
