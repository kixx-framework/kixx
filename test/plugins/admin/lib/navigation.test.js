import { describe } from 'kixx-test';
import { assertEqual, assertFalsy, assertMatches } from 'kixx-assert';

import { buildAdminNavigation } from '../../../../plugins/admin/lib/navigation.js';


const LIST_JOBS = { action: 'urn:kixx:list', resource: 'urn:kixx:admin:jobs' };
const NOBODY = { permissions: [] };

function makeItem(overrides) {
    return {
        owner: 'job-queue',
        group: 'developers',
        label: 'Jobs',
        description: 'Retry a job.',
        path: '/jobs',
        ...overrides,
    };
}

function listCurrent(items, pathname) {
    return buildAdminNavigation(items)
        .forUser(NOBODY, pathname)
        .groups.flatMap((group) => group.items)
        .filter(({ current }) => current)
        .map(({ href }) => href)
        .join();
}


describe('AdminNavigation', ({ it }) => {
    it('lists the groups in its own order, and the items of each in the order declared', () => {
        const navigation = buildAdminNavigation([
            makeItem({ label: 'Jobs', path: '/jobs' }),
            makeItem({ group: 'access', label: 'Users', path: '/users' }),
            makeItem({ group: 'reference', label: 'Guide', path: '/guide' }),
            makeItem({ group: 'content', label: 'Files', path: '/files' }),
            makeItem({ label: 'Migrations', path: '/migrations' }),
        ]);

        const { groups } = navigation.forUser(NOBODY, '/admin');

        assertEqual(
            'Content: Files; Reference: Guide; Access: Users; Developers: Jobs, Migrations',
            groups.map(({ title, items }) => `${ title }: ${ items.map(({ label }) => label).join(', ') }`).join('; '),
        );
    });

    it('gives an item only what a template shows', () => {
        const { groups } = buildAdminNavigation([ makeItem({ permission: LIST_JOBS }) ])
            .forUser({ permissions: [ LIST_JOBS ] }, '/admin');

        assertEqual(JSON.stringify([ {
            title: 'Developers',
            items: [ { label: 'Jobs', description: 'Retry a job.', href: '/admin/jobs', current: false } ],
        } ]), JSON.stringify(groups));
    });

    it('leaves out an item the user\'s grants don\'t allow, and a group left empty (ADM-14)', () => {
        const navigation = buildAdminNavigation([
            makeItem({ permission: LIST_JOBS }),
            makeItem({ group: 'reference', label: 'Guide', path: '/guide' }),
        ]);
        const listFor = (user) => navigation.forUser(user, '/admin').groups.map(({ title }) => title).join();

        assertEqual('Reference,Developers', listFor({ permissions: [ { action: '*', resource: 'urn:kixx:admin:*' } ] }));
        assertEqual('Reference,Developers', listFor({ permissions: [ LIST_JOBS ] }));
        assertEqual('Reference', listFor({ permissions: [ { ...LIST_JOBS, action: 'urn:kixx:get' } ] }));
        assertEqual('Reference', listFor(NOBODY));
        assertEqual('Reference', listFor({}));
    });

    it('lists nothing when no manifest declares an item', () => {
        assertEqual('{"groups":[]}', JSON.stringify(buildAdminNavigation([]).forUser(NOBODY, '/admin')));
    });

    it('marks an item current on its own page and on any page under it', () => {
        const items = [ makeItem(), makeItem({ label: 'Job types', path: '/job-types' }) ];

        for (const pathname of [ '/admin/jobs', '/admin/jobs/', '/Admin/Jobs', '/admin/jobs/a-job/retry' ]) {
            assertEqual('/admin/jobs', listCurrent(items, pathname), pathname);
        }

        assertEqual('/admin/job-types', listCurrent(items, '/admin/job-types'));
        assertEqual('', listCurrent(items, '/admin'));
        assertEqual('', listCurrent(items, '/admin/jobsite'));
    });

    it('marks a link to the start page current only there', () => {
        const items = [ makeItem({ label: 'Overview', path: '/' }) ];

        assertEqual('/admin', listCurrent(items, '/admin'));
        assertEqual('/admin', listCurrent(items, '/admin/'));
        assertEqual('', listCurrent(items, '/admin/jobs'));
    });

    it('never hands out what it keeps', () => {
        const navigation = buildAdminNavigation([ makeItem() ]);
        const { groups } = navigation.forUser(NOBODY, '/admin');
        groups[0].items[0].label = 'Changed';
        groups.length = 0;

        assertEqual('Jobs', navigation.forUser(NOBODY, '/admin').groups[0].items[0].label);
    });

    it('refuses an unknown group, naming the item\'s owner and the group', () => {
        for (const group of [ 'developer', 'constructor' ]) {
            let error = null;
            try {
                buildAdminNavigation([ makeItem({ group }) ]);
            } catch (cause) {
                error = cause;
            }

            assertEqual('AssertionError', error?.name);
            assertMatches('declared by job-queue', error.message);
            assertMatches(`the group "${ group }"`, error.message);
            assertMatches('content, reference, access, developers', error.message);
            assertFalsy(error.expected);
        }
    });
});
