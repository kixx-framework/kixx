/**
 * Git-style unified diffs of one file, from an in-house Myers line diff.
 *
 * The output is what `git diff` prints for one path: the `diff --git`
 * header, mode lines, the `index` line, then either the `Binary files ...
 * differ` line or `---`/`+++` and hunks with 3 lines of context. Hunk
 * headers carry no function-name context, and for ambiguous inputs the hunks
 * may differ from git's; `git apply` reproduces the new content either way.
 * @module workspace/unified-diff
 */


/**
 * Files larger than this, on either side, are reported as binary instead of
 * diffed.
 * @type {number}
 */
export const MAX_DIFF_BYTES = 1024 * 1024;

const CONTEXT_LINES = 3;

// Above this edit distance the diff falls back to replacing the whole
// changed middle: valid, not minimal, and bounded in time and memory.
const MAX_EDIT_DISTANCE = 2000;

// git's buffer_is_binary: a NUL in the first 8,000 bytes.
const BINARY_PROBE_BYTES = 8000;

const MISSING_OID = '0000000';

const textDecoder = new TextDecoder('utf-8', { ignoreBOM: true });


/**
 * Formats the change of one file. A missing side (an added or deleted file)
 * is `null`. Identical oids skip the content diff, so a mode-only change
 * prints only its mode lines.
 * @param {Object} options
 * @param {string} options.path - The git path, without a leading `/`
 * @param {Uint8Array|null} options.oldBytes
 * @param {Uint8Array|null} options.newBytes
 * @param {string|null} options.oldOid - Required when `oldBytes` is given
 * @param {string|null} options.newOid - Required when `newBytes` is given
 * @param {string|null} options.oldMode - `'100644'` or `'100755'`; required
 *   when `oldBytes` is given
 * @param {string|null} options.newMode - Required when `newBytes` is given
 * @returns {string} The patch text, ending in a newline, or `''` when
 *   nothing changed
 * @throws {TypeError} For a missing path, both sides missing, or a present
 *   side without its oid and mode
 */
export function formatUnifiedDiff(options) {
    const {
        path,
        oldBytes = null,
        newBytes = null,
        oldOid = null,
        newOid = null,
        oldMode = null,
        newMode = null,
    } = options ?? {};

    assertSide('old', oldBytes, oldOid, oldMode);
    assertSide('new', newBytes, newOid, newMode);
    if (typeof path !== 'string' || path === '' || path.startsWith('/')) {
        throw new TypeError('path must be a git path');
    }
    if (oldBytes === null && newBytes === null) {
        throw new TypeError('at least one side must be present');
    }

    const isSameContent = oldBytes !== null && newBytes !== null && oldOid === newOid;
    if (isSameContent && oldMode === newMode) {
        return '';
    }

    const lines = [ `diff --git a/${ path } b/${ path }` ];

    if (oldBytes === null) {
        lines.push(`new file mode ${ newMode }`);
    } else if (newBytes === null) {
        lines.push(`deleted file mode ${ oldMode }`);
    } else if (oldMode !== newMode) {
        lines.push(`old mode ${ oldMode }`, `new mode ${ newMode }`);
    }

    if (isSameContent) {
        return `${ lines.join('\n') }\n`;
    }

    const oldAbbrev = oldOid === null ? MISSING_OID : oldOid.slice(0, 7);
    const newAbbrev = newOid === null ? MISSING_OID : newOid.slice(0, 7);
    const modeSuffix = oldBytes !== null && newBytes !== null && oldMode === newMode ? ` ${ oldMode }` : '';
    lines.push(`index ${ oldAbbrev }..${ newAbbrev }${ modeSuffix }`);

    const oldName = oldBytes === null ? '/dev/null' : `a/${ path }`;
    const newName = newBytes === null ? '/dev/null' : `b/${ path }`;

    if (isBinary(oldBytes) || isBinary(newBytes)) {
        lines.push(`Binary files ${ oldName } and ${ newName } differ`);
        return `${ lines.join('\n') }\n`;
    }

    const hunks = formatHunks(splitLines(oldBytes), splitLines(newBytes));

    // An empty file added or deleted has no hunks, and git then prints no
    // ---/+++ lines either.
    if (hunks === '') {
        return `${ lines.join('\n') }\n`;
    }

    lines.push(`--- ${ oldName }`, `+++ ${ newName }`);
    return `${ lines.join('\n') }\n${ hunks }`;
}


function assertSide(label, bytes, oid, mode) {
    if (bytes === null) {
        return;
    }
    if (!(bytes instanceof Uint8Array)) {
        throw new TypeError(`${ label }Bytes must be a Uint8Array or null`);
    }
    if (typeof oid !== 'string' || oid.length < 7) {
        throw new TypeError(`${ label }Oid is required with ${ label }Bytes`);
    }
    if (typeof mode !== 'string') {
        throw new TypeError(`${ label }Mode is required with ${ label }Bytes`);
    }
}

function isBinary(bytes) {
    if (bytes === null) {
        return false;
    }
    if (bytes.length > MAX_DIFF_BYTES) {
        return true;
    }
    return bytes.subarray(0, BINARY_PROBE_BYTES).includes(0);
}

// Lines keep their newline in the comparison key, so a last line without
// one differs from the same text with one, as in git.
function splitLines(bytes) {
    if (bytes === null || bytes.length === 0) {
        return [];
    }

    const parts = textDecoder.decode(bytes).split('\n');
    const hasFinalNewline = parts.at(-1) === '';
    if (hasFinalNewline) {
        parts.pop();
    }

    return parts.map((text, index) => {
        const hasNewline = index < parts.length - 1 || hasFinalNewline;
        return { text, hasNewline, key: hasNewline ? `${ text }\n` : text };
    });
}

function formatHunks(oldLines, newLines) {
    const ops = diffLines(oldLines, newLines);

    // Group changes whose gap of unchanged lines is at most twice the
    // context, as git does.
    const groups = [];
    for (let i = 0; i < ops.length; i += 1) {
        if (ops[i].type === 'equal') {
            continue;
        }

        const last = groups.at(-1);
        if (last !== undefined && i - last.end - 1 <= 2 * CONTEXT_LINES) {
            last.end = i;
        } else {
            groups.push({ start: i, end: i });
        }
    }

    let output = '';
    for (const group of groups) {
        const start = Math.max(0, group.start - CONTEXT_LINES);
        const end = Math.min(ops.length - 1, group.end + CONTEXT_LINES);
        output += formatHunk(ops, start, end);
    }

    return output;
}

function formatHunk(ops, start, end) {
    const first = ops[start];
    let oldCount = 0;
    let newCount = 0;
    let body = '';

    for (let i = start; i <= end; i += 1) {
        const op = ops[i];
        let prefix = ' ';

        if (op.type === 'delete') {
            prefix = '-';
            oldCount += 1;
        } else if (op.type === 'insert') {
            prefix = '+';
            newCount += 1;
        } else {
            oldCount += 1;
            newCount += 1;
        }

        body += `${ prefix }${ op.line.text }\n`;
        if (!op.line.hasNewline) {
            body += '\\ No newline at end of file\n';
        }
    }

    // `oldBefore`/`newBefore` count the lines before the hunk; an empty side
    // starts at the line before it (0 for an empty file).
    const oldStart = oldCount === 0 ? first.oldBefore : first.oldBefore + 1;
    const newStart = newCount === 0 ? first.newBefore : first.newBefore + 1;

    return `@@ -${ formatRange(oldStart, oldCount) } +${ formatRange(newStart, newCount) } @@\n${ body }`;
}

function formatRange(start, count) {
    return count === 1 ? String(start) : `${ start },${ count }`;
}

// Returns the edit script over the whole files: one op per output line,
// `{ type, line, oldBefore, newBefore }`, where the counts are the old and
// new lines before the op.
function diffLines(oldLines, newLines) {
    // Integer ids make the Myers inner loop a number comparison.
    const ids = new Map();
    const toId = (line) => {
        let id = ids.get(line.key);
        if (id === undefined) {
            id = ids.size;
            ids.set(line.key, id);
        }
        return id;
    };
    const a = Int32Array.from(oldLines, toId);
    const b = Int32Array.from(newLines, toId);

    let prefix = 0;
    while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) {
        prefix += 1;
    }

    let suffix = 0;
    while (suffix < a.length - prefix && suffix < b.length - prefix && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]) {
        suffix += 1;
    }

    const middle = diffMiddle(a.subarray(prefix, a.length - suffix), b.subarray(prefix, b.length - suffix));

    const types = [
        ...new Array(prefix).fill('equal'),
        ...middle,
        ...new Array(suffix).fill('equal'),
    ];

    const ops = [];
    let oldIndex = 0;
    let newIndex = 0;

    for (const type of types) {
        const op = { type, line: null, oldBefore: oldIndex, newBefore: newIndex };

        if (type === 'insert') {
            op.line = newLines[newIndex];
            newIndex += 1;
        } else {
            op.line = oldLines[oldIndex];
            oldIndex += 1;
            if (type === 'equal') {
                newIndex += 1;
            }
        }

        ops.push(op);
    }

    return ops;
}

// Myers' greedy O(ND) diff. Returns op types in order. `trace[d]` keeps the
// furthest x on each diagonal k in [-d, d] after step d, for backtracking.
function diffMiddle(a, b) {
    const n = a.length;
    const m = b.length;

    if (n === 0 || m === 0) {
        return [ ...new Array(n).fill('delete'), ...new Array(m).fill('insert') ];
    }

    const max = n + m;
    const offset = max + 1;
    const v = new Int32Array((2 * max) + 3);
    const trace = [];

    for (let d = 0; d <= Math.min(max, MAX_EDIT_DISTANCE); d += 1) {
        for (let k = -d; k <= d; k += 2) {
            let x;
            if (k === -d || (k !== d && v[offset + k - 1] < v[offset + k + 1])) {
                x = v[offset + k + 1];
            } else {
                x = v[offset + k - 1] + 1;
            }

            let y = x - k;
            while (x < n && y < m && a[x] === b[y]) {
                x += 1;
                y += 1;
            }
            v[offset + k] = x;

            if (x >= n && y >= m) {
                trace.push(v.slice(offset - d, offset + d + 1));
                return backtrack(trace, n, m);
            }
        }

        trace.push(v.slice(offset - d, offset + d + 1));
    }

    return [ ...new Array(n).fill('delete'), ...new Array(m).fill('insert') ];
}

function backtrack(trace, n, m) {
    const reversed = [];
    let x = n;
    let y = m;

    for (let d = trace.length - 1; d > 0; d -= 1) {
        const previous = trace[d - 1];
        const at = (k) => previous[k + d - 1];
        const k = x - y;

        const isInsert = k === -d || (k !== d && at(k - 1) < at(k + 1));
        const previousK = isInsert ? k + 1 : k - 1;
        const previousX = at(previousK);
        const previousY = previousX - previousK;

        // The snake after the single edit runs from its end back to here.
        const snakeStartX = isInsert ? previousX : previousX + 1;
        while (x > snakeStartX) {
            reversed.push('equal');
            x -= 1;
            y -= 1;
        }

        reversed.push(isInsert ? 'insert' : 'delete');
        x = previousX;
        y = previousY;
    }

    while (x > 0) {
        reversed.push('equal');
        x -= 1;
    }

    return reversed.reverse();
}
