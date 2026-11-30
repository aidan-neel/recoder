'use client';

import { useState } from 'react';

import { useListStore } from '../api/client';

/** The repository browser's open state, as a screen hands it to the dialog. */
interface ConnectRepository {
	open: boolean;
	setOpen: (open: boolean) => void;
}

/**
 * Opens the repository browser from a screen that has nothing to show without a repository. The screen owns the
 * dialog, not its empty state, which goes away under the dialog once a repository is added. Closing it reads the
 * shared list again, so the sidebar and the pull requests show what was added, then `reread` reads whatever else the
 * screen shows.
 */
export function useConnectRepository(reread?: () => void): ConnectRepository {
	const list = useListStore();
	const [open, setShown] = useState(false);

	function setOpen(next: boolean): void {
		setShown(next);

		if (next) return;

		list.reload();
		reread?.();
	}

	return { open, setOpen };
}
