import { describe } from 'kixx-test';
import { assert, assertEqual } from 'kixx-assert';
import {
    canonicalizePath,
    validateName,
    isGitDirectoryName,
    MAX_NAME_BYTES,
    MAX_PATH_BYTES,
} from '../../../../../plugins/studio/lib/vfs/paths.js';


function catchError(fn) {
    try {
        fn();
    } catch (error) {
        return error;
    }
    return null;
}

function assertInvalid(reason, fn, path) {
    const caught = catchError(fn);

    assert(caught, `expected EINVAL ${ reason }`);
    assertEqual('VfsError', caught.name);
    assertEqual('EINVAL', caught.code);
    assertEqual(reason, caught.data.reason);
    if (path !== undefined) {
        assertEqual(path, caught.path);
    }
}

// 'é' is 2 UTF-8 bytes and 1 UTF-16 unit; U+1F600 is 4 bytes and 2 units.
function makeName(bytes) {
    const emoji = '\u{1F600}';
    const count = Math.floor(bytes / 4);
    return emoji.repeat(count) + '\u00E9'.repeat((bytes - (count * 4)) / 2);
}


describe('vfs/paths', ({ describe }) => {

    describe('canonicalizePath', ({ it }) => {

        it('returns the root for /', () => {
            const result = canonicalizePath('/');

            assertEqual('/', result.path);
            assertEqual(0, result.segments.length);
        });

        it('drops . segments, empty segments and a trailing slash', () => {
            const result = canonicalizePath('//a/./b//c/');

            assertEqual('/a/b/c', result.path);
            assertEqual('a,b,c', result.segments.join(','));
        });

        it('applies .. lexically within the path', () => {
            assertEqual('/a/c', canonicalizePath('/a/b/../c').path);
            assertEqual('/', canonicalizePath('/a/..').path);
        });

        it('rejects .. above the root', () => {
            assertInvalid('above-root', () => canonicalizePath('/..'), '/..');
            assertInvalid('above-root', () => canonicalizePath('/a/../../b'), '/a/../../b');
        });

        it('rejects relative paths', () => {
            assertInvalid('not-absolute', () => canonicalizePath('a/b'), 'a/b');
            assertInvalid('not-absolute', () => canonicalizePath(''), '');
            assertInvalid('not-absolute', () => canonicalizePath('./a'));
        });

        it('rejects NUL', () => {
            assertInvalid('nul', () => canonicalizePath('/a\0b'));
        });

        it('rejects lone high and low surrogates and accepts a valid pair', () => {
            assertInvalid('lone-surrogate', () => canonicalizePath('/x\uD800y'));
            assertInvalid('lone-surrogate', () => canonicalizePath('/x\uDC00y'));
            assertInvalid('lone-surrogate', () => canonicalizePath('/x\uD800'));

            assertEqual('/x\uD83D\uDE00y', canonicalizePath('/x\uD83D\uDE00y').path);
        });

        it('rejects a .git segment', () => {
            assertInvalid('git-directory', () => canonicalizePath('/a/.git/config'));
            assertInvalid('git-directory', () => canonicalizePath('/.GIT'));
        });

        it('records the syscall on errors', () => {
            const caught = catchError(() => canonicalizePath('a', 'stat'));

            assertEqual('stat', caught.syscall);
        });

        it('keeps names exactly: case, backslashes and Unicode spelling', () => {
            assertEqual('/A/a', canonicalizePath('/A/a').path);
            assertEqual('/a\\b', canonicalizePath('/a\\b').path);
            assertEqual('/CON/aux', canonicalizePath('/CON/aux').path);

            const nfc = canonicalizePath('/\u00E9').path;
            const nfd = canonicalizePath('/e\u0301').path;
            assert(nfc !== nfd);
        });

        it('accepts a name of exactly 255 UTF-8 bytes and rejects 256', () => {
            const name255 = makeName(MAX_NAME_BYTES);
            const name256 = makeName(MAX_NAME_BYTES + 1);

            assert(name255.length < MAX_NAME_BYTES, 'name uses multi-byte characters');
            assertEqual(`/${ name255 }`, canonicalizePath(`/${ name255 }`).path);
            assertInvalid('name-too-long', () => canonicalizePath(`/${ name256 }`));
        });

        it('accepts a path of exactly 4,096 UTF-8 bytes and rejects 4,097', () => {
            // 16 segments of 255 bytes plus 16 slashes is 4,096 bytes.
            const segments = [];
            for (let i = 0; i < 16; i += 1) {
                segments.push(makeName(254) + String.fromCharCode(97 + i));
            }
            const path4096 = `/${ segments.join('/') }`;

            assertEqual(MAX_PATH_BYTES, new TextEncoder().encode(path4096).length);
            assert(path4096.length < MAX_PATH_BYTES, 'path uses multi-byte characters');
            assertEqual(path4096, canonicalizePath(path4096).path);

            // Every segment stays within the name limit: 15 of 255 bytes,
            // one of 254, and one of 1, plus 17 slashes.
            const path4097 = `/${ segments.slice(0, 15).join('/') }/${ makeName(254) }/z`;

            assertEqual(MAX_PATH_BYTES + 1, new TextEncoder().encode(path4097).length);
            assertInvalid('path-too-long', () => canonicalizePath(path4097));
        });

        it('throws TypeError for a non-string path', () => {
            for (const value of [ undefined, null, 1, [ '/' ] ]) {
                const caught = catchError(() => canonicalizePath(value));
                assertEqual('TypeError', caught.name);
            }
        });
    });

    describe('validateName', ({ it }) => {

        it('accepts ordinary names', () => {
            for (const name of [ 'a', 'README.md', '.gitignore', 'git', '\u00E9', '\u{1F600}' ]) {
                validateName(name);
            }
        });

        it('rejects each invalid kind of name with its reason', () => {
            assertInvalid('empty-name', () => validateName(''), '');
            assertInvalid('dot-name', () => validateName('.'));
            assertInvalid('dot-name', () => validateName('..'));
            assertInvalid('slash', () => validateName('a/b'), 'a/b');
            assertInvalid('nul', () => validateName('a\0'));
            assertInvalid('lone-surrogate', () => validateName('\uD800'));
            assertInvalid('name-too-long', () => validateName('a'.repeat(256)));
            assertInvalid('git-directory', () => validateName('.git'));
        });

        it('throws TypeError for a non-string name', () => {
            assertEqual('TypeError', catchError(() => validateName(null)).name);
        });
    });

    describe('isGitDirectoryName', ({ it }) => {

        it('allows names git fsck allows', () => {
            for (const name of [ '.gitignore', '.github', '.git2', 'git', 'git~2', 'x.git' ]) {
                assertEqual(false, isGitDirectoryName(name), name);
            }
        });

        it('rejects every name git fsck treats as .git', () => {
            const names = [
                '.git',
                '.GIT',
                'git~1',
                'GIT~1',
                '.git.',
                '.git ',
                '.git. .',
                '.git::$INDEX_ALLOCATION',
                '.git\\x',
                '.g\u200Cit',
                '\uFEFF.git',
            ];

            for (const name of names) {
                assertEqual(true, isGitDirectoryName(name), JSON.stringify(name));
            }
        });

        it('folds ASCII case only', () => {
            // U+0130 lowercases to 'i' plus a combining dot outside ASCII.
            assertEqual(false, isGitDirectoryName('.g\u0130t'));
        });
    });
});
