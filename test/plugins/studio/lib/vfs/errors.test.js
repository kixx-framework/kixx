import { describe } from 'kixx-test';
import { assert, assertEqual } from 'kixx-assert';
import { VfsError } from '../../../../../plugins/studio/lib/vfs/errors.js';


describe('vfs/errors VfsError', ({ it }) => {

    it('exposes name, code, syscall, path, data and cause', () => {
        const cause = new Error('underlying');
        const error = new VfsError('ENOENT', {
            syscall: 'readFile',
            path: '/a/b',
            data: { reason: 'example' },
            cause,
        });

        assertEqual('VfsError', error.name);
        assertEqual('ENOENT', error.code);
        assertEqual('readFile', error.syscall);
        assertEqual('/a/b', error.path);
        assertEqual(undefined, error.dest);
        assertEqual('example', error.data.reason);
        assertEqual(cause, error.cause);
        assert(typeof error.stack === 'string');
    });

    it('formats the message as code, description, syscall and path', () => {
        const error = new VfsError('EISDIR', { syscall: 'writeFile', path: '/dir' });

        assertEqual('EISDIR: illegal operation on a directory, writeFile \'/dir\'', error.message);
    });

    it('appends the destination for rename', () => {
        const error = new VfsError('ENOTEMPTY', { syscall: 'rename', path: '/a', dest: '/b' });

        assertEqual('/b', error.dest);
        assertEqual('ENOTEMPTY: directory not empty, rename \'/a\' -> \'/b\'', error.message);
    });

    it('describes every documented code', () => {
        const codes = [ 'ENOENT', 'EEXIST', 'ENOTDIR', 'EISDIR', 'ENOTEMPTY', 'EINVAL', 'EFBIG', 'EIO', 'ENOTSUP' ];

        for (const code of codes) {
            const error = new VfsError(code, { syscall: 'stat', path: '/' });
            assert(!error.message.startsWith(`${ code }: error`), code);
        }
    });

    it('defaults data to an empty object, has no cause, and omits a missing path', () => {
        const error = new VfsError('ENOTSUP', { syscall: 'open' });

        assertEqual(0, Object.keys(error.data).length);
        assertEqual(false, 'cause' in error);
        assertEqual('ENOTSUP: operation not supported, open', error.message);
    });
});
