import { Buffer } from 'node:buffer';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { describe } from 'kixx-test';
import { assert, assertEqual } from 'kixx-assert';
import { createIgnoreMatcher } from '../../../../../plugins/studio/lib/workspace/ignore.js';
import { makeScratchDirectory, runGit } from '../../helpers/git-fixtures.js';


const E_ACUTE = String.fromCodePoint(0xE9);

// Every D13 rule, across three nested .gitignore files.
const IGNORE_FILES = {
    '': [
        '# a comment line',
        '',
        '*.log',
        '!keep.log',
        'build/',
        '/root-only.txt',
        'docs/*.tmp',
        '**/cache',
        'logs/**',
        'a/**/z.txt',
        '**foo',
        '\\#hash.txt',
        '\\!bang.txt',
        'trail-space.txt   ',
        'escaped-space\\ ',
        'x[0-9].dat',
        'y[!a-c].dat',
        'z[^a-c].dat',
        'w[]x].dat',
        '?.one',
        'excluded-dir/',
        '!excluded-dir/reinclude.txt',
        'mid/dir/',
        'crlf.txt\r',
        '/**/anywhere.md',
        '',
    ].join('\n'),
    'sub': [
        '!*.log',
        '*.txt',
        '!important.txt',
        '/anchored.md',
        'nested/',
        'deep/**/x',
        '',
    ].join('\n'),
    'sub/deeper': [
        '*.md',
        '!/readme.md',
        '',
    ].join('\n'),
};

// Paths ending in `/` are directories.
const CORPUS = [
    'app.log',
    'keep.log',
    `${ E_ACUTE }.log`,
    'sub/app.log',
    'sub/deeper/app.log',
    'build/',
    'build/out.js',
    'src/build/',
    'src/build/x',
    'other/build',
    'root-only.txt',
    'src/root-only.txt',
    'docs/a.tmp',
    'docs/sub/a.tmp',
    'other/docs/a.tmp',
    'cache/',
    'src/cache/',
    'src/cache/f',
    'cachex',
    'logs/',
    'logs/a',
    'logs/b/c',
    'a/z.txt',
    'a/b/z.txt',
    'a/b/c/z.txt',
    'b/a/z.txt',
    'myfoo',
    'foo',
    'foox',
    'dir/barfoo',
    '#hash.txt',
    '!bang.txt',
    'trail-space.txt',
    'escaped-space ',
    'escaped-space',
    'x1.dat',
    'xa.dat',
    'yd.dat',
    'ya.dat',
    'zd.dat',
    'zb.dat',
    'w].dat',
    'wx.dat',
    'wy.dat',
    'a.one',
    'ab.one',
    'excluded-dir/',
    'excluded-dir/reinclude.txt',
    'excluded-dir/other.txt',
    'mid/',
    'mid/dir/',
    'mid/dir/f',
    'x/mid/dir/',
    'crlf.txt',
    'anywhere.md',
    'q/r/anywhere.md',
    'sub/notes.txt',
    'sub/important.txt',
    'sub/x/important.txt',
    'sub/deeper/notes.txt',
    'sub/root-only.txt',
    'sub/anchored.md',
    'sub/x/anchored.md',
    'sub/nested/',
    'sub/nested/f',
    'sub/x/nested/',
    'sub/deep/x',
    'sub/deep/a/b/x',
    'sub/deeper/readme.md',
    'sub/deeper/other.md',
    'sub/deeper/y/readme.md',
    'root.txt',
    'plain',
    '.gitignore',
    'sub/.gitignore',
];

function catchError(fn) {
    try {
        fn();
    } catch (error) {
        return error;
    }
    return null;
}

async function buildWorkTree(root) {
    await runGit([ 'init', '-q', root ]);

    for (const entry of CORPUS) {
        const isDirectory = entry.endsWith('/');
        const absolutePath = path.join(root, entry);

        if (isDirectory) {
            await fsp.mkdir(absolutePath, { recursive: true });
        } else if (!entry.endsWith('.gitignore')) {
            await fsp.mkdir(path.dirname(absolutePath), { recursive: true });
            await fsp.writeFile(absolutePath, 'x\n');
        }
    }

    for (const [ directory, text ] of Object.entries(IGNORE_FILES)) {
        await fsp.mkdir(path.join(root, directory), { recursive: true });
        await fsp.writeFile(path.join(root, directory, '.gitignore'), text);
    }
}

async function listGitIgnored(root) {
    const paths = CORPUS.map((entry) => entry.replace(/\/$/, ''));
    const { stdout } = await runGit([ 'check-ignore', '--no-index', '--stdin', '-z' ], {
        cwd: root,
        input: `${ paths.join('\0') }\0`,
    });

    return new Set(Buffer.from(stdout).toString('utf8').split('\0').filter((entry) => entry !== ''));
}

function makeMatcher() {
    const matcher = createIgnoreMatcher();
    for (const [ directory, text ] of Object.entries(IGNORE_FILES)) {
        matcher.addIgnoreFile(directory === '' ? '/' : `/${ directory }`, text);
    }
    return matcher;
}


describe('workspace/ignore', ({ before, after, it }) => {
    let scratch;

    before(async () => {
        scratch = await makeScratchDirectory('ws-ignore-');
    });

    after(async () => {
        await fsp.rm(scratch, { recursive: true, force: true });
    });

    it('agrees with git check-ignore on every corpus path', async () => {
        const root = path.join(scratch, 'tree');
        await buildWorkTree(root);
        const gitIgnored = await listGitIgnored(root);
        const matcher = makeMatcher();
        const mismatches = [];

        for (const entry of CORPUS) {
            const isDirectory = entry.endsWith('/');
            const gitPath = entry.replace(/\/$/, '');
            const expected = gitIgnored.has(gitPath);
            const actual = matcher.isIgnored(`/${ gitPath }`, isDirectory);

            if (expected !== actual) {
                mismatches.push(`${ JSON.stringify(entry) } git=${ expected } ours=${ actual }`);
            }
        }

        assertEqual('', mismatches.join('\n'));

        // The corpus exercises both outcomes broadly.
        assert(CORPUS.length >= 60, `corpus has ${ CORPUS.length } paths`);
        assert(gitIgnored.size >= 25, `git ignored ${ gitIgnored.size } paths`);
        assert(CORPUS.length - gitIgnored.size >= 25, 'expected at least 25 paths not ignored');
    }, { timeout: 10000 });

    it('applies a replaced ignore file', () => {
        const matcher = createIgnoreMatcher();
        matcher.addIgnoreFile('/', 'dir/\n');
        assertEqual(true, matcher.isIgnored('/dir/a.txt', false));

        matcher.addIgnoreFile('/', '*.md\n');
        assertEqual(false, matcher.isIgnored('/dir/a.txt', false));
        assertEqual(true, matcher.isIgnored('/dir/a.md', false));
    });

    it('never ignores the root, and ignores nothing without ignore files', () => {
        const matcher = createIgnoreMatcher();
        assertEqual(false, matcher.isIgnored('/', true));
        assertEqual(false, matcher.isIgnored('/a/b.log', false));

        matcher.addIgnoreFile('/', '*\n');
        assertEqual(false, matcher.isIgnored('/', true));
        assertEqual(true, matcher.isIgnored('/a', false));
    });

    it('never matches a pattern with an unterminated class or a trailing backslash', () => {
        const matcher = createIgnoreMatcher();
        matcher.addIgnoreFile('/', 'a[bc\nd\\\n');

        assertEqual(false, matcher.isIgnored('/a[bc', false));
        assertEqual(false, matcher.isIgnored('/ab', false));
        assertEqual(false, matcher.isIgnored('/d', false));
        assertEqual(false, matcher.isIgnored('/d\\', false));
    });

    it('matches a many-wildcard pattern without backtracking', () => {
        const matcher = createIgnoreMatcher();
        matcher.addIgnoreFile('/', `${ '*a'.repeat(20) }*b\n`);
        const name = 'a'.repeat(200);

        const start = Date.now();
        assertEqual(false, matcher.isIgnored(`/dir/${ name }`, false));
        assertEqual(true, matcher.isIgnored(`/dir/${ name }b`, false));
        const elapsed = Date.now() - start;
        assert(elapsed < 1000, `took ${ elapsed } ms`);
    });

    it('throws TypeError for non-canonical paths and non-string text', () => {
        const matcher = createIgnoreMatcher();

        assertEqual('TypeError', catchError(() => matcher.addIgnoreFile('dir', '')).name);
        assertEqual('TypeError', catchError(() => matcher.addIgnoreFile('/', null)).name);
        assertEqual('TypeError', catchError(() => matcher.isIgnored('a/b', false)).name);
    });
});
