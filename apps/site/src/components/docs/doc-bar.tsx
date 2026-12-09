'use client';

import {
	Button,
	CopyButton,
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuRadioGroup,
	DropdownMenuRadioItem,
	DropdownMenuTrigger,
	Icon
} from '@recoder/ui';

import type { NavPage } from '~/lib/docs';
import { openSection } from '~/lib/open-section';
import { useCurrentSection } from '~/lib/use-current-section';

interface DocBarProps {
	/** Where the page sits, before its title in the crumbs. */
	crumb?: string;
	title: string;
	sections: NavPage['sections'];
	/** The page as Markdown, for Copy page. */
	markdown: string;
	/** Where the page's source is edited, for Edit on GitHub; a page without one has no edit link. */
	editUrl?: string;
}

/**
 * The sections of the page as a menu, for narrow screens, where the sidebar
 * has no room for them: the trigger names the page and the section the
 * reader is in, and the menu marks that section.
 */
function SectionMenu({ title, sections }: Pick<DocBarProps, 'title' | 'sections'>) {
	const current = useCurrentSection(sections.map((section) => section.id));
	const currentTitle = sections.find((section) => section.id === current)?.title;

	return (
		<DropdownMenu>
			<DropdownMenuTrigger>
				<Button variant="ghost" className="doc-bar-sections" aria-label={`Sections of ${title}`}>
					<span className="doc-bar-page">{title}</span>
					{currentTitle ? (
						<>
							<Icon name="chevron_right" className="doc-bar-chevron" />
							<span className="doc-bar-current">{currentTitle}</span>
						</>
					) : null}
					<Icon name="expand_more" />
				</Button>
			</DropdownMenuTrigger>
			<DropdownMenuContent>
				<DropdownMenuRadioGroup value={current ?? ''} onValueChange={openSection}>
					{sections.map((section) => (
						<DropdownMenuRadioItem key={section.id} value={section.id}>
							{section.title}
						</DropdownMenuRadioItem>
					))}
				</DropdownMenuRadioGroup>
			</DropdownMenuContent>
		</DropdownMenu>
	);
}

/**
 * The bar at the top of a docs page or the benchmarks, which stays in view
 * as the page scrolls: where the page is (Docs › its title), Copy page, which
 * copies the page as Markdown, and Edit on GitHub when the page has a source to edit. On narrow screens the crumbs give way
 * to the section menu and the actions to one copy icon.
 */
export function DocBar({ crumb = 'Docs', title, sections, markdown, editUrl }: DocBarProps) {
	return (
		<div className="doc-bar">
			<nav className="doc-bar-crumbs" aria-label="Breadcrumb">
				<span>{crumb}</span>
				<Icon name="chevron_right" className="doc-bar-chevron" />
				<span className="doc-bar-current" aria-current="page">
					{title}
				</span>
			</nav>
			{sections.length > 0 ? (
				<SectionMenu title={title} sections={sections} />
			) : (
				<span className="doc-bar-sections doc-bar-current">{title}</span>
			)}
			<div className="doc-bar-actions">
				<CopyButton value={markdown} label="Copy page" className="doc-bar-wide" />
				<CopyButton value={markdown} iconOnly label="Copy page" className="doc-bar-narrow" />
				{editUrl ? (
					<Button asChild variant="ghost" className="doc-bar-wide">
						<a href={editUrl} target="_blank" rel="noopener noreferrer">
							Edit on GitHub
							<Icon name="arrow_outward" />
						</a>
					</Button>
				) : null}
			</div>
		</div>
	);
}
