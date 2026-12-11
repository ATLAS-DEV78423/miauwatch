import type { ListDto } from '@miauwatch/backend';
import type { Translate } from '@shared/i18n/translate';

/** The frontend-owned row of unfinished titles; its cards come from progress, not from a list. */
export const CONTINUE_CATEGORY = {
  name: 'Continue watching',
  slug: 'continue-watching',
  description: 'Pick up where you left off',
  url: '/continue-watching',
};

export type ContinueCategory = typeof CONTINUE_CATEGORY;

/** Home rows in display order: Continue watching first when it has cards, then the lists. */
export function composeHomeCategories<T>(
  lists: readonly T[],
  hasContinueWatching: boolean
): Array<T | ContinueCategory> {
  return hasContinueWatching ? [CONTINUE_CATEGORY, ...lists] : [...lists];
}

/**
 * A row's name in the interface language: Continue watching and the rows the server labels
 * (Top picks, Because you watched …, a genre's row), else the name the server gave.
 */
/**
 * Each row once. Popular lists can shift between pages while paging (same slug), and a popular
 * list copied under another account shares its name; rows of their own (personal, fixed, genre)
 * that happen to share a name are distinct, so only popular lists are matched by name.
 */
export function uniqueHomeRows<T extends Pick<ListDto, 'name' | 'slug'>>(lists: T[]): T[] {
  const seen = new Set<string>();
  return lists.filter(list => {
    const name = list.slug.startsWith('trakt-community-')
      ? `name:${list.name.trim().toLowerCase()}`
      : undefined;
    if (seen.has(list.slug) || (name && seen.has(name))) return false;
    seen.add(list.slug);
    if (name) seen.add(name);
    return true;
  });
}

export function homeRowName(
  category: Pick<ListDto, 'label' | 'name' | 'slug'>,
  t: Translate
): string {
  if (category.slug === CONTINUE_CATEGORY.slug) return t('home.continueWatching');
  const label = category.label;
  if (!label) return category.name;
  switch (label.key) {
    case 'becauseYouWatched':
    case 'becauseYouLoved':
      return t(`home.row.${label.key}`, { title: label.title });
    case 'genreAnime':
    case 'genreMovies':
    case 'genreShows':
      return t(`home.row.${label.key}`, { genre: label.genre });
    default:
      return t(`home.row.${label.key}`);
  }
}
