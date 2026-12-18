import { describe } from 'kixx-test';
import { assertEqual, assertMatches } from 'kixx-assert';

import MigrationRegistry, { validateMigrationRegistry } from '../../../../../plugins/doc-store/lib/migrations/migration-registry.js';


const migrate = async () => ({ done: true, cursor: null, stats: {} });

function declared(owner, id, module = { description: `Migration ${ id }.`, migrate }) {
    return { owner, id, module };
}

function catchError(fn) {
    try {
        fn();
    } catch (error) {
        return error;
    }
    return null;
}


describe('MigrationRegistry', ({ it }) => {
    it('lists the declared migrations in id order, with owner, description, and migrate', () => {
        const registry = new MigrationRegistry([
            declared('visits', '2026-12-17-seed-visits'),
            declared('app', '2026-12-16-seed-pages'),
        ]);

        const entries = registry.list();

        assertEqual('2026-12-16-seed-pages,2026-12-17-seed-visits', entries.map(({ id }) => id).join(','));
        assertEqual('app', entries[0].owner);
        assertEqual('Migration 2026-12-16-seed-pages.', entries[0].description);
        assertEqual(migrate, entries[0].migrate);
        assertEqual('owner,id,description,migrate', Object.keys(entries[0]).join(','));
    });

    it('finds one migration by id, or null', () => {
        const registry = new MigrationRegistry([ declared('app', '2026-12-16-seed-pages') ]);

        assertEqual('app', registry.get('2026-12-16-seed-pages').owner);
        assertEqual(null, registry.get('2026-01-01-missing'));
        assertEqual('AssertionError', catchError(() => registry.get(''))?.name);
    });

    it('requires an Array, and validates on first use rather than when built', () => {
        assertEqual('AssertionError', catchError(() => new MigrationRegistry(undefined))?.name);

        const registry = new MigrationRegistry([ declared('app', 'not-an-id') ]);
        assertEqual('AssertionError', catchError(() => registry.list())?.name);
    });

    it('names the owner and id of a migration that breaks the contract', () => {
        const cases = [
            [ declared('visits', 'bad id'), 'YYYY-MM-DD' ],
            [ declared('visits', '2026-12-17-x', { migrate }), 'description' ],
            [ declared('visits', '2026-12-17-x', { description: '', migrate }), 'description' ],
            [ declared('visits', '2026-12-17-x', { description: 'x', migrate: 'nope' }), 'migrate' ],
            [ declared('visits', '2026-12-17-x', null), 'module namespace' ],
        ];

        for (const [ entry, matcher ] of cases) {
            const error = catchError(() => validateMigrationRegistry([ entry ]));
            assertEqual('AssertionError', error?.name, matcher);
            assertMatches('declared by visits', error.message);
            assertMatches(matcher, error.message);
        }
    });

    it('rejects an id declared twice', () => {
        const error = catchError(() => validateMigrationRegistry([
            declared('app', '2026-12-16-seed-pages'),
            declared('visits', '2026-12-16-seed-pages'),
        ]));

        assertEqual('AssertionError', error?.name);
        assertMatches('more than once', error.message);
    });
});
