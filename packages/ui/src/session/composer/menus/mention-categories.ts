/**
 * The `@` menu's categories: what a bare `@` lists, and what `@files:`
 * narrows to.
 *
 * Two ways to mention, one menu:
 *  - Bare `@` lists the categories. Picking one types `@files:` into the
 *    editor, and the menu then lists only that category, filtered by what
 *    follows the colon.
 *  - `@` plus a word (`@billing`) searches every category at once, as before.
 *
 * The `+` button in the composer offers the same categories, so both entry
 * points land in the same scoped list.
 */

export type MentionCategoryId =
  | 'files'
  | 'drive'
  | 'skills'
  | 'sessions'
  | 'agents'
  | 'people'
  | 'artifacts'
  | 'apps'
  | 'review';

/** Render order for the category list and the `+` menu. */
export const MENTION_CATEGORY_ORDER: readonly MentionCategoryId[] = [
  'files',
  'drive',
  'skills',
  'artifacts',
  'apps',
  'review',
  'sessions',
  'agents',
  'people',
];

export interface MentionCategoryContext {
  /** Inside a space: People and Agents only. */
  space: boolean;
  /** The project's Drive is a source. */
  drive: boolean;
  /** A project to read Artifacts, Apps and People from. */
  project: boolean;
}

/** Which categories this composer can list. */
export function availableMentionCategories(ctx: MentionCategoryContext): MentionCategoryId[] {
  if (ctx.space) return ['agents', 'people'];
  return MENTION_CATEGORY_ORDER.filter((id) => {
    if (id === 'drive') return ctx.drive;
    if (id === 'artifacts' || id === 'apps' || id === 'review' || id === 'people') return ctx.project;
    return true;
  });
}

/**
 * `files:read` -> `{ category: 'files', rest: 'read' }` when `files` is one of
 * `available`; anything else is a plain search (`category: null`).
 */
export function parseMentionQuery(
  query: string,
  available: readonly MentionCategoryId[],
): { category: MentionCategoryId | null; rest: string } {
  const colon = query.indexOf(':');
  if (colon > 0) {
    const id = query.slice(0, colon).toLowerCase() as MentionCategoryId;
    if (available.includes(id)) return { category: id, rest: query.slice(colon + 1) };
  }
  return { category: null, rest: query };
}

/** The text a category pick types into the editor: `@files:`. */
export function categoryTrigger(id: MentionCategoryId): string {
  return `@${id}:`;
}
