import { describe } from 'kixx-test';
import { assert, assertEqual, assertMatches } from '../../../lib/vendor/kixx-assert/mod.js';
import { PAYLOAD_FILE_SUFFIX, packagePathFor, parsePayloadIndex, serializePayloadIndex } from '../../../lib/payload/payload-index.js';


const DIGEST_A = 'a'.repeat(64);
const DIGEST_B = 'b'.repeat(64);

describe('payload index', ({ it }) => {

    it('maps logical paths to package paths', () => {
        assertEqual('payload/kixx/plugin.json.payload', packagePathFor('kixx/plugin.json'));
        assertEqual('payload/plugins/blog/plugin.json.payload', packagePathFor('plugins/blog/plugin.json'));
        assertEqual('payload/themes/2027/public/favicon.ico.payload', packagePathFor('themes/2027/public/favicon.ico'));
        assertEqual('payload/skeleton/gitignore.payload', packagePathFor('skeleton/gitignore'));
    });

    // JSR rewrites the import specifiers of the JavaScript and TypeScript
    // files it publishes, which breaks their digests in the index.
    it('gives no package path an extension JSR reads as a module', () => {
        const moduleExtension = /\.(?:[cm]?[jt]s|[jt]sx)$/;

        assert(!moduleExtension.test(PAYLOAD_FILE_SUFFIX), PAYLOAD_FILE_SUFFIX);

        for (const name of [ 'mod.js', 'mod.mjs', 'mod.cjs', 'mod.ts', 'mod.d.ts', 'mod.mts', 'view.jsx', 'view.tsx' ]) {
            for (const root of [ 'kixx', 'plugins/blog', 'themes/2027', 'skeleton' ]) {
                const packagePath = packagePathFor(`${ root }/${ name }`);

                assert(!moduleExtension.test(packagePath), packagePath);
                assert(packagePath.startsWith('payload/'), packagePath);
            }
        }
    });

    it('refuses a path outside the four roots', () => {
        for (const logicalPath of [ 'devkit/lib/x.js', 'kixx', 'kixx/', 'payload/kixx/plugin.json' ]) {
            const error = catchError(() => packagePathFor(logicalPath));
            assertMatches(`"${ logicalPath }"`, error?.message);
        }
    });

    it('serializes with the version first, sorted file keys, 4-space indentation, and a trailing newline', () => {
        const text = serializePayloadIndex({
            kixxVersion: '7.1.0',
            files: { 'skeleton/package.json': DIGEST_B, 'kixx/plugin.json': DIGEST_A },
        });

        assertEqual([
            '{',
            '    "payloadVersion": 1,',
            '    "kixxVersion": "7.1.0",',
            '    "files": {',
            `        "kixx/plugin.json": "${ DIGEST_A }",`,
            `        "skeleton/package.json": "${ DIGEST_B }"`,
            '    }',
            '}',
            '',
        ].join('\n'), text);
    });

    it('parses what it serializes', () => {
        const files = { 'kixx/plugin.json': DIGEST_A };
        const index = parsePayloadIndex(serializePayloadIndex({ kixxVersion: '7.1.0', files }), 'test');

        assertEqual('7.1.0', index.kixxVersion);
        assertEqual(DIGEST_A, index.files['kixx/plugin.json']);
    });

    it('refuses text that is not a version 1 index, naming its source', () => {
        const cases = [
            [ 'not json', 'not valid JSON' ],
            [ '{ "payloadVersion": 1, "files": {} }', 'no kixxVersion' ],
            [ '{ "kixxVersion": "7.1.0", "files": {} }', 'payloadVersion undefined' ],
            [ '{ "payloadVersion": 1, "kixxVersion": "7.1.0", "files": [] }', 'invalid files map' ],
            [ '{ "payloadVersion": 1, "kixxVersion": "7.1.0", "files": { "kixx/a.js": "xyz" } }', 'invalid files map' ],
        ];

        for (const [ text, message ] of cases) {
            const error = catchError(() => parsePayloadIndex(text, 'https://example.com/payload/index.json'));

            assertMatches(message, error?.message);
            assertMatches('https://example.com/payload/index.json', error.message);
        }
    });
});

function catchError(fn) {
    try {
        fn();
    } catch (error) {
        return error;
    }
    return null;
}
