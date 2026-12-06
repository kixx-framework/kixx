import fsp from 'node:fs/promises';
import path from 'node:path';
import { describe } from 'kixx-test';
import { assert, assertEqual, assertMatches } from '../../../lib/vendor/kixx-assert/mod.js';
import {
    PROJECT_SECRETS_PATH,
    PROJECT_SETTINGS_PATH,
    readProjectSecrets,
    readProjectSettings,
    serializeProjectSettings,
    writeProjectSecrets,
    writeProjectSettings,
} from '../../../lib/environments/project-settings.js';
import { loadConfiguration } from '../../../lib/config-loader.js';
import createMemoryFileSystem from '../../helpers/memory-file-system.js';
import { withTemporaryDirectory } from '../../helpers/temporary-project.js';


const PROJECT = '/projects/my-site';
const FILEPATH = '/projects/my-site/.kixx/config.json';

async function catchAsyncError(fn) {
    try {
        await fn();
    } catch (error) {
        return error;
    }
    return null;
}


describe('environments/project-settings', ({ describe }) => {

    describe('readProjectSettings()', ({ it }) => {
        it('resolves the file\'s data and path', async () => {
            const fileSystem = createMemoryFileSystem({ [FILEPATH]: '{"app":{"environments":{"production":{"branch":"main"}}}}' });

            const result = await readProjectSettings({ projectDirectory: PROJECT, fileSystem });

            assertEqual('filepath,exists,data', Object.keys(result).join(','));
            assertEqual(FILEPATH, result.filepath);
            assertEqual(true, result.exists);
            assertEqual('main', result.data.app.environments.production.branch);
        });

        it('resolves an empty object for a project with no file', async () => {
            const result = await readProjectSettings({ projectDirectory: PROJECT, fileSystem: createMemoryFileSystem() });

            assertEqual(JSON.stringify({ filepath: FILEPATH, exists: false, data: {} }), JSON.stringify(result));
        });

        it('refuses a file that is not JSON, naming it', async () => {
            const fileSystem = createMemoryFileSystem({ [FILEPATH]: '{ "app": ' });

            const error = await catchAsyncError(() => readProjectSettings({ projectDirectory: PROJECT, fileSystem }));

            assertEqual('UsageError', error?.name);
            assertMatches(`Unable to parse JSON in ${ FILEPATH }: `, error.message);
        });

        it('refuses a file that is not a JSON object, naming it', async () => {
            for (const text of [ '[]', '"text"', 'null', '7' ]) {
                const fileSystem = createMemoryFileSystem({ [FILEPATH]: text });

                // eslint-disable-next-line no-await-in-loop
                const error = await catchAsyncError(() => readProjectSettings({ projectDirectory: PROJECT, fileSystem }));

                assertEqual('UsageError', error?.name, text);
                assertEqual(`Expected a JSON object at the top level of ${ FILEPATH }`, error.message);
            }
        });

        it('refuses a file it cannot read, naming it', async () => {
            const fileSystem = {
                async readFile() {
                    throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
                },
            };

            const error = await catchAsyncError(() => readProjectSettings({ projectDirectory: PROJECT, fileSystem }));

            assertEqual('UsageError', error?.name);
            assertEqual(`Unable to read ${ FILEPATH }: EACCES: permission denied`, error.message);
            assertEqual('EACCES', error.cause.code);
        });

        it('reads the project\'s file alone, never the home layer', async () => {
            await withTemporaryDirectory(async (directory) => {
                const project = path.join(directory, 'project');
                const home = path.join(directory, 'home');

                await fsp.mkdir(path.join(home, '.kixx'), { recursive: true });
                await fsp.mkdir(path.join(project, '.kixx'), { recursive: true });
                await fsp.writeFile(path.join(home, '.kixx', 'config.json'), '{"app":{"environments":{"staging":{"branch":"home"}}}}');
                await fsp.writeFile(path.join(project, '.kixx', 'config.json'), '{"app":{"environments":{"production":{"branch":"main"}}}}');

                const { data } = await readProjectSettings({ projectDirectory: project });
                const merged = await loadConfiguration({ projectDirectory: project, homeDirectory: home });

                assertEqual('production', Object.keys(data.app.environments).join(','));
                assertEqual('staging,production', Object.keys(merged.config.app.environments).join(','));
            });
        });
    });

    describe('writeProjectSettings()', ({ it }) => {
        it('writes 4-space JSON with a final newline, and resolves the path', async () => {
            const fileSystem = createMemoryFileSystem();
            const data = { app: { environments: { production: { branch: 'main' } } } };

            const filepath = await writeProjectSettings({ projectDirectory: PROJECT, data, fileSystem });

            assertEqual(FILEPATH, filepath);
            assertEqual(
                [
                    '{',
                    '    "app": {',
                    '        "environments": {',
                    '            "production": {',
                    '                "branch": "main"',
                    '            }',
                    '        }',
                    '    }',
                    '}',
                    '',
                ].join('\n'),
                fileSystem.files.get(FILEPATH),
            );
        });

        it('creates .kixx/ in a project that has none, and reads back what it wrote', async () => {
            await withTemporaryDirectory(async (directory) => {
                const data = { app: { environments: { staging: { branch: 'staging', origin: 'https://staging.example.com' } } } };

                await writeProjectSettings({ projectDirectory: directory, data });

                const result = await readProjectSettings({ projectDirectory: directory });

                assertEqual(true, result.exists);
                assertEqual(JSON.stringify(data), JSON.stringify(result.data));
                assert((await fsp.readFile(result.filepath, 'utf8')).endsWith('}\n'), 'ends with a newline');
            });
        });

        it('requires a plain object', async () => {
            for (const data of [ undefined, null, [], 'text' ]) {
                const fileSystem = createMemoryFileSystem();

                // eslint-disable-next-line no-await-in-loop
                const error = await catchAsyncError(() => writeProjectSettings({ projectDirectory: PROJECT, data, fileSystem }));

                assertEqual('AssertionError', error?.name);
                assertEqual(0, fileSystem.files.size);
            }
        });
    });

    describe('serializeProjectSettings()', ({ it }) => {
        it('returns the text writeProjectSettings() writes', async () => {
            const fileSystem = createMemoryFileSystem();
            const data = { app: { environments: { production: { branch: 'main' } } } };

            await writeProjectSettings({ projectDirectory: PROJECT, data, fileSystem });

            assertEqual(fileSystem.files.get(FILEPATH), serializeProjectSettings(data));
            assertEqual('{}\n', serializeProjectSettings({}));
        });

        it('requires a plain object', () => {
            for (const data of [ undefined, null, [], 'text' ]) {
                let error = null;

                try {
                    serializeProjectSettings(data);
                } catch (cause) {
                    error = cause;
                }

                assertEqual('AssertionError', error?.name);
            }
        });
    });

    describe('PROJECT_SETTINGS_PATH', ({ it }) => {
        it('is the file\'s path from the project root', () => {
            assertEqual(FILEPATH, `${ PROJECT }/${ PROJECT_SETTINGS_PATH }`);
        });
    });

    describe('readProjectSecrets() and writeProjectSecrets()', ({ it }) => {
        const SECRETS_FILEPATH = `${ PROJECT }/${ PROJECT_SECRETS_PATH }`;

        it('reads and writes .kixx/secrets.json as 4-space JSON with a final newline', async () => {
            const fileSystem = createMemoryFileSystem({});

            assertEqual(false, (await readProjectSecrets({ projectDirectory: PROJECT, fileSystem })).exists);

            const filepath = await writeProjectSecrets({ projectDirectory: PROJECT, data: { a: { b: 1 } }, fileSystem });

            assertEqual('/projects/my-site/.kixx/secrets.json', filepath);
            assertEqual('{\n    "a": {\n        "b": 1\n    }\n}\n', fileSystem.files.get(SECRETS_FILEPATH));
            assertEqual(0o600, fileSystem.modes.get(SECRETS_FILEPATH));

            const result = await readProjectSecrets({ projectDirectory: PROJECT, fileSystem });

            assertEqual(true, result.exists);
            assertEqual(1, result.data.a.b);
        });

        it('names the file and quotes nothing from it when it is not JSON', async () => {
            const sentinel = `sentinel-secret-value-${ Math.random().toString(16).slice(2) }`;
            const fileSystem = createMemoryFileSystem({ [SECRETS_FILEPATH]: `{ "deployKey": ${ sentinel } }` });

            const error = await catchAsyncError(() => readProjectSecrets({ projectDirectory: PROJECT, fileSystem }));

            assertEqual('UsageError', error?.name);
            assertMatches(SECRETS_FILEPATH, error.message);
            assert(!error.message.includes(sentinel), 'the message quotes the file');
            assertEqual(undefined, error.cause);
        });

        it('leaves the settings file\'s parse error as it was', async () => {
            const fileSystem = createMemoryFileSystem({ [FILEPATH]: '{ nope' });

            const error = await catchAsyncError(() => readProjectSettings({ projectDirectory: PROJECT, fileSystem }));

            assertMatches('Unable to parse JSON in', error.message);
            assert(error.cause, 'no cause');
        });
    });
});
