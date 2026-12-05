/** How old a catalog from a sign-in check may be for the next listing to take it instead of running the CLI again. */
const CHECKED_CATALOG_MS = 60_000;

/**
 * The catalog an agent's sign-in check printed, for CLIs whose sign-in check is itself their model listing. The next
 * listing takes it once, within a minute, instead of starting the same subprocess seconds later; every listing after
 * that runs the CLI again.
 */
export class CheckedCatalog<Catalog> {
	private kept?: { at: number; catalog: Catalog };

	/** Keeps what the sign-in check listed for the next listing. */
	keep(catalog: Catalog) {
		this.kept = { at: Date.now(), catalog };
	}

	/** What the last sign-in check listed, once, when it is recent; undefined when the listing must run the CLI. */
	take(signal?: AbortSignal): Catalog | undefined {
		signal?.throwIfAborted();

		const kept = this.kept;

		this.kept = undefined;

		return kept && Date.now() - kept.at < CHECKED_CATALOG_MS ? kept.catalog : undefined;
	}
}
