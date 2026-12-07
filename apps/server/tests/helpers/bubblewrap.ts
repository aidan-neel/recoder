/** The runner must allow Bubblewrap to create another namespace from inside the outer sandbox. */
export function supportsNestedBubblewrap(): boolean {
	const bwrap = '/usr/bin/bwrap';

	if (process.platform !== 'linux' || Bun.which(bwrap) === null) return false;

	const mounts = [
		'--ro-bind',
		'/usr',
		'/usr',
		'--symlink',
		'usr/lib',
		'/lib',
		'--symlink',
		'usr/lib64',
		'/lib64',
		'--proc',
		'/proc',
		'--dev',
		'/dev',
		'--tmpfs',
		'/tmp',
		'--chdir',
		'/'
	];

	return (
		Bun.spawnSync([
			bwrap,
			'--unshare-all',
			'--share-net',
			...mounts,
			bwrap,
			'--unshare-all',
			...mounts,
			'/usr/bin/true'
		]).exitCode === 0
	);
}
