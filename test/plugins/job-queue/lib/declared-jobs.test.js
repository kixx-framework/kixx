import { describe } from 'kixx-test';
import { assertEqual, assertMatches } from 'kixx-assert';

import { buildJobRegistry } from '../../../../plugins/job-queue/lib/declared-jobs.js';


async function handler() {}

function declare(module, overrides = {}) {
    return { owner: 'visits', name: 'count-visits', module, ...overrides };
}

function catchError(fn) {
    try {
        fn();
    } catch (error) {
        return error;
    }
    return null;
}


describe('declared jobs', ({ it }) => {
    it('builds an empty registry from no jobs', () => {
        assertEqual(0, buildJobRegistry([]).size);
    });

    it('builds an entry from the exports of each job module', () => {
        const registry = buildJobRegistry([
            declare({ description: 'Counts.', handler }),
            declare({
                description: 'Tidies.',
                handler,
                maxAttempts: 2,
                timeoutSeconds: 30,
                schedule: { cron: '0 3 * * *' },
            }, { owner: 'app', name: 'tidy-pages' }),
        ]);

        assertEqual('count-visits,tidy-pages', Array.from(registry.keys()).join(','));

        const counts = registry.get('count-visits');
        assertEqual('count-visits', counts.name);
        assertEqual('Counts.', counts.description);
        assertEqual(handler, counts.handler);
        assertEqual(5, counts.maxAttempts);
        assertEqual(60, counts.timeoutSeconds);
        assertEqual(null, counts.schedule);

        const tidies = registry.get('tidy-pages');
        assertEqual(2, tidies.maxAttempts);
        assertEqual(30, tidies.timeoutSeconds);
        assertEqual('0 3 * * *', tidies.schedule.cron);
    });

    it('refuses an export it doesn\'t know, naming the job, its owner, and the export', () => {
        for (const key of [ 'maxAttempt', 'concurrency', 'name', 'default' ]) {
            const error = catchError(() => buildJobRegistry([ declare({ description: 'Counts.', handler, [key]: 1 }) ]));

            assertEqual('AssertionError', error?.name, key);
            assertMatches('"count-visits"', error.message);
            assertMatches('visits', error.message);
            assertMatches(`"${ key }"`, error.message);
        }
    });

    it('refuses an invalid export, naming the job, its owner, and the reason', () => {
        const cases = [
            [ { handler }, 'description' ],
            [ { description: 'Counts.' }, 'handler' ],
            [ { description: 'Counts.', handler, maxAttempts: 0 }, 'maxAttempts' ],
            [ { description: 'Counts.', handler, timeoutSeconds: 1.5 }, 'timeoutSeconds' ],
            [ { description: 'Counts.', handler, timeoutSeconds: 601 }, 'timeoutSeconds' ],
            [ { description: 'Counts.', handler, schedule: { cron: 'daily' } }, 'cron' ],
            [ { description: 'Counts.', handler, schedule: { cron: '0 0 31 2 *' } }, 'cron' ],
            [ { description: 'Counts.', handler, schedule: { cron: '0 3 * * *', timezone: 'CET' } }, 'timezone' ],
        ];

        for (const [ module, reason ] of cases) {
            const error = catchError(() => buildJobRegistry([ declare(module) ]));

            assertEqual('AssertionError', error?.name, reason);
            assertMatches('Job "count-visits" (declared by visits)', error.message);
            assertMatches(reason, error.message);
        }
    });
});
