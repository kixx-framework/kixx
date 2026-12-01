// Checks what the kixx-dev package ships (A-CHECKS, A-SIZE): the files a
// working CLI needs, and sizes well under JSR's limits. The npm half reads
// `npm pack --json`; the JSR half reads the text of `deno publish --dry-run`.
// The JSR package is the npm files minus package.json, so one size
// measurement covers both registries.

// JSR allows 20 MB per package and 4 MB per file. Half of each leaves room
// for growth, so this fires long before a publish would fail.
export const MAX_TOTAL_BYTES = 10 * 1024 * 1024;
export const MAX_FILE_BYTES = 2 * 1024 * 1024;

export const REQUIRED_FILES = [
    'kixx-dev.js',
    'deno.json',
    'README.md',
    'LICENSE',
    'payload/index.json',
    'payload/kixx/plugin.json',
    'templates/project/gitignore',
    'templates/project/package.json',
];

// At least one path must start with this.
export const REQUIRED_PREFIX = 'payload/themes/2027/';


// Returns { problems, report }. `pack` is the parsed `npm pack --json`
// output; `jsrText` is the dry run's output, or undefined to skip that half.
export function checkPackageContents({
    pack,
    jsrText,
    version,
    maxTotalBytes = MAX_TOTAL_BYTES,
    maxFileBytes = MAX_FILE_BYTES,
}) {
    const problems = [];
    const report = [];
    const entry = Array.isArray(pack) && pack.length === 1 ? pack[0] : null;

    if (!entry || !Array.isArray(entry.files)) {
        return { problems: [ 'the npm pack JSON must be an array holding one package with a files list' ], report };
    }

    if (entry.name !== 'kixx-dev') {
        problems.push(`the npm package is named ${ JSON.stringify(entry.name) }, not "kixx-dev"`);
    }
    if (entry.version !== version) {
        problems.push(`the npm package version ${ JSON.stringify(entry.version) } isn't kixx/plugin.json's ${ JSON.stringify(version) }`);
    }

    const paths = new Set(entry.files.map((file) => file.path));

    for (const required of REQUIRED_FILES) {
        if (!paths.has(required)) {
            problems.push(`the npm package is missing ${ required }`);
        }
    }
    if (!entry.files.some((file) => file.path.startsWith(REQUIRED_PREFIX))) {
        problems.push(`the npm package has no file under ${ REQUIRED_PREFIX }`);
    }

    const largest = entry.files.reduce((max, file) => (!max || file.size > max.size ? file : max), null);

    report.push(`npm: ${ entry.files.length } files, ${ entry.unpackedSize } bytes unpacked`);
    if (largest) {
        report.push(`npm: largest file ${ largest.path } (${ largest.size } bytes)`);
    }

    if (!(entry.unpackedSize <= maxTotalBytes)) {
        problems.push(`the package unpacks to ${ entry.unpackedSize } bytes, over the ${ maxTotalBytes } byte limit`);
    }
    for (const file of entry.files) {
        if (file.size > maxFileBytes) {
            problems.push(`${ file.path } is ${ file.size } bytes, over the ${ maxFileBytes } byte per-file limit`);
        }
    }

    if (jsrText !== undefined) {
        // A substring check holds for any output format that names the files.
        const found = [];
        for (const required of [ ...REQUIRED_FILES, REQUIRED_PREFIX ]) {
            if (jsrText.includes(required)) {
                found.push(required);
            } else {
                problems.push(`the JSR dry run doesn't name ${ required }`);
            }
        }
        report.push(`jsr: found ${ found.join(', ') }`);
    }

    return { problems, report };
}
