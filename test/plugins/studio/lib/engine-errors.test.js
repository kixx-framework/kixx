import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe } from 'kixx-test';
import { assert, assertEqual } from 'kixx-assert';

import { toKixxError } from '../../../../plugins/studio/lib/engine-errors.js';
import { GitError } from '../../../../plugins/studio/lib/git/errors.js';
import { VfsError } from '../../../../plugins/studio/lib/vfs/errors.js';
import { readCommit } from '../../../../plugins/studio/lib/git/index.js';
import { createMemoryObjectStore } from '../../../../plugins/studio/lib/git/stores/memory-stores.js';
import { createVirtualFileSystem } from '../../../../plugins/studio/lib/vfs/file-system.js';
import { NotFoundError } from '../../../../kixx/errors/mod.js';
import { createFakeDurableObjectStorage } from '../../../fakes/durable-object-storage.js';


const LIB_DIRECTORY = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..', 'plugins', 'studio', 'lib');
const ENGINE_DIRECTORIES = [ 'git', 'vfs', 'workspace' ];

// The table in S21's plan, "Error mapping": engine code, data, Kixx class,
// and HTTP status. Every class here is expected.
const GIT_ROWS = [
    [ 'NotFound', { reason: 'not-cloned' }, 'ConflictError', 409 ],
    [ 'NotFound', { reason: 'empty-repository' }, 'OperationalError', 500 ],
    [ 'NotFound', { reason: 'branch-not-found' }, 'OperationalError', 500 ],
    [ 'NotFound', { reason: 'no-default-branch' }, 'OperationalError', 500 ],
    [ 'NotFound', { reason: 'commit-unavailable' }, 'NotFoundError', 404 ],
    [ 'NotFound', { oid: 'a'.repeat(40) }, 'NotFoundError', 404 ],
    [ 'NotFound', { reason: 'missing-ref' }, 'NotFoundError', 404 ],
    [ 'AlreadyExists', {}, 'ConflictError', 409 ],
    [ 'InvalidArgument', { reason: 'stale-onto' }, 'PreconditionFailedError', 412 ],
    [ 'InvalidArgument', { reason: 'branch-mismatch' }, 'OperationalError', 500 ],
    [ 'InvalidArgument', { reason: 'invalid-path' }, 'BadRequestError', 400 ],
    [ 'InvalidArgument', { reason: 'base-required' }, 'BadRequestError', 400 ],
    [ 'InvalidArgument', {}, 'BadRequestError', 400 ],
    [ 'InvalidRef', {}, 'OperationalError', 500 ],
    [ 'Conflict', { reason: 'diverged' }, 'ConflictError', 409 ],
    [ 'Conflict', { reason: 'workspace-not-empty' }, 'ConflictError', 409 ],
    [ 'Conflict', { reason: 'draft-changed' }, 'ConflictError', 409 ],
    [ 'Conflict', { reason: 'draft-not-clean' }, 'ConflictError', 409 ],
    [ 'Conflict', { reason: 'revert-conflict' }, 'ConflictError', 409 ],
    [ 'Conflict', {}, 'ConflictError', 409 ],
    [ 'PushRejected', { reason: 'remote-moved' }, 'ConflictError', 409 ],
    [ 'PushRejected', { reason: 'remote-not-empty' }, 'ConflictError', 409 ],
    [ 'PushRejected', { reason: 'non-fast-forward' }, 'ConflictError', 409 ],
    [ 'PushRejected', { reason: 'retries-exhausted' }, 'ConflictError', 409 ],
    [ 'PushRejected', { reason: 'rejected' }, 'OperationalError', 500 ],
    [ 'PushRejected', { reason: 'unpack-failed' }, 'OperationalError', 500 ],
    [ 'HttpError', { status: 429 }, 'ServiceUnavailableError', 503 ],
    [ 'HttpError', { status: 503 }, 'ServiceUnavailableError', 503 ],
    [ 'HttpError', { status: 500 }, 'OperationalError', 500 ],
    [ 'HttpError', { status: 404 }, 'OperationalError', 500 ],
    [ 'HttpError', { status: null }, 'OperationalError', 500 ],
    [ 'ProtocolError', {}, 'OperationalError', 500 ],
    [ 'ParseError', { reason: 'stored-object-corrupt' }, 'OperationalError', 500 ],
    [ 'ParseError', {}, 'OperationalError', 500 ],
    [ 'Unsupported', { reason: 'schema-too-new' }, 'OperationalError', 500 ],
    [ 'Unsupported', { reason: 'symlink' }, 'NotImplementedError', 501 ],
    [ 'Unsupported', { reason: 'submodule' }, 'NotImplementedError', 501 ],
    [ 'Unsupported', { reason: 'invalid-path' }, 'NotImplementedError', 501 ],
    [ 'Unsupported', { reason: 'non-linear-push' }, 'NotImplementedError', 501 ],
    [ 'Unsupported', { reason: 'non-utf8-name' }, 'NotImplementedError', 501 ],
    [ 'Unsupported', { reason: 'object-format' }, 'NotImplementedError', 501 ],
    [ 'Unsupported', { reason: 'missing-capability' }, 'NotImplementedError', 501 ],
    [ 'Unsupported', { reason: 'dumb-http-or-wrong-service' }, 'NotImplementedError', 501 ],
];

const VFS_ROWS = [
    [ 'ENOENT', 'NotFoundError', 404 ],
    [ 'EEXIST', 'ConflictError', 409 ],
    [ 'ENOTDIR', 'ConflictError', 409 ],
    [ 'EISDIR', 'ConflictError', 409 ],
    [ 'ENOTEMPTY', 'ConflictError', 409 ],
    [ 'EINVAL', 'BadRequestError', 400 ],
    [ 'EFBIG', 'PayloadTooLargeError', 413 ],
    [ 'EIO', 'OperationalError', 500 ],
    [ 'ENOTSUP', 'OperationalError', 500 ],
];

// An engine error from another copy of the engine: a plain Error with the
// engine's name, code, and data, so instanceof could never match it.
function makeLookAlike(name, code, data) {
    const error = new Error(`${ code } look-alike`);
    error.name = name;
    error.code = code;
    error.data = data;
    return error;
}

function assertConverted(engineError, className, httpStatusCode, code, label) {
    const result = toKixxError(engineError);

    assertEqual(className, result.name, `${ label }: class`);
    // The status the router answers with: an error without httpStatusCode
    // (OperationalError) is a 500 (kixx/http-router/http-router.js).
    assertEqual(httpStatusCode, result.httpStatusCode || 500, `${ label }: HTTP status`);
    assertEqual(true, result.expected, `${ label }: expected`);
    assertEqual(code, result.code, `${ label }: code`);
    assertEqual(engineError, result.cause, `${ label }: cause`);
    assertEqual(engineError.message, result.message, `${ label }: message`);
}

async function catchAsyncError(fn) {
    try {
        await fn();
    } catch (error) {
        return error;
    }
    return null;
}

async function listEngineFiles() {
    const files = [];
    for (const name of ENGINE_DIRECTORIES) {
        const entries = await fsp.readdir(path.join(LIB_DIRECTORY, name), { withFileTypes: true, recursive: true });
        for (const entry of entries) {
            if (entry.isFile() && entry.name.endsWith('.js')) {
                files.push(path.join(entry.parentPath, entry.name));
            }
        }
    }
    return files.sort();
}


describe('studio engine-errors toKixxError', ({ describe }) => {

    describe('the table', ({ it }) => {
        for (const [ code, data, className, httpStatusCode ] of GIT_ROWS) {
            it(`converts GitError ${ code } ${ JSON.stringify(data) } to ${ className }`, () => {
                const engineError = new GitError(code, `${ code } message`, { data });
                assertConverted(engineError, className, httpStatusCode, `Git${ code }`, 'GitError');
                assertConverted(makeLookAlike('GitError', code, data), className, httpStatusCode, `Git${ code }`, 'look-alike');
            });
        }

        for (const [ code, className, httpStatusCode ] of VFS_ROWS) {
            it(`converts VfsError ${ code } to ${ className }`, () => {
                const engineError = new VfsError(code, { syscall: 'open', path: '/a.txt' });
                assertConverted(engineError, className, httpStatusCode, `Vfs${ code }`, 'VfsError');
                assertConverted(makeLookAlike('VfsError', code, {}), className, httpStatusCode, `Vfs${ code }`, 'look-alike');
            });
        }
    });

    describe('the retry hint', ({ it }) => {
        const cases = [
            [ 'a 429 with retryAfterSeconds 7', { status: 429, retryAfterSeconds: 7 }, 7 ],
            [ 'a 503 with retryAfterSeconds 0', { status: 503, retryAfterSeconds: 0 }, 0 ],
            [ 'a 503 without retryAfterSeconds', { status: 503 }, null ],
            [ 'a 429 with a null retryAfterSeconds', { status: 429, retryAfterSeconds: null }, null ],
            [ 'a 429 with an invalid retryAfterSeconds', { status: 429, retryAfterSeconds: 1.5 }, null ],
            [ 'a 503 with a negative retryAfterSeconds', { status: 503, retryAfterSeconds: -1 }, null ],
        ];

        for (const [ label, data, expected ] of cases) {
            it(`passes the hint of ${ label } to ServiceUnavailableError`, () => {
                const engineError = new GitError('HttpError', 'HTTP error', { data: { ...data, url: 'https://example.com/r.git' } });
                const result = toKixxError(engineError);

                assertEqual('ServiceUnavailableError', result.name);
                assertEqual(expected, result.retryAfterSeconds);
                assertEqual(engineError, result.cause);
            });
        }

        it('adds no hint to other classes', () => {
            const result = toKixxError(new GitError('HttpError', 'HTTP 500', { data: { status: 500, retryAfterSeconds: 7 } }));

            assertEqual('OperationalError', result.name);
            assertEqual(undefined, result.retryAfterSeconds);
        });
    });

    describe('errors the engine throws', ({ it }) => {
        it('converts a GitError from reading a missing commit', async () => {
            const engineError = await catchAsyncError(() => readCommit(createMemoryObjectStore(), 'b'.repeat(40)));

            assertEqual('GitError', engineError?.name);
            assertEqual('NotFound', engineError.code);
            assertConverted(engineError, 'NotFoundError', 404, 'GitNotFound', 'readCommit');
        });

        it('converts a VfsError from reading a missing path', async () => {
            const vfs = createVirtualFileSystem(createFakeDurableObjectStorage(), { objects: createMemoryObjectStore() });
            const engineError = await catchAsyncError(() => vfs.readFile('/missing.txt'));

            assertEqual('VfsError', engineError?.name);
            assertConverted(engineError, 'NotFoundError', 404, 'VfsENOENT', 'readFile');
            assertEqual('/missing.txt', toKixxError(engineError).cause.path);
        });

        it('converts a VfsError from a bad glob pattern to a BadRequestError', async () => {
            const vfs = createVirtualFileSystem(createFakeDurableObjectStorage(), { objects: createMemoryObjectStore() });
            const engineError = await catchAsyncError(() => vfs.glob('['));

            assertEqual('VfsError', engineError?.name);
            assertConverted(engineError, 'BadRequestError', 400, 'VfsEINVAL', 'glob');
            assertEqual('bad-pattern', toKixxError(engineError).cause.data.reason);
            assertEqual('[', toKixxError(engineError).cause.data.pattern);
        });

        it('converts a diverged stop to a ConflictError carrying the engine\'s conflicts', () => {
            const conflicts = [ {
                path: '/src/main.js',
                baseOid: 'a'.repeat(40),
                baseMode: '100644',
                localOid: 'b'.repeat(40),
                localMode: '100644',
                remoteOid: 'c'.repeat(40),
                remoteMode: '100644',
            } ];
            const data = {
                reason: 'diverged',
                baseCommit: 'd'.repeat(40),
                localCommit: 'e'.repeat(40),
                remoteCommit: 'f'.repeat(40),
                conflicts,
            };
            const engineError = new GitError('Conflict', 'the remote changed paths the workspace also changed', { data });

            const result = toKixxError(engineError);

            assertEqual('ConflictError', result.name);
            assertEqual(engineError, result.cause);
            assertEqual(conflicts, result.cause.data.conflicts);
            assertEqual('diverged', result.cause.data.reason);
        });
    });

    describe('other values', ({ it }) => {
        it('returns anything that is not an engine error unchanged', () => {
            const values = [
                new TypeError('bad argument'),
                new NotFoundError('a Kixx error'),
                new Error('plain'),
                'a string',
                null,
                undefined,
                { name: 'Other', code: 'NotFound' },
            ];

            for (const value of values) {
                assert(toKixxError(value) === value, `expected ${ String(value?.name ?? value) } unchanged`);
            }
        });

        it('gives an unexpected AssertionError for a code it doesn\'t know', () => {
            for (const [ name, code, prefix ] of [ [ 'GitError', 'Brand New', 'Git' ], [ 'VfsError', 'EBRANDNEW', 'Vfs' ] ]) {
                const engineError = makeLookAlike(name, code, {});
                const result = toKixxError(engineError);

                assertEqual('AssertionError', result.name, name);
                assertEqual(false, result.expected, `${ name }: expected`);
                assertEqual(`${ prefix }${ code }`, result.code, `${ name }: code`);
                assertEqual(engineError, result.cause, `${ name }: cause`);
            }
        });

        it('leaves its argument unchanged', () => {
            const data = { reason: 'stale-onto', expected: 'a'.repeat(40), actual: 'b'.repeat(40) };
            const engineError = new GitError('InvalidArgument', 'stale', { data });
            const before = JSON.stringify({ ...engineError, message: engineError.message });

            toKixxError(engineError);

            assertEqual(before, JSON.stringify({ ...engineError, message: engineError.message }));
            assertEqual('GitError', engineError.name);
        });
    });

    // A new engine code fails here until someone decides its class.
    describe('drift guard', ({ it }) => {
        it('has a class for every GitError code the engine constructs', async () => {
            const codes = new Set();
            for (const file of await listEngineFiles()) {
                const source = await fsp.readFile(file, 'utf8');
                for (const match of source.matchAll(/new GitError\('([A-Za-z]+)'/g)) {
                    codes.add(match[1]);
                }
            }

            assert(codes.size >= 10, `expected the ten GitError codes, found ${ Array.from(codes).join(',') }`);
            const unmapped = Array.from(codes).filter((code) => toKixxError(makeLookAlike('GitError', code, {})).name === 'AssertionError');
            assertEqual('', unmapped.sort().join(','));
        });

        it('has a class for every VfsError code in vfs/errors.js', async () => {
            const source = await fsp.readFile(path.join(LIB_DIRECTORY, 'vfs', 'errors.js'), 'utf8');
            const block = source.slice(source.indexOf('const DESCRIPTIONS = {'), source.indexOf('};', source.indexOf('const DESCRIPTIONS = {')));
            const codes = Array.from(block.matchAll(/^\s+([A-Z]+):/gm), (match) => match[1]);

            assertEqual(9, codes.length, `codes found: ${ codes.join(',') }`);
            const unmapped = codes.filter((code) => toKixxError(makeLookAlike('VfsError', code, {})).name === 'AssertionError');
            assertEqual('', unmapped.join(','));
        });
    });
});
