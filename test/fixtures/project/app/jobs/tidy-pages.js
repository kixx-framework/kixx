// A job the app declares. Nothing here runs it: the fixture has no job queue.
export const description = 'Tidies the pages.';

export const schedule = { cron: '0 3 * * *' };

export async function handler() {}
