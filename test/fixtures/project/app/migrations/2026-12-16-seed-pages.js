// A migration the app declares. Its id sorts before the visits plugin's, so
// the generated list shows migrations sorted by id, not by owner.
export const description = 'Seeds the pages.';

export async function migrate() {
    return { done: true };
}
