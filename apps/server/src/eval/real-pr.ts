import { auditRealPrCase } from './real-pr-audit';
import { blameFix } from './real-pr-blame';
import { buildRealPrDataset } from './real-pr-build';

const [command, ...args] = Bun.argv.slice(2);

switch (command) {
	case 'build':
		if (args.length !== 3) throw new Error('Usage: eval:real-pr build <manifest> <source-clones> <new-dataset-dir>');
		await buildRealPrDataset(args[0]!, args[1]!, args[2]!);
		break;
	case 'blame':
		if (args.length !== 2) throw new Error('Usage: eval:real-pr blame <source-clone> <fix-commit-sha>');
		console.log(JSON.stringify(blameFix(args[0]!, args[1]!), null, '\t'));
		break;
	case 'audit':
		if (args.length < 2 || args.length > 3)
			throw new Error('Usage: eval:real-pr audit <dataset> <case-id> [prompt-dir]');
		console.log(JSON.stringify(await auditRealPrCase(args[0]!, args[1]!, args[2]), null, '\t'));
		break;
	default:
		throw new Error('Expected an eval:real-pr command: build, blame, or audit');
}
