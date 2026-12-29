import { describe } from 'kixx-test';
import { assertEqual, assertMatches } from '../../../lib/vendor/kixx-assert/mod.js';
import { planGeneratedFiles, readTextFileIfPresent } from '../../../lib/plugins/project-files.js';
import createMemoryFileSystem from '../../helpers/memory-file-system.js';


const PROJECT = '/work/my-site';

async function catchAsyncError(fn) {
    try {
        await fn();
    } catch (error) {
        return error;
    }
    return null;
}


describe('plugins/project-files', ({ describe }) => {

    describe('readTextFileIfPresent()', ({ it }) => {
        it('resolves the text of a file', async () => {
            const fileSystem = createMemoryFileSystem({ [`${ PROJECT }/a.txt`]: 'a\n' });

            assertEqual('a\n', await readTextFileIfPresent(fileSystem, `${ PROJECT }/a.txt`));
        });

        it('resolves null for a file that is not there', async () => {
            const fileSystem = createMemoryFileSystem({});

            assertEqual(null, await readTextFileIfPresent(fileSystem, `${ PROJECT }/a.txt`));
        });

        it('refuses a file it can\'t read, naming it and the reason', async () => {
            const fileSystem = {
                async readFile() {
                    throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
                },
            };

            const error = await catchAsyncError(() => readTextFileIfPresent(fileSystem, `${ PROJECT }/a.txt`));

            assertEqual('UsageError', error.code);
            assertEqual(`Unable to read ${ PROJECT }/a.txt: EACCES: permission denied`, error.message);
            assertEqual('EACCES', error.cause.code);
        });
    });

    describe('planGeneratedFiles()', ({ it }) => {
        it('reports each file created, updated, or unchanged, in the generator\'s order, and writes nothing', async () => {
            const fileSystem = createMemoryFileSystem({
                [`${ PROJECT }/routes.generated.js`]: '// routes: kixx\n',
                [`${ PROJECT }/example.env.secrets`]: 'KEY=\n',
            });

            const files = await planGeneratedFiles({
                projectDirectory: PROJECT,
                fileSystem,
                rendered: new Map([
                    [ 'node-registry.generated.js', '// registry: kixx, notes\n' ],
                    [ 'routes.generated.js', '// routes: kixx, notes\n' ],
                    [ 'example.env.secrets', 'KEY=\n' ],
                ]),
            });

            assertEqual(JSON.stringify([
                { path: 'node-registry.generated.js', action: 'created' },
                { path: 'routes.generated.js', action: 'updated' },
                { path: 'example.env.secrets', action: 'unchanged' },
            ]), JSON.stringify(files));

            assertEqual(2, fileSystem.files.size);
            assertEqual('// routes: kixx\n', fileSystem.files.get(`${ PROJECT }/routes.generated.js`));
        });

        it('reports an empty file that is to stay empty as unchanged', async () => {
            const fileSystem = createMemoryFileSystem({ [`${ PROJECT }/example.env.secrets`]: '' });

            const files = await planGeneratedFiles({
                projectDirectory: PROJECT,
                fileSystem,
                rendered: new Map([ [ 'example.env.secrets', '' ] ]),
            });

            assertEqual('unchanged', files[0].action);
        });

        it('refuses a generated file it can\'t read', async () => {
            const fileSystem = {
                async readFile() {
                    throw Object.assign(new Error('EISDIR: illegal operation on a directory'), { code: 'EISDIR' });
                },
            };

            const error = await catchAsyncError(() => planGeneratedFiles({
                projectDirectory: PROJECT,
                fileSystem,
                rendered: new Map([ [ 'routes.generated.js', '' ] ]),
            }));

            assertEqual('UsageError', error.code);
            assertMatches(`Unable to read ${ PROJECT }/routes.generated.js`, error.message);
        });
    });
});
