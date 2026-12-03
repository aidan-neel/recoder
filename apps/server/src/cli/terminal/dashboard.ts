import type { Surface } from './surface.js';
import { padEnd, truncate, visibleWidth } from './text.js';

export function panel(
	surface: Surface,
	title: string,
	width: number,
	lines: string[],
	height = lines.length
): string[] {
	const { glyphs, paint } = surface;
	const [tl, tr, bl, br] = glyphs.bar === '│' ? ['╭', '╮', '╰', '╯'] : ['+', '+', '+', '+'];
	const caption = truncate(` ${title} `, width - 4, glyphs.ellipsis);
	const edge = paint.muted(glyphs.bar);

	return [
		paint.muted(tl + glyphs.rule) +
			paint.strong(caption) +
			paint.muted(glyphs.rule.repeat(Math.max(0, width - 3 - visibleWidth(caption))) + tr),
		...Array.from({ length: height }, (_, index) => {
			const line = truncate(lines[index] ?? '', Math.max(1, width - 4), glyphs.ellipsis);

			return `${edge} ${padEnd(line, width - 4)} ${edge}`;
		}),
		paint.muted(bl + glyphs.rule.repeat(width - 2) + br)
	];
}

export function meter(surface: Surface, percent: number, width: number): string {
	const ratio = Math.min(1, Math.max(0, percent / 100));
	const unicode = surface.glyphs.bar === '│';
	const whole = ratio > 0 ? Math.max(1, Math.round(ratio * width)) : 0;
	const color = surface.paint.info('x') !== 'x';
	const fill = (unicode && color ? '━' : '=').repeat(whole);
	const track = (unicode && color ? '━' : '-').repeat(width - whole);

	return surface.paint.info(fill) + surface.paint.track(track);
}
