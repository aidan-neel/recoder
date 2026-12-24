import type { ReviewSpeed } from '@recoder/shared';
import type { IconName } from '@recoder/ui';

/** The glyph a review's speed carries in menus, triggers and badges; Flash, the default, goes unmarked. */
export const SPEED_ICON: Record<ReviewSpeed, IconName | null> = {
	standard: null,
	deep: 'manage_search',
	spark: 'bolt'
};
