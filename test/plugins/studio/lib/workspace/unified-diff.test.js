import { Buffer } from 'node:buffer';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { describe } from 'kixx-test';
import { assert, assertEqual } from 'kixx-assert';
import { MAX_DIFF_BYTES, formatUnifiedDiff } from '../../../../../plugins/studio/lib/workspace/unified-diff.js';
import { makeScratchDirectory, runGit } from '../../helpers/git-fixtures.js';


const textEncoder = new TextEncoder();

// Lines start with a digit, so git's default function-name rule (a line
// starting with a letter, `_` or `$`) never adds hunk-header context, which
// this module does not emit. A transform returning null drops the line.
function numberedLines(count, transform) {
    const lines = [];
    for (let i = 1; i <= count; i += 1) {
        const line = `${ String(i).padStart(3, '0') } line ${ i }`;
        const result = transform ? transform(line, i) : line;
        if (result !== null) {
            lines.push(result);
        }
    }
    return `${ lines.join('\n') }\n`;
}

function toBytes(content) {
    return typeof content === 'string' ? textEncoder.encode(content) : content;
}

function toText(bytes) {
    return Buffer.from(bytes).toString('utf8');
}

function createRandom(seed) {
    let state = seed >>> 0;
    return (limit) => {
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
        return state % limit;
    };
}

function catchError(fn) {
    try {
        fn();
    } catch (error) {
        return error;
    }
    return null;
}


describe('workspace/unified-diff', ({ before, after, it }) => {
    let scratch;
    let gitDir;

    before(async () => {
        scratch = await makeScratchDirectory('ws-diff-');
        gitDir = path.join(scratch, 'objects.git');
        await runGit([ 'init', '-q', '--bare', gitDir ]);
    });

    after(async () => {
        await fsp.rm(scratch, { recursive: true, force: true });
    });

    async function hashBlob(bytes) {
        const { stdout } = await runGit([ '--git-dir', gitDir, 'hash-object', '-w', '--stdin' ], { input: bytes });
        return toText(stdout).trim();
    }

    async function makeTree(filePath, side) {
        if (side === null) {
            return toText((await runGit([ '--git-dir', gitDir, 'mktree' ], { input: '' })).stdout).trim();
        }
        const oid = await hashBlob(side.bytes);
        const { stdout } = await runGit([ '--git-dir', gitDir, 'mktree' ], { input: `${ side.mode } blob ${ oid }\t${ filePath }\n` });
        return toText(stdout).trim();
    }

    // `old`/`new`: `{ content, mode }` or null. Returns git's and our output.
    async function diffBoth(filePath, oldSide, newSide) {
        const sides = [ oldSide, newSide ].map((side) => (side === null ? null : { bytes: toBytes(side.content), mode: side.mode ?? '100644' }));
        const [ oldTree, newTree ] = [ await makeTree(filePath, sides[0]), await makeTree(filePath, sides[1]) ];
        const { stdout } = await runGit([ '--git-dir', gitDir, 'diff', '--no-color', '--no-renames', oldTree, newTree ]);

        const ours = formatUnifiedDiff({
            path: filePath,
            oldBytes: sides[0]?.bytes ?? null,
            newBytes: sides[1]?.bytes ?? null,
            oldOid: sides[0] ? await hashBlob(sides[0].bytes) : null,
            newOid: sides[1] ? await hashBlob(sides[1].bytes) : null,
            oldMode: sides[0]?.mode ?? null,
            newMode: sides[1]?.mode ?? null,
        });

        return { git: toText(stdout), ours };
    }

    const EXACT_CASES = {
        'an added file': [ null, { content: '001 a\n002 b\n' } ],
        'a deleted file': [ { content: '001 a\n002 b\n003 c\n' }, null ],
        'a modified file with two hunks': [
            { content: numberedLines(40) },
            { content: numberedLines(40, (line, i) => (i === 30 ? null : ({ 5: '005 changed' }[i] ?? line))) },
        ],
        'a mode-only change': [ { content: '001 a\n' }, { content: '001 a\n', mode: '100755' } ],
        'a mode and content change': [ { content: '001 a\n', mode: '100755' }, { content: '001 b\n' } ],
        'an added executable file': [ null, { content: '001 run\n', mode: '100755' } ],
        'a missing final newline on the old side': [ { content: '001 a\n002 b' }, { content: '001 a\n002 b\n' } ],
        'a missing final newline on the new side': [ { content: '001 a\n002 b\n' }, { content: '001 a\n002 c' } ],
        'a missing final newline on both sides': [ { content: '001 a\n002 b' }, { content: '001 x\n002 b' } ],
        'an added empty file': [ null, { content: '' } ],
        'a deleted empty file': [ { content: '' }, null ],
        'an empty file gaining content': [ { content: '' }, { content: '001 a\n' } ],
        'a file emptied': [ { content: '001 a\n002 b\n' }, { content: '' } ],
        'a single-line change in a long file': [
            { content: numberedLines(500) },
            { content: numberedLines(500, (line, i) => (i === 250 ? '250 changed' : line)) },
        ],
        'changes six lines apart merged into one hunk': [
            { content: numberedLines(30) },
            { content: numberedLines(30, (line, i) => (i === 10 || i === 17 ? `${ line } x` : line)) },
        ],
        'changes seven lines apart in two hunks': [
            { content: numberedLines(30) },
            { content: numberedLines(30, (line, i) => (i === 10 || i === 18 ? `${ line } x` : line)) },
        ],
        'a binary (NUL) modification': [ { content: new Uint8Array([ 1, 0, 2 ]) }, { content: new Uint8Array([ 1, 0, 3 ]) } ],
        'a binary (NUL) addition': [ null, { content: new Uint8Array([ 0, 1, 2 ]) } ],
        'text becoming binary': [ { content: '001 a\n' }, { content: new Uint8Array([ 0x30, 0, 0x0a ]) } ],
    };

    for (const [ name, [ oldSide, newSide ] ] of Object.entries(EXACT_CASES)) {
        it(`matches git diff exactly for ${ name }`, async () => {
            const { git, ours } = await diffBoth('file.txt', oldSide, newSide);
            assert(git.startsWith('diff --git a/file.txt b/file.txt\n'), git);
            assertEqual(git, ours);
        }, { timeout: 10000 });
    }

    it('returns an empty string when nothing changed', () => {
        const bytes = textEncoder.encode('same\n');
        const oid = 'a'.repeat(40);

        assertEqual('', formatUnifiedDiff({ path: 'a', oldBytes: bytes, newBytes: bytes, oldOid: oid, newOid: oid, oldMode: '100644', newMode: '100644' }));
    });

    it('reports a side over 1 MiB as binary', () => {
        const big = new Uint8Array(MAX_DIFF_BYTES + 1).fill(0x61);
        const small = textEncoder.encode('a\n');

        const modified = formatUnifiedDiff({
            path: 'big.txt',
            oldBytes: small,
            newBytes: big,
            oldOid: '1'.repeat(40),
            newOid: '2'.repeat(40),
            oldMode: '100644',
            newMode: '100644',
        });
        assertEqual([
            'diff --git a/big.txt b/big.txt',
            'index 1111111..2222222 100644',
            'Binary files a/big.txt and b/big.txt differ',
            '',
        ].join('\n'), modified);

        const deleted = formatUnifiedDiff({ path: 'big.txt', oldBytes: big, oldOid: '2'.repeat(40), oldMode: '100644' });
        assertEqual([
            'diff --git a/big.txt b/big.txt',
            'deleted file mode 100644',
            'index 2222222..0000000',
            'Binary files a/big.txt and /dev/null differ',
            '',
        ].join('\n'), deleted);
    });

    it('produces patches git apply reproduces for 200 seeded random edits', async () => {
        const workDir = path.join(scratch, 'apply');
        await runGit([ 'init', '-q', workDir ]);

        const random = createRandom(20261026);
        const vocabulary = Array.from({ length: 12 }, (_, i) => `word ${ i }`);
        const pickLine = () => vocabulary[random(vocabulary.length)];
        const cases = [];
        let patch = '';

        for (let i = 0; i < 200; i += 1) {
            const oldLines = Array.from({ length: random(30) }, pickLine);
            const newLines = [];
            for (const line of oldLines) {
                const action = random(10);
                if (action === 0) {
                    continue;
                }
                if (action === 1) {
                    newLines.push(pickLine());
                } else if (action === 2) {
                    newLines.push(line, pickLine());
                } else {
                    newLines.push(line);
                }
            }
            if (random(5) === 0) {
                newLines.push(pickLine());
            }

            const toContent = (lines) => (lines.length === 0 ? '' : lines.join('\n') + (random(4) === 0 ? '' : '\n'));
            const filePath = `case-${ String(i).padStart(3, '0') }.txt`;
            const kind = random(20);
            const oldContent = kind === 0 ? null : toContent(oldLines);
            const newContent = kind === 1 ? null : toContent(newLines);
            cases.push({ filePath, newContent });

            if (oldContent !== null) {
                await fsp.writeFile(path.join(workDir, filePath), oldContent);
            }

            const oldBytes = oldContent === null ? null : textEncoder.encode(oldContent);
            const newBytes = newContent === null ? null : textEncoder.encode(newContent);
            patch += formatUnifiedDiff({
                path: filePath,
                oldBytes,
                newBytes,
                oldOid: oldBytes === null ? null : await hashBlob(oldBytes),
                newOid: newBytes === null ? null : await hashBlob(newBytes),
                oldMode: oldBytes === null ? null : '100644',
                newMode: newBytes === null ? null : '100644',
            });
        }

        await runGit([ 'apply', '-' ], { cwd: workDir, input: patch });

        for (const { filePath, newContent } of cases) {
            const absolutePath = path.join(workDir, filePath);
            if (newContent === null) {
                const exists = await fsp.access(absolutePath).then(() => true, () => false);
                assertEqual(false, exists, filePath);
            } else {
                assertEqual(newContent, await fsp.readFile(absolutePath, 'utf8'), filePath);
            }
        }
    }, { timeout: 60000 });

    it('falls back to one replacement above the edit-distance limit, and the patch still applies', async () => {
        const workDir = path.join(scratch, 'fallback');
        await runGit([ 'init', '-q', workDir ]);

        // Every other line replaced: a minimal diff has distance 3,000,
        // over the 2,000 limit.
        const oldContent = numberedLines(3000);
        const newContent = numberedLines(3000, (line, i) => (i % 2 === 0 ? `${ line } changed` : line));
        const oldBytes = textEncoder.encode(oldContent);
        const newBytes = textEncoder.encode(newContent);
        await fsp.writeFile(path.join(workDir, 'big.txt'), oldContent);

        const patch = formatUnifiedDiff({
            path: 'big.txt',
            oldBytes,
            newBytes,
            oldOid: await hashBlob(oldBytes),
            newOid: await hashBlob(newBytes),
            oldMode: '100644',
            newMode: '100644',
        });

        const patchLines = patch.split('\n');
        assertEqual(1, patchLines.filter((line) => line.startsWith('@@')).length);
        assertEqual(2999, patchLines.filter((line) => line.startsWith('-') && !line.startsWith('---')).length);

        await runGit([ 'apply', '-' ], { cwd: workDir, input: patch });
        assertEqual(newContent, await fsp.readFile(path.join(workDir, 'big.txt'), 'utf8'));
    }, { timeout: 20000 });

    it('throws TypeError for bad arguments', () => {
        const bytes = textEncoder.encode('a\n');
        const oid = 'a'.repeat(40);

        for (const options of [
            undefined,
            { path: '', newBytes: bytes, newOid: oid, newMode: '100644' },
            { path: '/abs', newBytes: bytes, newOid: oid, newMode: '100644' },
            { path: 'a' },
            { path: 'a', newBytes: bytes, newMode: '100644' },
            { path: 'a', newBytes: bytes, newOid: oid },
            { path: 'a', newBytes: 'text', newOid: oid, newMode: '100644' },
        ]) {
            const caught = catchError(() => formatUnifiedDiff(options));
            assert(caught, `expected a TypeError for ${ JSON.stringify(options) }`);
            assertEqual('TypeError', caught.name);
        }
    });
});
