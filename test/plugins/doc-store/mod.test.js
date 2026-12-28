import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

import { describe } from 'kixx-test';
import { assertEqual } from 'kixx-assert';

import * as docStore from '../../../plugins/doc-store/mod.js';


const MOD_FILE = fileURLToPath(new URL('../../../plugins/doc-store/mod.js', import.meta.url));

const EXPECTED_EXPORTS = [
    'BaseDocumentStoreCollection',
    'BaseDocumentStoreRecord',
    'BaseTableCollection',
    'BaseTableRecord',
    'DocumentAlreadyExistsError',
    'DocumentNotFoundError',
    'DocumentUniqueIndexViolationError',
    'InvalidCursorError',
    'RetryLimitExceededError',
    'RunMigrationForm',
    'TableNotReadyError',
    'VersionConflictError',
    'getMigration',
    'isIsoDateTime',
    'listMigrations',
    'parseIsoDateTime',
    'runMigration',
    'sortKeyPrefixRange',
];


describe('doc-store mod.js', ({ it }) => {
    it('exports the public classes and helpers', () => {
        assertEqual(EXPECTED_EXPORTS.join(','), Object.keys(docStore).sort().join(','));

        for (const name of EXPECTED_EXPORTS) {
            assertEqual('function', typeof docStore[name], name);
        }
    });

    it('imports only platform-neutral modules from lib/', () => {
        const source = fs.readFileSync(MOD_FILE, 'utf8');
        const specifiers = Array.from(source.matchAll(/from '([^']+)'/g), (match) => match[1]);

        assertEqual(true, specifiers.length > 0);

        for (const specifier of specifiers) {
            assertEqual(true, specifier.startsWith('./lib/'), specifier);
        }
    });
});
