import { describe } from 'kixx-test';
import { assertEqual, assertMatches } from 'kixx-assert';

import { initialize } from '../../../plugins/job-queue/plugin.js';


async function handler() {}

function initializeWith(jobs) {
    const registries = [];

    initialize({
        jobs,
        getService(name) {
            assertEqual('JobQueue', name);
            return { setRegistry: (registry) => registries.push(registry) };
        },
    });

    assertEqual(1, registries.length);

    return registries[0];
}


describe('job-queue plugin', ({ it }) => {
    it('hands the declared jobs to the queue (DATA-4)', () => {
        const registry = initializeWith([
            { owner: 'app', name: 'tidy-pages', module: { description: 'Tidies.', handler } },
        ]);

        assertEqual(handler, registry.get('tidy-pages').handler);
    });

    it('installs an empty registry in a project with no jobs', () => {
        assertEqual(0, initializeWith([]).size);
    });

    it('fails the boot on a bad job module, naming the job and its owner', () => {
        let error = null;

        try {
            initializeWith([ { owner: 'visits', name: 'count-visits', module: { description: 'Counts.', handler, retries: 3 } } ]);
        } catch (caught) {
            error = caught;
        }

        assertEqual('AssertionError', error?.name);
        assertMatches('Job "count-visits" (declared by visits) exports "retries"', error.message);
    });
});
