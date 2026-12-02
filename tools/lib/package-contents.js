import { fileURLToPath } from 'node:url';

import { PAYLOAD_INDEX_PATH, packagePathFor } from '../../devkit/lib/payload/payload-index.js';


// Files the JSR package can't work without, relative to devkit/.
export const REQUIRED_FILES = Object.freeze([
    'kixx-dev.js',
    'cli.js',
    'README.md',
    'LICENSE',
    PAYLOAD_INDEX_PATH,
    packagePathFor('skeleton/package.json'),
    packagePathFor('skeleton/gitignore'),
]);

// JSR's published limits (https://jsr.io/docs). Counted conservatively: in
// decimal megabytes, and a path with the leading slash JSR gives it.
export const JSR_LIMITS = Object.freeze({
    fileBytes: 4_000_000,
    totalBytes: 20_000_000,
    pathLength: 155,
    fileNameLength: 95,
});

// eslint-disable-next-line no-control-regex
const ANSI_ESCAPE = /\u001b\[[0-9;]*[A-Za-z]/g;
const SIMULATING_LINE = /^Simulating publish of (\S+)@(\S+) with files:$/;
const FILE_LINE = /^\s+(file:\/\/\/\S.*?) \([^()]+\)$/;
const SUCCESS_LINE = 'Success Dry run complete';


/**
 * Parses what `deno publish --dry-run` writes to stderr (pinned to the format
 * of Deno 2.8 and 2.9; it isn't a documented interface). Resolves to
 * { name, version, files } where files are absolute paths. Throws when the
 * output lacks the file list or the success line, or the list holds a line
 * that isn't a file.
 */
export function parseDenoPublishDryRun(text) {
    const lines = text.replace(ANSI_ESCAPE, '').split(/\r?\n/);
    const start = lines.findIndex((line) => SIMULATING_LINE.test(line.trim()));

    if (!lines.some((line) => line.trim() === SUCCESS_LINE)) {
        throw new Error(`the deno publish output has no "${ SUCCESS_LINE }" line; the dry run failed`);
    }
    if (start === -1) {
        throw new Error('the deno publish output has no "Simulating publish of <name>@<version> with files:" line');
    }

    const [ , name, version ] = SIMULATING_LINE.exec(lines[start].trim());
    const files = [];
    const end = lines.findIndex((line, index) => index > start && line.trim() === SUCCESS_LINE);

    if (end === -1) {
        throw new Error(`the deno publish output has no "${ SUCCESS_LINE }" line after its file list`);
    }

    // Every line between the two is a file, so no unexpected line can end
    // the list early and hide the files after it from the checks.
    for (const line of lines.slice(start + 1, end)) {
        if (line.trim() === '') {
            continue;
        }

        const match = FILE_LINE.exec(line);

        if (!match) {
            throw new Error(`the deno publish file list has a line that names no file: ${ JSON.stringify(line) }`);
        }
        files.push(fileURLToPath(match[1]));
    }

    if (files.length === 0) {
        throw new Error('the deno publish output lists no files');
    }

    return { name, version, files };
}

/**
 * Checks what the JSR package would ship. `files` lists { path, size } with
 * path relative to devkit/ in POSIX form; `payloadIndex` is the staged index
 * as parsePayloadIndex() returns it. Returns a list of problems, empty when
 * the package is good.
 *
 * JSR rewrites the import specifiers of every JavaScript and TypeScript file
 * it publishes, and the dry run can't show the result. So a payload file
 * ships only under the name packagePathFor() gives it, which JSR leaves
 * alone: anything else under payload/, and the skeleton's source in
 * templates/, is refused.
 */
export function checkPackageContents({ files, payloadIndex }) {
    const problems = [];
    const shipped = new Set(files.map((file) => file.path));

    for (const required of REQUIRED_FILES) {
        if (!shipped.has(required)) {
            problems.push(`${ required } is required but not shipped`);
        }
    }

    const staged = new Set([ PAYLOAD_INDEX_PATH ]);

    for (const logicalPath of Object.keys(payloadIndex.files).sort()) {
        const packagePath = packagePathFor(logicalPath);

        staged.add(packagePath);

        if (!shipped.has(packagePath)) {
            problems.push(`${ packagePath } (payload ${ logicalPath }) is in the payload index but not shipped`);
        }
    }

    let total = 0;

    for (const { path, size } of files) {
        total += size;

        if (path.startsWith('test/')) {
            problems.push(`${ path } is a test file and must not ship`);
        }
        if (path.startsWith('templates/')) {
            problems.push(`${ path } is skeleton source and must not ship: JSR could rewrite it; the skeleton ships staged in payload/`);
        }
        if (path.startsWith('payload/') && !staged.has(path)) {
            problems.push(`${ path } is under payload/ but is not a staged file of the payload index`);
        }
        if (size >= JSR_LIMITS.fileBytes) {
            problems.push(`${ path } is ${ size } bytes; JSR's limit is under ${ JSR_LIMITS.fileBytes }`);
        }

        const publishedPath = `/${ path }`;

        if (publishedPath.length >= JSR_LIMITS.pathLength) {
            problems.push(`${ publishedPath } is ${ publishedPath.length } characters; JSR's limit is under ${ JSR_LIMITS.pathLength }`);
        }

        const fileName = path.slice(path.lastIndexOf('/') + 1);

        if (fileName.length >= JSR_LIMITS.fileNameLength) {
            problems.push(`${ path } has a ${ fileName.length }-character file name; JSR's limit is under ${ JSR_LIMITS.fileNameLength }`);
        }
    }

    if (total >= JSR_LIMITS.totalBytes) {
        problems.push(`the package is ${ total } bytes; JSR's limit is under ${ JSR_LIMITS.totalBytes }`);
    }

    return problems;
}
