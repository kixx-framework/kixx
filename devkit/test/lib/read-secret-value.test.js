import { PassThrough } from 'node:stream';

import { describe } from 'kixx-test';
import { assert, assertEqual } from '../../lib/vendor/kixx-assert/mod.js';

import { checkSecretValueSource, collectSecretValues, readSecretValue } from '../../lib/read-secret-value.js';
import createMemoryFileSystem from '../helpers/memory-file-system.js';

const SECRETS_FILE = '/app/.env.production.secrets';


describe('read-secret-value', ({ describe }) => {

    describe('checkSecretValueSource()', ({ it }) => {
        it('accepts a --dotenv file that exists, resolved from cwd', async () => {
            await checkSecretValueSource({
                dotenvPath: '.env.production.secrets',
                cwd: '/app',
                input: makeInput({ isTTY: true }),
                json: true,
                fileSystem: createMemoryFileSystem({ [SECRETS_FILE]: 'A=1' }),
            });
        });

        it('refuses a --dotenv file that does not exist, naming it', async () => {
            const caught = await catchAsyncError(() => checkSecretValueSource({
                dotenvPath: 'missing.env',
                cwd: '/app',
                input: makeInput({ isTTY: false }),
                fileSystem: createMemoryFileSystem({}),
            }));

            assertEqual('UsageError', caught?.name);
            assert(caught.message.includes('/app/missing.env'), caught.message);
        });

        it('refuses a terminal stdin under --json, and accepts stdin otherwise', async () => {
            const caught = await catchAsyncError(() => checkSecretValueSource({
                cwd: '/app',
                input: makeInput({ isTTY: true }),
                json: true,
                fileSystem: createMemoryFileSystem({}),
            }));

            assertEqual('UsageError', caught?.name);
            assert(caught.message.includes('--json'), caught.message);

            await checkSecretValueSource({ cwd: '/app', input: makeInput({ isTTY: false }), json: true });
            await checkSecretValueSource({ cwd: '/app', input: makeInput({ isTTY: true }), json: false });
        });
    });

    describe('readSecretValue()', ({ it }) => {
        it('takes the value from a --dotenv file', async () => {
            const sentinel = makeSentinel();
            const input = makeInput({ isTTY: true });

            const result = await readSecretValue({
                name: 'API_KEY',
                environment: 'production',
                dotenvPath: '.env.production.secrets',
                cwd: '/app',
                input,
                output: input.output,
                fileSystem: createMemoryFileSystem({ [SECRETS_FILE]: `OTHER=x\nAPI_KEY='${ sentinel }'\n` }),
            });

            assertEqual(sentinel, result.value);
            assertEqual('dotenv', result.source);
            assertEqual('', input.written());
        });

        it('refuses a --dotenv file without the name, or with an empty value, naming the file and the name', async () => {
            for (const text of [ 'OTHER=x\n', 'API_KEY=\n' ]) {
                // eslint-disable-next-line no-await-in-loop
                const caught = await catchAsyncError(() => readSecretValue({
                    name: 'API_KEY',
                    environment: 'production',
                    dotenvPath: SECRETS_FILE,
                    cwd: '/elsewhere',
                    input: makeInput({ isTTY: false }),
                    fileSystem: createMemoryFileSystem({ [SECRETS_FILE]: text }),
                }));

                assertEqual('UsageError', caught?.name, text);
                assert(caught.message.includes(SECRETS_FILE), caught.message);
                assert(caught.message.includes('API_KEY'), caught.message);
            }
        });

        it('refuses a missing --dotenv file', async () => {
            const caught = await catchAsyncError(() => readSecretValue({
                name: 'API_KEY',
                environment: 'production',
                dotenvPath: SECRETS_FILE,
                cwd: '/app',
                input: makeInput({ isTTY: false }),
                fileSystem: createMemoryFileSystem({}),
            }));

            assertEqual('UsageError', caught?.name);
            assert(caught.message.includes(SECRETS_FILE), caught.message);
        });

        it('quotes nothing from a malformed --dotenv file', async () => {
            const sentinel = makeSentinel();

            for (const text of [ `API_KEY=1\n${ sentinel }\n`, `${ sentinel }=x\n` ]) {
                // eslint-disable-next-line no-await-in-loop
                const caught = await catchAsyncError(() => readSecretValue({
                    name: 'API_KEY',
                    environment: 'production',
                    dotenvPath: SECRETS_FILE,
                    cwd: '/app',
                    input: makeInput({ isTTY: false }),
                    fileSystem: createMemoryFileSystem({ [SECRETS_FILE]: text }),
                }));

                assertEqual('UsageError', caught?.name);
                assert(caught.message.includes(SECRETS_FILE), caught.message);
                assert(caught.message.includes('line'), caught.message);
                assertNoSentinel(caught, sentinel);
            }
        });

        it('prompts twice on a terminal, masked', async () => {
            const sentinel = makeSentinel();
            const input = makeInput({ isTTY: true });

            const promise = readSecretValue({
                name: 'API_KEY',
                environment: 'production',
                cwd: '/app',
                input,
                output: input.output,
            });

            await typeLines(input, [ sentinel, sentinel ]);

            const result = await promise;

            assertEqual(sentinel, result.value);
            assertEqual('prompt', result.source);
            assert(input.written().includes('API_KEY'), input.written());
            assert(input.written().includes('production'), input.written());
            assert(!input.written().includes(sentinel), 'the prompt echoed the value');
        });

        it('refuses to prompt under --json, before writing a prompt', async () => {
            const input = makeInput({ isTTY: true });

            const caught = await catchAsyncError(() => readSecretValue({
                name: 'API_KEY',
                environment: 'production',
                cwd: '/app',
                input,
                output: input.output,
                json: true,
            }));

            assertEqual('UsageError', caught?.name);
            assert(caught.message.includes('--json'), caught.message);
            assertEqual('', input.written());
        });

        it('refuses an empty value typed at the prompt', async () => {
            const input = makeInput({ isTTY: true });

            const promise = readSecretValue({ name: 'API_KEY', environment: 'production', cwd: '/app', input, output: input.output });

            await typeLines(input, [ '', '' ]);

            const caught = await catchAsyncError(() => promise);

            assertEqual('UsageError', caught?.name);
            assert(caught.message.includes('empty'), caught.message);
        });

        it('reads stdin to its end and removes one trailing line ending', async () => {
            const cases = [
                [ [ 'a b', ' c\n' ], 'a b c' ],
                [ [ 'value\r\n' ], 'value' ],
                [ [ 'value\n\n' ], 'value\n' ],
                [ [ ' spaced ' ], ' spaced ' ],
                [ [ new TextEncoder().encode('caf'), Uint8Array.of(0xC3), Uint8Array.of(0xA9) ], 'café' ],
            ];

            for (const [ chunks, expected ] of cases) {
                const input = makeInput({ isTTY: false });

                const promise = readSecretValue({ name: 'API_KEY', environment: 'production', cwd: '/app', input, output: input.output });

                for (const chunk of chunks) {
                    input.write(chunk);
                }
                input.end();

                // eslint-disable-next-line no-await-in-loop
                const result = await promise;

                assertEqual(expected, result.value);
                assertEqual('stdin', result.source);
                assertEqual('', input.written());
            }
        });

        it('refuses empty stdin', async () => {
            for (const text of [ '', '\n' ]) {
                const input = makeInput({ isTTY: false });
                const promise = readSecretValue({ name: 'API_KEY', environment: 'production', cwd: '/app', input, output: input.output });

                input.end(text);

                // eslint-disable-next-line no-await-in-loop
                const caught = await catchAsyncError(() => promise);

                assertEqual('UsageError', caught?.name);
                assert(caught.message.includes('stdin'), caught.message);
            }
        });

        it('keeps a sentinel only in the returned value, from stdin', async () => {
            const sentinel = makeSentinel();
            const input = makeInput({ isTTY: false });
            const promise = readSecretValue({ name: 'API_KEY', environment: 'production', cwd: '/app', input, output: input.output });

            input.end(`${ sentinel }\n`);

            const result = await promise;

            assertEqual(sentinel, result.value);
            assertEqual('source,value', Object.keys(result).sort().join(','));
            assertEqual('', input.written());
        });
    });

    describe('collectSecretValues()', ({ it }) => {
        it('reads nothing when there is nothing to collect', async () => {
            const input = makeInput({ isTTY: true });
            const fileSystem = createMemoryFileSystem({});
            let reads = 0;
            const readFile = fileSystem.readFile;
            fileSystem.readFile = (filepath) => {
                reads += 1;
                return readFile(filepath);
            };

            const result = await collectSecretValues({
                names: [],
                declaredNames: [],
                environment: 'production',
                dotenvPath: SECRETS_FILE,
                input,
                output: input.output,
                fileSystem,
            });

            assertEqual(0, reads);
            assertEqual(0, Object.keys(result.values).length);
            assertEqual(0, Object.keys(result.sources).length);
            assertEqual(0, result.inFile.length);
            assertEqual('', input.written());
        });

        it('takes values from the file, and reports which declared names it holds', async () => {
            const first = makeSentinel();
            const second = makeSentinel();
            const undeclared = makeSentinel();
            const input = makeInput({ isTTY: false });

            const result = await collectSecretValues({
                names: [ 'B_KEY', 'A_KEY' ],
                declaredNames: [ 'A_KEY', 'B_KEY', 'SET_ALREADY', 'OPTIONAL', 'EMPTY' ],
                environment: 'production',
                dotenvPath: SECRETS_FILE,
                input,
                output: input.output,
                fileSystem: createMemoryFileSystem({
                    [SECRETS_FILE]: [
                        `A_KEY=${ first }`,
                        `B_KEY="${ second }"`,
                        'SET_ALREADY=old',
                        'EMPTY=',
                        `NOT_DECLARED_${ undeclared.replaceAll('-', '_') }=x`,
                    ].join('\n'),
                }),
            });

            assertEqual(first, result.values.A_KEY);
            assertEqual(second, result.values.B_KEY);
            assertEqual('A_KEY,B_KEY', Object.keys(result.values).join(','));
            assertEqual('secrets-file', result.sources.A_KEY);
            assertEqual('secrets-file', result.sources.B_KEY);
            assertEqual('A_KEY,B_KEY,SET_ALREADY', result.inFile.join(','));
            assertNoSentinel({ sources: result.sources, inFile: result.inFile }, first);
            assertNoSentinel({ sources: result.sources, inFile: result.inFile }, undeclared);
            assertEqual('', input.written());
        });

        it('prompts on a terminal for each value still missing, in name order', async () => {
            const fromFile = makeSentinel();
            const typedA = makeSentinel();
            const typedC = makeSentinel();
            const input = makeInput({ isTTY: true });

            const promise = collectSecretValues({
                names: [ 'C_KEY', 'B_KEY', 'A_KEY' ],
                declaredNames: [ 'A_KEY', 'B_KEY', 'C_KEY' ],
                environment: 'staging',
                dotenvPath: '/app/.env.staging.secrets',
                input,
                output: input.output,
                fileSystem: createMemoryFileSystem({ '/app/.env.staging.secrets': `B_KEY=${ fromFile }\nA_KEY=\n` }),
            });

            await typeLines(input, [ typedA, typedA, typedC, typedC ]);

            const result = await promise;

            assertEqual(typedA, result.values.A_KEY);
            assertEqual(fromFile, result.values.B_KEY);
            assertEqual(typedC, result.values.C_KEY);
            assertEqual('prompt', result.sources.A_KEY);
            assertEqual('secrets-file', result.sources.B_KEY);
            assertEqual('prompt', result.sources.C_KEY);
            assertEqual('B_KEY', result.inFile.join(','));

            const written = input.written();
            assert(written.indexOf('A_KEY for staging') < written.indexOf('C_KEY for staging'), written);
            assert(!written.includes('B_KEY'), written);

            for (const sentinel of [ fromFile, typedA, typedC ]) {
                assert(!written.includes(sentinel), 'the output holds a value');
                assertNoSentinel({ sources: result.sources, inFile: result.inFile }, sentinel);
            }
        });

        it('treats an absent file as empty', async () => {
            const input = makeInput({ isTTY: true });

            const promise = collectSecretValues({
                names: [ 'A_KEY' ],
                declaredNames: [ 'A_KEY' ],
                environment: 'production',
                dotenvPath: SECRETS_FILE,
                input,
                output: input.output,
                fileSystem: createMemoryFileSystem({}),
            });

            await typeLines(input, [ 'typed', 'typed' ]);

            const result = await promise;

            assertEqual('typed', result.values.A_KEY);
            assertEqual(0, result.inFile.length);
        });

        it('refuses without a terminal, naming each missing name, the file, and the lines to add', async () => {
            const sentinel = makeSentinel();

            for (const [ isTTY, json ] of [ [ false, false ], [ true, true ] ]) {
                const input = makeInput({ isTTY });

                // eslint-disable-next-line no-await-in-loop
                const caught = await catchAsyncError(() => collectSecretValues({
                    names: [ 'C_KEY', 'A_KEY', 'B_KEY' ],
                    declaredNames: [ 'A_KEY', 'B_KEY', 'C_KEY' ],
                    environment: 'production',
                    dotenvPath: SECRETS_FILE,
                    input,
                    output: input.output,
                    json,
                    fileSystem: createMemoryFileSystem({ [SECRETS_FILE]: `B_KEY=${ sentinel }\nC_KEY=\n` }),
                }));

                assertEqual('UsageError', caught?.name);
                assert(caught.message.includes('A_KEY, C_KEY'), caught.message);
                assert(caught.message.includes(SECRETS_FILE), caught.message);
                assert(caught.message.includes('    A_KEY=\n'), caught.message);
                assert(caught.message.includes('    C_KEY=\n'), caught.message);
                assert(!caught.message.includes('B_KEY'), caught.message);
                assert(caught.message.includes('terminal'), caught.message);
                assert(caught.message.includes('--json'), caught.message);
                assertNoSentinel(caught, sentinel);
                assertEqual('', input.written());
            }
        });

        it('quotes nothing from a malformed file', async () => {
            const sentinel = makeSentinel();

            for (const text of [ `A_KEY=1\n${ sentinel }\n`, `${ sentinel }=x\n`, `A_${ sentinel.replaceAll('-', '_') }=1\nA_${ sentinel.replaceAll('-', '_') }=2\n` ]) {
                // eslint-disable-next-line no-await-in-loop
                const caught = await catchAsyncError(() => collectSecretValues({
                    names: [ 'A_KEY' ],
                    declaredNames: [ 'A_KEY' ],
                    environment: 'production',
                    dotenvPath: SECRETS_FILE,
                    input: makeInput({ isTTY: false }),
                    fileSystem: createMemoryFileSystem({ [SECRETS_FILE]: text }),
                }));

                assertEqual('UsageError', caught?.name);
                assert(caught.message.includes(SECRETS_FILE), caught.message);
                assert(/lines? \d/.test(caught.message), caught.message);
                assertNoSentinel(caught, sentinel);
            }
        });
    });
});

function makeSentinel() {
    return `sentinel-secret-value-${ Math.random().toString(16).slice(2) }`;
}

// Fails when the sentinel is in the value's message, its cause, or any
// enumerable member.
function assertNoSentinel(value, sentinel) {
    const parts = [];

    if (value instanceof Error) {
        parts.push(value.message, String(value.cause?.message ?? ''));
    }

    parts.push(JSON.stringify(value) ?? '');

    for (const part of parts) {
        assert(!part.includes(sentinel), `found the sentinel in: ${ part }`);
        assert(!part.includes(sentinel.replaceAll('-', '_')), `found the sentinel in: ${ part }`);
    }
}

// Writes each line only after the prompt before it has been written, as a
// person at a terminal would.
async function typeLines(input, lines) {
    for (const line of lines) {
        // eslint-disable-next-line no-await-in-loop
        await new Promise((resolve) => {
            setTimeout(resolve, 5);
        });
        input.write(`${ line }\n`);
    }
}

function makeInput(options) {
    const { isTTY } = options ?? {};
    const input = new PassThrough();
    const output = new PassThrough();

    input.isTTY = isTTY;

    let buffer = '';
    output.on('data', (chunk) => {
        buffer += chunk.toString();
    });

    input.output = output;
    input.written = () => buffer;

    return input;
}

async function catchAsyncError(fn) {
    try {
        await fn();
    } catch (error) {
        return error;
    }
    return null;
}
