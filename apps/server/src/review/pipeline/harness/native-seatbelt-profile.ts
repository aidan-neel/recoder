import { dirname, join, relative } from 'node:path';
import { ancestors, SEATBELT_HOST_UNREACHABLE, sbpl } from '../../../sandbox/seatbelt.js';
import type { NativePaths } from './native-paths.js';

/** One macOS native review's folder. Every path is resolved, since Seatbelt matches `/private/var`, not `/var`. */
export interface SeatbeltLayout extends NativePaths {
	root: string;
	tmp: string;
	relay: string;
	/** The agent CLI's resolved executable. */
	binary: string;
	/** Host folders the agent CLI may not read: the person's home, other reviews' folders, Recoder's data. */
	hidden: string[];
	/** Read-only folders a command may run programs from, such as `RECODER_NATIVE_TOOLCHAIN_DIR`. */
	toolchains: string[];
}

export function seatbeltLayout(
	root: string,
	binary: string,
	hidden: string[] = [],
	toolchains: string[] = []
): SeatbeltLayout {
	return {
		root,
		head: join(root, 'head'),
		base: join(root, 'base'),
		git: join(root, 'git'),
		diff: join(root, 'diff'),
		notes: join(root, 'notes'),
		work: join(root, 'notes', 'work'),
		prompt: join(root, 'prompt'),
		output: join(root, 'output'),
		home: join(root, 'home'),
		tmp: join(root, 'tmp'),
		shell: join(root, 'bin', 'bash'),
		relay: join(root, 'relay.sock'),
		binary,
		hidden,
		toolchains
	};
}

/** What a program needs to start on macOS. The person's home, `/private/tmp` and `/private/var/folders` are absent. */
const SYSTEM_READ = [
	'/usr',
	'/bin',
	'/sbin',
	'/System',
	'/Library/Developer/CommandLineTools',
	'/Library/Frameworks',
	'/Applications/Xcode.app',
	'/private/etc',
	'/private/var/db/timezone',
	'/private/var/db/xcode_select_link',
	'/private/var/select'
];

/**
 * Homebrew's prefixes hold toolchains next to service configuration and local databases (`etc`, `var`), so only
 * the toolchain folders are readable, as Bubblewrap hides `/usr/local` on Linux.
 */
const PACKAGE_PREFIXES = ['/usr/local', '/opt/homebrew'];
const PACKAGE_FOLDERS = ['bin', 'lib', 'opt', 'Cellar', 'Frameworks', 'share', 'include'];

const DEVICES =
	'(literal "/dev/null") (literal "/dev/zero") (literal "/dev/random") (literal "/dev/urandom") (literal "/dev/tty") (literal "/dev/dtracehelper") (regex #"^/dev/fd/")';

const subpaths = (dirs: string[]) => dirs.map((dir) => `(subpath ${sbpl(dir)})`).join(' ');

/**
 * The profile of one reviewer command: no network at all, reads limited to the system, toolchains, the head, the
 * base tree and repository when mounted, the diff and the notes, and writes limited to the notes and a scratch folder. It denies by default, so services such as
 * Launch Services, which could open a URL outside the sandbox, stay unreachable.
 */
export function seatbeltCommandProfile(layout: SeatbeltLayout): string {
	return [
		'(version 1)',
		'(deny default)',
		'(allow process-exec process-fork)',
		'(allow signal (target same-sandbox))',
		'(allow process-info* (target same-sandbox))',
		'(allow sysctl-read)',
		'(allow user-preference-read)',
		'(allow ipc-posix-sem ipc-posix-shm-read-data ipc-posix-shm-read-metadata)',
		'(allow mach-lookup (global-name "com.apple.system.opendirectoryd.libinfo") (global-name "com.apple.system.logger") (global-name "com.apple.system.notification_center") (global-name "com.apple.logd"))',
		'(allow file-read-metadata)',
		`(allow file-read* (literal "/") ${subpaths(SYSTEM_READ)} ${DEVICES})`,
		`(deny file-read* ${subpaths(PACKAGE_PREFIXES)})`,
		`(allow file-read* ${subpaths(PACKAGE_PREFIXES.flatMap((prefix) => PACKAGE_FOLDERS.map((folder) => join(prefix, folder))))})`,
		`(allow file-read* ${subpaths([...layout.toolchains, layout.head, layout.base, layout.git, layout.notes, layout.tmp])} (literal ${sbpl(layout.diff)}))`,
		`(allow file-write* ${subpaths([layout.notes, layout.tmp])} ${DEVICES})`,
		`(allow file-ioctl ${DEVICES})`,
		'(deny network*)'
	].join('\n');
}

/**
 * The profile of the agent CLI: the network for its model API but none of this machine's services, except the relay
 * that runs its commands. It reads nothing in the hidden folders but this review's own, writes only its home, notes,
 * output and scratch folder, and starts no program but itself and the relay. A CLI that ignores the relay and starts
 * a shell directly fails, so no command runs with the CLI's network.
 */
export function seatbeltAgentProfile(layout: SeatbeltLayout): string {
	const binaryDir = dirname(layout.binary);
	const sharesHidden = layout.hidden.some((dir) => !relative(binaryDir, dir).startsWith('..'));
	const binaryRead = sharesHidden ? `(literal ${sbpl(layout.binary)})` : `(subpath ${sbpl(binaryDir)})`;

	return [
		'(version 1)',
		'(allow default)',
		...SEATBELT_HOST_UNREACHABLE,
		`(allow network-outbound (remote unix-socket (path-literal ${sbpl(layout.relay)})))`,
		layout.hidden.length ? `(deny file-read* ${subpaths(layout.hidden)})` : '',
		`(allow file-read* (subpath ${sbpl(layout.root)}) ${binaryRead})`,
		`(allow file-read-metadata ${ancestors([layout.root, binaryDir])
			.map((dir) => `(literal ${sbpl(dir)})`)
			.join(' ')})`,
		'(deny file-write*)',
		`(allow file-write* ${subpaths([layout.home, layout.notes, layout.output, layout.tmp])} ${DEVICES})`,
		'(deny process-exec*)',
		`(allow process-exec (literal ${sbpl(layout.binary)}) (literal ${sbpl(layout.shell)}) (regex #"^/usr/bin/perl[0-9.]*$"))`
	]
		.filter(Boolean)
		.join('\n');
}

/**
 * The shell the agent CLI starts. It runs nothing itself: it sends its arguments and folder to Recoder over the
 * review's socket and prints what comes back. Recoder runs the command under `seatbeltCommandProfile`, because a
 * process inside a Seatbelt sandbox cannot start another one. Perl is the one interpreter every macOS ships; taint
 * mode makes it ignore `PERL5OPT` and `PERL5LIB`, so the environment cannot load code into the relay.
 */
export function relayScript(socket: string): string {
	return [
		'#!/usr/bin/perl -T',
		'use strict;',
		'use warnings;',
		'use Cwd qw(getcwd);',
		'use IO::Socket::UNIX;',
		`my $relay = IO::Socket::UNIX->new(Peer => '${socket.replaceAll('\\', '\\\\').replaceAll("'", "\\'")}') or die "recoder: the command relay is not running: $!\\n";`,
		'binmode $relay;',
		'binmode STDOUT;',
		'print {$relay} join("\\0", getcwd() // "", scalar @ARGV, @ARGV), "\\0";',
		'my $status = <$relay>;',
		'die "recoder: the command relay closed without a result\\n" unless defined $status;',
		'local $/ = \\65536;',
		'while (my $chunk = <$relay>) { print STDOUT $chunk; }',
		'exit int($status);',
		''
	].join('\n');
}
