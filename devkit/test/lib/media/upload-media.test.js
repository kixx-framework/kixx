import fsp from 'node:fs/promises';
import path from 'node:path';
import { describe } from 'kixx-test';
import { assertEqual, assertMatches, assertNotMatches } from '../../../lib/vendor/kixx-assert/mod.js';

import AdminAPIClient from '../../../lib/admin/admin-api-client.js';
import { createAdminApiError } from '../../../lib/admin/admin-api-error.js';
import { listMigrations } from '../../../lib/admin/migrations.js';
import { describeError } from '../../../lib/exit-codes.js';
import realFileSystem from '../../../lib/file-system.js';
import { renderUploadedFile, uploadMedia } from '../../../lib/media/upload-media.js';
import { withTemporaryDirectory } from '../../helpers/temporary-project.js';


const ORIGIN = 'https://www.example.com';
const TARGET = Object.freeze({ environment: 'production', origin: ORIGIN, deployKeySource: 'secrets-file' });
// Made up.
const DEPLOY_KEY = 'not-a-real-deploy-key-sentinel-0123456789';

function apiError(status, code, detail = 'refused') {
    return createAdminApiError(`Admin API returned HTTP ${ status }`, {
        status,
        errors: code ? [ { status: String(status), code, detail } ] : [],
        method: 'POST',
        url: `${ ORIGIN }/admin-api/v1/media`,
        attempts: 1,
    });
}

// Records the text of each file it is sent. `answers` maps that text to what
// to do in place of storing it.
function makeClient(answers = {}) {
    const sent = [];
    return {
        sent,
        async uploadMedia(bytes) {
            const text = new TextDecoder().decode(bytes);
            sent.push(text);
            if (answers[text]) {
                throw answers[text];
            }
            return {
                id: `${ text }.png`,
                path: `/media/${ text }.png`,
                contentType: 'image/png',
                size: bytes.byteLength,
                created: sent.indexOf(text) === sent.length - 1,
            };
        },
    };
}

// A directory holding files whose contents are their base names.
async function withFiles(names, fn) {
    return await withTemporaryDirectory(async (cwd) => {
        for (const name of names) {
            // eslint-disable-next-line no-await-in-loop
            await fsp.writeFile(path.join(cwd, name), path.parse(name).name);
        }
        return await fn(cwd);
    });
}

async function catchError(fn) {
    try {
        await fn();
    } catch (error) {
        return error;
    }
    return null;
}


// CLI-5, DATA-3
describe('media/upload-media', ({ it }) => {

    it('uploads each file in the order given, and a file given twice twice', async () => {
        await withFiles([ 'one.png', 'two.png' ], async (cwd) => {
            const client = makeClient();
            const reported = [];

            const data = await uploadMedia({
                client,
                target: TARGET,
                cwd,
                files: [ 'two.png', path.join(cwd, 'one.png'), 'two.png' ],
                onUploaded: (record) => reported.push(record),
            });

            assertEqual('two,one,two', client.sent.join(','));
            assertEqual(JSON.stringify({
                environment: 'production',
                origin: ORIGIN,
                uploaded: [
                    { file: 'two.png', path: '/media/two.png', contentType: 'image/png', size: 3, created: true },
                    { file: path.join(cwd, 'one.png'), path: '/media/one.png', contentType: 'image/png', size: 3, created: true },
                    { file: 'two.png', path: '/media/two.png', contentType: 'image/png', size: 3, created: false },
                ],
            }), JSON.stringify(data));
            assertEqual(JSON.stringify(data.uploaded), JSON.stringify(reported));
        });
    });

    it('reads each file only when its turn comes', async () => {
        await withFiles([ 'one.png', 'two.png' ], async (cwd) => {
            const events = [];
            const client = makeClient();

            await uploadMedia({
                client: {
                    uploadMedia(bytes) {
                        events.push('send');
                        return client.uploadMedia(bytes);
                    },
                },
                target: TARGET,
                cwd,
                files: [ 'one.png', 'two.png' ],
                fileSystem: {
                    ...realFileSystem,
                    readBinaryFile(filepath) {
                        events.push(`read ${ path.basename(filepath) }`);
                        return realFileSystem.readBinaryFile(filepath);
                    },
                },
            });

            assertEqual('read one.png,send,read two.png,send', events.join(','));
        });
    });

    it('needs at least one file', async () => {
        const client = makeClient();

        for (const files of [ undefined, [] ]) {
            // eslint-disable-next-line no-await-in-loop
            const error = await catchError(() => uploadMedia({ client, target: TARGET, cwd: '/', files }));

            assertEqual('UsageError', error.code);
            assertMatches('--file', error.message);
        }
    });

    it('names every bad file, and sends nothing', async () => {
        await withFiles([ 'one.png', 'locked.png' ], async (cwd) => {
            await fsp.mkdir(path.join(cwd, 'images'));

            const client = makeClient();
            const error = await catchError(() => uploadMedia({
                client,
                target: TARGET,
                cwd,
                files: [ 'one.png', 'gone.png', 'images', 'one.png/nested.png', 'locked.png', '' ],
                fileSystem: {
                    ...realFileSystem,
                    // Permission bits don't stop a test run as root.
                    async checkReadable(filepath) {
                        if (filepath.endsWith('locked.png')) {
                            throw Object.assign(new Error('denied'), { code: 'EACCES' });
                        }
                    },
                },
            }));

            assertEqual('UsageError', error.code);
            assertEqual(2, describeError(error).exitCode);
            assertMatches('"gone.png" does not exist', error.message);
            assertMatches('"images" is a directory', error.message);
            assertMatches('"one.png/nested.png" does not exist', error.message);
            assertMatches('"locked.png" can\'t be read (EACCES)', error.message);
            assertMatches('"" is not a path', error.message);
            assertNotMatches('"one.png" ', error.message);
            assertEqual(0, client.sent.length);
        });
    });

    it('names a file that went away during the run', async () => {
        await withFiles([ 'one.png' ], async (cwd) => {
            const error = await catchError(() => uploadMedia({
                client: makeClient(),
                target: TARGET,
                cwd,
                files: [ 'one.png' ],
                fileSystem: {
                    ...realFileSystem,
                    async readBinaryFile() {
                        throw Object.assign(new Error('gone'), { code: 'ENOENT' });
                    },
                },
            }));

            assertEqual('UsageError', error.code);
            assertMatches('"one.png" does not exist', error.message);
        });
    });

    it('goes on past a refused file, then throws MediaRejected with both lists', async () => {
        await withFiles([ 'one.png', 'two.svg', 'three.png' ], async (cwd) => {
            const client = makeClient({ two: apiError(415, 'MediaTypeNotAllowed', 'SVG is not allowed.') });

            const error = await catchError(() => uploadMedia({
                client, target: TARGET, cwd, files: [ 'one.png', 'two.svg', 'three.png' ],
            }));

            assertEqual(32, describeError(error).exitCode);
            assertEqual('MediaRejected', error.code);
            assertMatches('refused 1 file', error.message);
            assertMatches('"two.svg" (HTTP 415): SVG is not allowed.', error.message);
            assertEqual('one,two,three', client.sent.join(','));
            assertEqual('production', error.data.environment);
            assertEqual(ORIGIN, error.data.origin);
            assertEqual('one.png,three.png', error.data.uploaded.map(({ file }) => file).join(','));
            assertEqual(
                JSON.stringify([ { file: 'two.svg', status: 415, code: 'MediaTypeNotAllowed', detail: 'SVG is not allowed.' } ]),
                JSON.stringify(error.data.rejected),
            );
        });
    });

    it('records a 413 whose body is not JSON with a null code and detail', async () => {
        await withFiles([ 'big.png' ], async (cwd) => {
            // The real client, to prove what it makes of such a body.
            const client = new AdminAPIClient({
                origin: ORIGIN,
                deployKey: DEPLOY_KEY,
                fetch: async () => new Response('<html>413 Request Entity Too Large</html>', { status: 413 }),
            });

            const error = await catchError(() => uploadMedia({ client, target: TARGET, cwd, files: [ 'big.png' ] }));

            assertEqual('MediaRejected', error.code);
            assertEqual(
                JSON.stringify([ { file: 'big.png', status: 413, code: null, detail: null } ]),
                JSON.stringify(error.data.rejected),
            );
        });
    });

    it('stops at any other failure, with the error admin migrations gives for it', async () => {
        const networkError = createAdminApiError('Admin API network request failed', {
            status: null, method: 'POST', url: ORIGIN, attempts: 4,
        });

        const cases = [
            [ networkError, 'ServerUnreachableError', 2 ],
            [ apiError(401, 'DeployKeyRequired'), 'DeployKeyRejectedError', 2 ],
            [ apiError(429, 'TooManyFailedAttempts'), 'UsageError', 2 ],
            [ apiError(503, null), 'ServerOverloadedError', 2 ],
            // Nothing accounts for it, so it passes through unchanged.
            [ apiError(500, 'INTERNAL_SERVER_ERROR'), 'AdminApiError', 1 ],
        ];

        await withFiles([ 'one.png', 'two.png', 'three.png' ], async (cwd) => {
            for (const [ thrown, name, exitCode ] of cases) {
                const client = makeClient({ two: thrown });
                const reported = [];

                // eslint-disable-next-line no-await-in-loop
                const error = await catchError(() => uploadMedia({
                    client,
                    target: TARGET,
                    cwd,
                    files: [ 'one.png', 'two.png', 'three.png' ],
                    onUploaded: ({ file }) => reported.push(file),
                }));

                // eslint-disable-next-line no-await-in-loop
                const expected = await catchError(() => listMigrations({
                    client: {
                        async listMigrations() {
                            throw thrown;
                        },
                    },
                    target: TARGET,
                }));

                assertEqual(name, error.name);
                assertEqual(expected.message, error.message);
                assertEqual(exitCode, describeError(error).exitCode);
                assertEqual(exitCode, describeError(expected).exitCode);
                assertEqual('one,two', client.sent.join(','), 'the run stopped');
                assertEqual('one.png', reported.join(','), 'the first upload was reported');
            }
        });
    });

    it('says the app has no media endpoint on a 404', async () => {
        await withFiles([ 'one.png' ], async (cwd) => {
            const client = makeClient({ one: apiError(404, 'NOT_FOUND_ERROR') });

            const error = await catchError(() => uploadMedia({ client, target: TARGET, cwd, files: [ 'one.png' ] }));

            assertEqual('ServerUnreachableError', error.code);
            assertEqual(2, describeError(error).exitCode);
            assertMatches('No media endpoint answered at https://www.example.com', error.message);
            assertMatches('object-store plugin', error.message);
        });
    });

    it('renders one line for a file: its path on the site, then the file', () => {
        assertEqual('/media/abc.png  ../photo.png\n', renderUploadedFile({ file: '../photo.png', path: '/media/abc.png' }));
    });
});
