import fsp from 'node:fs/promises';
import { describe } from 'kixx-test';
import { assertEqual, assertMatches } from '../../../lib/vendor/kixx-assert/mod.js';
import { insertJsoncMember } from '../../../lib/jsonc/edit-jsonc.js';
import { parseJsonc } from '../../helpers/fake-parsers.js';


const SKELETON = new URL('../../../templates/project/', import.meta.url);

function lines(...parts) {
    return parts.join('\n');
}

function catchError(fn) {
    try {
        fn();
    } catch (error) {
        return error;
    }
    return null;
}


describe('jsonc/edit-jsonc insertJsoncMember()', ({ describe, it }) => {

    it('opens an empty object up, indenting the member four spaces past the object', () => {
        const text = lines(
            '{',
            '    "environments": {}',
            '}',
            '',
        );

        assertEqual(
            lines(
                '{',
                '    "environments": {',
                '        "staging": {}',
                '    }',
                '}',
                '',
            ),
            insertJsoncMember(text, { path: [ 'environments' ], key: 'staging', valueText: '{}' }),
        );
    });

    it('adds to the top-level object when the path is empty', () => {
        assertEqual(
            '{\n    "name": "my-site"\n}\n',
            insertJsoncMember('{}\n', { path: [], key: 'name', valueText: '"my-site"' }),
        );
    });

    it('adds after an only member, giving it a comma', () => {
        const text = lines(
            '{',
            '    "environments": {',
            '        "production": {}',
            '    }',
            '}',
        );

        assertEqual(
            lines(
                '{',
                '    "environments": {',
                '        "production": {},',
                '        "staging": {}',
                '    }',
                '}',
            ),
            insertJsoncMember(text, { path: [ 'environments' ], key: 'staging', valueText: '{}' }),
        );
    });

    it('adds after the last of several members, whatever their values are', () => {
        const text = lines(
            '{',
            '  "a": 1,',
            '  "b": [ 1, { "c": "}" } ],',
            '  "d": null',
            '}',
        );

        assertEqual(
            lines(
                '{',
                '  "a": 1,',
                '  "b": [ 1, { "c": "}" } ],',
                '  "d": null,',
                '  "e": true',
                '}',
            ),
            insertJsoncMember(text, { path: [], key: 'e', valueText: 'true' }),
        );
    });

    it('adds no second comma after a trailing comma', () => {
        const text = lines(
            '{',
            '    "a": 1,',
            '    "b": 2,',
            '}',
        );

        assertEqual(
            lines(
                '{',
                '    "a": 1,',
                '    "b": 2,',
                '    "c": 3',
                '}',
            ),
            insertJsoncMember(text, { path: [], key: 'c', valueText: '3' }),
        );
    });

    it('puts the comma directly after the value, so a comment after it stays on its line', () => {
        const text = lines(
            '{',
            '    "production": {} // the live site',
            '}',
        );

        assertEqual(
            lines(
                '{',
                '    "production": {}, // the live site',
                '    "staging": {}',
                '}',
            ),
            insertJsoncMember(text, { path: [], key: 'staging', valueText: '{}' }),
        );
    });

    it('adds after the last member\'s line, above a block comment before the closing brace', () => {
        const text = lines(
            '{',
            '    "production": {} /* live */',
            '    /* More environments',
            '       go here. */',
            '}',
        );

        assertEqual(
            lines(
                '{',
                '    "production": {}, /* live */',
                '    "staging": {}',
                '    /* More environments',
                '       go here. */',
                '}',
            ),
            insertJsoncMember(text, { path: [], key: 'staging', valueText: '{}' }),
        );
    });

    it('steps over a block comment that starts on the last member\'s line and ends on another', () => {
        const text = lines(
            '{',
            '    "a": 1 /* one',
            '              and only */',
            '}',
        );

        assertEqual(
            lines(
                '{',
                '    "a": 1, /* one',
                '              and only */',
                '    "b": 2',
                '}',
            ),
            insertJsoncMember(text, { path: [], key: 'b', valueText: '2' }),
        );
    });

    it('reads braces, quotes, and comment marks inside a string as text', () => {
        const text = lines(
            '{',
            '    "a }": "{ \\" // not a comment",',
            '    "b": "/* nor this */ }",',
            '    "c": { "d": "\\\\" }',
            '}',
        );

        assertEqual(
            lines(
                '{',
                '    "a }": "{ \\" // not a comment",',
                '    "b": "/* nor this */ }",',
                '    "c": { "d": "\\\\" },',
                '    "e": 5',
                '}',
            ),
            insertJsoncMember(text, { path: [], key: 'e', valueText: '5' }),
        );
    });

    it('ignores braces and keys inside comments', () => {
        const text = lines(
            '{',
            '    // "environments": { "staging": {} }',
            '    /* } */',
            '    "environments": {',
            '        "production": {}',
            '    }',
            '}',
        );

        assertEqual(
            lines(
                '{',
                '    // "environments": { "staging": {} }',
                '    /* } */',
                '    "environments": {',
                '        "production": {},',
                '        "staging": {}',
                '    }',
                '}',
            ),
            insertJsoncMember(text, { path: [ 'environments' ], key: 'staging', valueText: '{}' }),
        );
    });

    it('keeps tabs, and opens an empty object with one', () => {
        const text = '{\n\t"environments": {\n\t\t"production": {}\n\t},\n\t"empty": {}\n}\n';

        assertEqual(
            '{\n\t"environments": {\n\t\t"production": {},\n\t\t"staging": {}\n\t},\n\t"empty": {}\n}\n',
            insertJsoncMember(text, { path: [ 'environments' ], key: 'staging', valueText: '{}' }),
        );
        assertEqual(
            '{\n\t"environments": {\n\t\t"production": {}\n\t},\n\t"empty": {\n\t\t"a": 1\n\t}\n}\n',
            insertJsoncMember(text, { path: [ 'empty' ], key: 'a', valueText: '1' }),
        );
    });

    it('keeps CRLF line endings, in the value too', () => {
        const text = '{\r\n    "environments": {\r\n        "production": {}\r\n    }\r\n}\r\n';

        assertEqual(
            '{\r\n    "environments": {\r\n        "production": {},\r\n        "staging": {\r\n            "a": 1\r\n        }\r\n    }\r\n}\r\n',
            insertJsoncMember(text, { path: [ 'environments' ], key: 'staging', valueText: '{\n    "a": 1\n}' }),
        );
    });

    it('follows a nested path', () => {
        const text = lines(
            '{',
            '    "a": {',
            '        "b": {',
            '            "c": { "x": 1 }',
            '        },',
            '        "c": {}',
            '    }',
            '}',
        );

        assertEqual(
            lines(
                '{',
                '    "a": {',
                '        "b": {',
                '            "c": { "x": 1, "y": 2 }',
                '        },',
                '        "c": {}',
                '    }',
                '}',
            ),
            insertJsoncMember(text, { path: [ 'a', 'b', 'c' ], key: 'y', valueText: '2' }),
        );
    });

    it('indents a value\'s later lines to match the member', () => {
        const text = lines(
            '{',
            '    "environments": {',
            '        "production": {}',
            '    }',
            '}',
        );

        assertEqual(
            lines(
                '{',
                '    "environments": {',
                '        "production": {},',
                '        "staging": {',
                '            "WORKER": { "name": "my-site-staging" }',
                '        }',
                '    }',
                '}',
            ),
            insertJsoncMember(text, {
                path: [ 'environments' ],
                key: 'staging',
                valueText: '{\n    "WORKER": { "name": "my-site-staging" }\n}',
            }),
        );
    });

    it('stays on the line when the closing brace is on the last member\'s line', () => {
        assertEqual(
            '{ "a": 1, "b": 2 }',
            insertJsoncMember('{ "a": 1 }', { path: [], key: 'b', valueText: '2' }),
        );
        assertEqual(
            '{ "a": 1, "b": 2 }',
            insertJsoncMember('{ "a": 1, }', { path: [], key: 'b', valueText: '2' }),
        );
        assertEqual(
            '{\n    "a": 1,\n    "b": 2, "c": 3 /* end */ }',
            insertJsoncMember('{\n    "a": 1,\n    "b": 2 /* end */ }', { path: [], key: 'c', valueText: '3' }),
        );
    });

    it('adds to an empty object whose braces are on two lines, above a comment inside it', () => {
        const text = lines(
            '{',
            '    "environments": { // none yet',
            '        // Add one with "kixx-dev env create".',
            '    }',
            '}',
        );

        assertEqual(
            lines(
                '{',
                '    "environments": { // none yet',
                '        "staging": {}',
                '        // Add one with "kixx-dev env create".',
                '    }',
                '}',
            ),
            insertJsoncMember(text, { path: [ 'environments' ], key: 'staging', valueText: '{}' }),
        );
    });

    it('escapes the key as JSON', () => {
        assertEqual(
            '{\n    "a \\"b\\"": 1\n}',
            insertJsoncMember('{}', { path: [], key: 'a "b"', valueText: '1' }),
        );
    });

    it('finds a key written with an escape', () => {
        assertEqual(
            '{ "\\u0061": { "b": 1, "c": 2 } }',
            insertJsoncMember('{ "\\u0061": { "b": 1 } }', { path: [ 'a' ], key: 'c', valueText: '2' }),
        );
    });

    describe('with the skeleton\'s config files', ({ it }) => {
        it('adds an environment to node-config.jsonc and changes nothing else', async () => {
            const text = await fsp.readFile(new URL('node-config.jsonc', SKELETON), 'utf8');

            const edited = insertJsoncMember(text, { path: [ 'environments' ], key: 'staging', valueText: '{}' });

            assertEqual(
                lines(
                    '{',
                    '    "name": "kixx-app",',
                    '    // Only what has no default. Core and each plugin supply the rest.',
                    '    "environments": {',
                    '        "development": {',
                    '            "LOGGER": { "level": "DEBUG" }',
                    '        },',
                    '        "production": {},',
                    '        "staging": {}',
                    '    }',
                    '}',
                    '',
                ),
                edited,
            );
        });

        it('adds an environment block to cloudflare-config.jsonc and changes nothing else', async () => {
            const text = await fsp.readFile(new URL('cloudflare-config.jsonc', SKELETON), 'utf8');

            const edited = insertJsoncMember(text, {
                path: [ 'environments' ],
                key: 'staging',
                valueText: lines(
                    '{',
                    '    "WORKER": { "name": "kixx-app-staging" },',
                    '    "KEY_VALUE_STORE": {',
                    '        "namespaceName": "kixx-app-staging-key-value-store",',
                    '        "namespaceId": "replace-with-key-value-namespace-id"',
                    '    }',
                    '}',
                ),
            });

            assertEqual(
                lines(
                    '{',
                    '    "name": "kixx-app",',
                    '    // Your Cloudflare account id, from the dashboard. "kixx-dev cloudflare',
                    '    // provision" records it here from CLOUDFLARE_ACCOUNT_ID when it is unset.',
                    '    "accountId": "replace-with-account-id",',
                    '    // Only what has no default: the names and ids of this app\'s own',
                    '    // Cloudflare resources.',
                    '    "environments": {',
                    '        "production": {',
                    '            "WORKER": { "name": "replace-with-worker-name" },',
                    '            "KEY_VALUE_STORE": {',
                    '                "namespaceName": "replace-with-key-value-namespace-name",',
                    '                "namespaceId": "replace-with-key-value-namespace-id"',
                    '            },',
                    '            "CONTENT_STORE": {',
                    '                "kvNamespace": {',
                    '                    "namespaceName": "replace-with-content-namespace-name",',
                    '                    "namespaceId": "replace-with-content-namespace-id"',
                    '                }',
                    '            }',
                    '        },',
                    '        "staging": {',
                    '            "WORKER": { "name": "kixx-app-staging" },',
                    '            "KEY_VALUE_STORE": {',
                    '                "namespaceName": "kixx-app-staging-key-value-store",',
                    '                "namespaceId": "replace-with-key-value-namespace-id"',
                    '            }',
                    '        }',
                    '    }',
                    '}',
                    '',
                ),
                edited,
            );

            assertEqual('kixx-app-staging', parseJsonc(edited).environments.staging.WORKER.name);
        });
    });

    describe('refusals', ({ it }) => {
        it('has the reason path-missing when the path names no member', () => {
            const error = catchError(() => insertJsoncMember('{ "a": {} }', { path: [ 'a', 'b' ], key: 'c', valueText: '1' }));

            assertEqual('Error', error?.name);
            assertEqual('path-missing', error.reason);
            assertMatches('"a.b"', error.message);
        });

        it('has the reason not-an-object when the path names another kind of value', () => {
            for (const text of [ '{ "a": [] }', '{ "a": "{}" }', '{ "a": 1 }', '{ "a": null }' ]) {
                const error = catchError(() => insertJsoncMember(text, { path: [ 'a' ], key: 'c', valueText: '1' }));

                assertEqual('not-an-object', error?.reason, text);
            }
        });

        it('has the reason not-an-object when the top-level value is not an object', () => {
            const error = catchError(() => insertJsoncMember('[ {} ]', { path: [], key: 'c', valueText: '1' }));

            assertEqual('not-an-object', error?.reason);
        });

        it('has the reason key-exists when the object has the key', () => {
            const error = catchError(() => insertJsoncMember('{ "a": { "c": 1 } }', { path: [ 'a' ], key: 'c', valueText: '2' }));

            assertEqual('key-exists', error?.reason);
            assertMatches('"c"', error.message);
        });

        it('has the reason malformed, with the line, for text it cannot follow', () => {
            const cases = [
                '',
                '{ "a": { "b": 1 }',
                '{\n    "a": "never closed\n}',
                '{\n    "a": 1 /* never closed\n}',
                '{\n    a: 1\n}',
                '{\n    "a" 1\n}',
                '{\n    "a": 1 "b": 2\n}',
                '{\n    "a": ,\n}',
                '{\n    "a": [ 1, 2\n}',
            ];

            for (const text of cases) {
                const error = catchError(() => insertJsoncMember(text, { path: [], key: 'c', valueText: '1' }));

                assertEqual('malformed', error?.reason, text);
                assertMatches(/^Unable to follow the JSONC text at line \d+: /, error.message);
            }
        });
    });
});
