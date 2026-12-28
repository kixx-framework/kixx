// A migration the visits plugin declares. Core only carries it to the app
// context; nothing in the fixture runs it.
export const description = 'Seeds the visit counter.';

export async function migrate() {
    return { done: true };
}
