import fsp from 'node:fs/promises';
import path from 'node:path';
import { describe } from 'kixx-test';
import { assert, assertEqual, assertMatches } from '../../../lib/vendor/kixx-assert/mod.js';
import AdminMigrationsCommand from '../../../commands/admin/migrations.js';
import MediaUploadCommand from '../../../commands/media/upload.js';
import { createAdminApiError } from '../../../lib/admin/admin-api-error.js';
import runCli from '../../../lib/run-cli.js';
import captureOutput from '../../helpers/capture-output.js';
import { withTemporaryDirectory, writeProjectMarker } from '../../helpers/temporary-project.js';


const ORIGIN = 'https://www.example.com';

// Made up. No output, result, or message may ever hold it.
const DEPLOY_KEY = 'not-a-real-deploy-key-from-the-secrets-file';

const CONFIG = Object.freeze({
    app: { environments: { production: { origin: ORIGIN }, staging: { branch: 'staging' } } },
});

const SECRETS = Object.freeze({
    app: { environments: { production: { deployKey: DEPLOY_KEY } } },
});

// Refuses the bytes "svg", and stores anything else under its own text.
function makeClient() {
    const sent = [];
    return {
        sent,
        async uploadMedia(bytes) {
            const text = new TextDecoder().decode(bytes);
            sent.push(text);

            if (text === 'svg') {
                throw createAdminApiError('Admin API returned HTTP 415', {
                    status: 415,
                    errors: [ { status: '415', code: 'MediaTypeNotAllowed', detail: 'Not an allowed type.' } ],
                    method: 'POST',
                    url: `${ ORIGIN }/admin-api/v1/media`,
                    attempts: 1,
                });
            }

            return { id: text, path: `/media/${ text }`, contentType: 'image/png', size: bytes.byteLength, created: true };
        },
    };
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
describe('media upload', ({ describe, it }) => {

    it('passes the files, the working directory, and the environment to the library function', async () => {
        const client = makeClient();
        const calls = [];
        const clientOptions = [];

        const command = new MediaUploadCommand({
            config: CONFIG,
            secrets: SECRETS,
            cwd: '/somewhere',
            output: captureOutput(),
            env: {},
            createClient(options) {
                clientOptions.push(options);
                return client;
            },
            async uploadMedia(args) {
                calls.push(args);
                return { uploaded: [] };
            },
        });

        await command.run({ environment: 'production', file: [ 'a.jpg', 'b.png' ] });

        const [ { files, cwd, target } ] = calls;

        assertEqual('a.jpg,b.png', files.join(','));
        assertEqual('/somewhere', cwd);
        assertEqual(JSON.stringify({ environment: 'production', origin: ORIGIN, deployKeySource: 'secrets-file' }), JSON.stringify(target));
        assertEqual(JSON.stringify([ { origin: ORIGIN, deployKey: DEPLOY_KEY } ]), JSON.stringify(clientOptions));
    });

    it('refuses development as admin migrations does, before a file is read or a request is sent', async () => {
        let calls = 0;
        const args = {
            config: CONFIG,
            secrets: SECRETS,
            output: captureOutput(),
            env: {},
            createClient() {
                calls += 1;
            },
            uploadMedia() {
                calls += 1;
            },
        };

        const error = await catchError(() => new MediaUploadCommand(args).run({ environment: 'development', file: [ 'a.jpg' ] }));
        const expected = await catchError(() => new AdminMigrationsCommand(args).run({ environment: 'development' }));

        assertEqual('UsageError', error.code);
        assertEqual(expected.message, error.message);
        assertEqual(0, calls);
    });

    it('refuses an environment with no origin, and one with no deploy key', async () => {
        const base = { config: CONFIG, output: captureOutput(), env: {}, createClient: makeClient };

        const noOrigin = await catchError(() => new MediaUploadCommand({ ...base, secrets: SECRETS }).run({ environment: 'staging' }));
        const noKey = await catchError(() => new MediaUploadCommand({ ...base, secrets: {} }).run({ environment: 'production' }));

        assertEqual('UsageError', noOrigin.code);
        assertEqual('UsageError', noKey.code);
        assertMatches('No deploy key', noKey.message);
    });

    describe('through the runner', ({ it }) => {
        // The real runner, command, and library function, with the client
        // replaced. The working directory is beside the project, and holds
        // the files; `inProject` runs from the project itself.
        async function runInWorkspace(argv, options) {
            return await withTemporaryDirectory(async (directory) => {
                const project = await writeProjectMarker(path.join(directory, 'project'));
                const cwd = options?.inProject ? project : directory;

                await fsp.mkdir(path.join(project, '.kixx'));
                await fsp.writeFile(path.join(project, '.kixx', 'config.json'), JSON.stringify(CONFIG));
                await fsp.writeFile(path.join(project, '.kixx', 'secrets.json'), JSON.stringify(SECRETS));

                for (const name of [ 'jpg', 'png', 'svg' ]) {
                    // eslint-disable-next-line no-await-in-loop
                    await fsp.writeFile(path.join(cwd, `a.${ name }`), name);
                }

                const client = makeClient();

                class Command extends MediaUploadCommand {
                    constructor(args) {
                        super({ ...args, env: {}, createClient: () => client });
                    }
                }

                const stdout = captureOutput();
                const stderr = captureOutput();

                const code = await runCli({
                    argv: [ 'media', 'upload', ...argv ],
                    cwd,
                    homeDirectory: path.join(directory, 'home'),
                    stdout,
                    stderr,
                    commands: { 'media upload': Command },
                    groups: { media: 'Site media' },
                    version: '7.0.0',
                    async loadProjectTooling() {
                        throw new Error('the tooling loader was called');
                    },
                });

                const result = { code, sent: client.sent.join(','), stdout: stdout.chunks.join(''), stderr: stderr.chunks.join('') };

                assert(!`${ result.stdout }${ result.stderr }`.includes(DEPLOY_KEY), 'the deploy key is in the output');

                return result;
            });
        }

        it('takes a repeated --file and a trailing directory, with paths from the working directory', async () => {
            const { code, sent, stdout, stderr } = await runInWorkspace([ '-e', 'production', '--file', 'a.jpg', '--file', 'a.png', 'project' ]);

            assertEqual('', stderr);
            assertEqual(0, code);
            assertEqual('jpg,png', sent);
            assertEqual('/media/jpg  a.jpg\n/media/png  a.png\n', stdout);
        });

        it('takes -f, and finds the project from the working directory', async () => {
            const { code, sent } = await runInWorkspace([ '-e', 'production', '-f', 'a.png', '-f', 'a.jpg' ], { inProject: true });

            assertEqual(0, code);
            assertEqual('png,jpg', sent);
        });

        it('puts the uploads in the --json envelope, and the text on stderr', async () => {
            const { code, stdout, stderr } = await runInWorkspace([ '-e', 'production', '--file', 'a.jpg', 'project', '--json' ]);

            assertEqual(0, code);
            assertEqual(JSON.stringify({
                ok: true,
                command: 'media upload',
                data: {
                    environment: 'production',
                    origin: ORIGIN,
                    uploaded: [ { file: 'a.jpg', path: '/media/jpg', contentType: 'image/png', size: 3, created: true } ],
                },
            }), stdout.trimEnd());
            assertEqual('/media/jpg  a.jpg\n', stderr);
        });

        it('exits 32 when a file is refused, with the uploads and the refusal in data', async () => {
            const args = [ '-e', 'production', '-f', 'a.jpg', '-f', 'a.svg', '-f', 'a.png', 'project' ];
            const text = await runInWorkspace(args);
            const json = await runInWorkspace([ ...args, '--json' ]);
            const envelope = JSON.parse(json.stdout);

            assertEqual(32, text.code);
            assertEqual('/media/jpg  a.jpg\n/media/png  a.png\n', text.stdout);
            assertMatches('"a.svg" (HTTP 415): Not an allowed type.', text.stderr);
            assert(!/\n\s+at /.test(text.stderr), 'printed a stack');

            assertEqual(32, json.code);
            assertEqual('MediaRejected', envelope.error.code);
            assertEqual('a.jpg,a.png', envelope.data.uploaded.map(({ file }) => file).join(','));
            assertEqual(
                JSON.stringify([ { file: 'a.svg', status: 415, code: 'MediaTypeNotAllowed', detail: 'Not an allowed type.' } ]),
                JSON.stringify(envelope.data.rejected),
            );
        });

        it('exits 2 with no --file, and for a file that is not there', async () => {
            const none = await runInWorkspace([ '-e', 'production', 'project' ]);
            const missing = await runInWorkspace([ '-e', 'production', '-f', 'a.jpg', '-f', 'gone.jpg', 'project' ]);

            assertEqual(2, none.code);
            assertMatches('--file', none.stderr);
            assertEqual(2, missing.code);
            assertMatches('"gone.jpg" does not exist', missing.stderr);
            assertEqual('', `${ none.sent }${ missing.sent }`);
        });

        // What a shell makes of `--file *.jpg`.
        it('exits 2 for several paths after one --file, and sends nothing', async () => {
            const { code, sent } = await runInWorkspace([ '-e', 'production', '--file', 'a.jpg', 'a.png', 'a.svg' ], { inProject: true });

            assertEqual(2, code);
            assertEqual('', sent);
        });

        it('shows the repeatable option in help', async () => {
            const { stdout } = await runInWorkspace([ '--help' ]);
            const json = await runInWorkspace([ '--help', '--json' ]);
            const file = JSON.parse(json.stdout).data.options.find(({ name }) => name === 'file');

            assertMatches('Usage: kixx-dev media upload [options] [directory]', stdout);
            assertMatches('-f, --file <string>...', stdout);
            assertEqual(true, file.multiple);
        });
    });
});
