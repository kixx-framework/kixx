// The secondary indexes on the test app's doc-store database on Cloudflare.
//
// An engine adds a generated `key_<name>` column to the one shared
// `documents` table for each index it is given, and drops every `key_*`
// column it isn't given. So on a database that outlives a test, as the test
// app's D1 database does, every engine must be given the same set, or each
// would undo the last one's columns. The app's own DocumentStore declares
// this set (the Cloudflare lifecycle module), and every engine the probe
// builds there takes this set whatever its test asks for, after checking
// that it holds what the test asks for.
//
// The set is the indexes the document store engine conformance suite
// declares. When the suite declares a new one, add it here: until then its
// test fails on Cloudflare, naming it.
import { AssertionError } from '../../../kixx/errors/mod.js';


export const PROBE_DOC_STORE_INDEXES = Object.freeze([
    Object.freeze({ name: 'conformance_email', jsonPath: '$.email', unique: true }),
    Object.freeze({ name: 'conformance_rank', jsonPath: '$.rank' }),
]);

/**
 * Throws unless every index asked for is in PROBE_DOC_STORE_INDEXES with the
 * same JSON path and uniqueness.
 * @param {Object[]} indexDefinitions - What a test asks an engine for
 * @throws {AssertionError} Naming the first index the set lacks
 */
export function assertProbeIndexes(indexDefinitions) {
    for (const { name, jsonPath, unique } of indexDefinitions) {
        const known = PROBE_DOC_STORE_INDEXES.find((index) => index.name === name);

        if (!known || known.jsonPath !== jsonPath || (known.unique === true) !== (unique === true)) {
            throw new AssertionError(
                `The probe's doc-store index set lacks the index "${ name }" as asked for; `
                + 'add it to PROBE_DOC_STORE_INDEXES in test-app/integration-probe/lib/doc-store-indexes.js',
            );
        }
    }
}
