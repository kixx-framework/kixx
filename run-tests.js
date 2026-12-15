import process from 'node:process';
import util from 'node:util';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { EOL } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { runTests } from 'kixx-test';


const USAGE = 'Usage: node run-tests.js [--all] [--list] [--skip <path>] [pathname ...]';

const ROOT_DIRECTORY = path.dirname(fileURLToPath(import.meta.url));

// Unit tests only. The v6 tests parked in test-v6/ are never run.
const TEST_ROOT = path.join(ROOT_DIRECTORY, 'test');

// Matches the *.test.js project naming convention. The leading `\.` keeps a
// module like `latest.js` from being collected as a test file.
const TEST_FILE_PATTERN = /\.test\.js$/;

// A slow test file is still a test file. A run with no pathname argument
// leaves it out unless --all is given, so the everyday run stays fast.
const SLOW_TEST_FILE_PATTERN = /\.slow\.test\.js$/;


// Signals an invocation problem the user can correct: a bad flag or a pathname
// outside the test root. Reported as a message on stderr instead of a stack
// trace.
class CommandLineError extends Error {
    constructor(message, showUsage) {
        super(message);
        this.name = 'CommandLineError';
        this.showUsage = Boolean(showUsage);
    }
}


async function main() {
    const args = parseCommandLineArguments();

    // The root anchors every containment check below, so confirm it exists
    // before validating any pathname against it.
    await assertTestRootExists(TEST_ROOT);

    const testPaths = args.positionals.map((p) => path.resolve(p));
    const skipPaths = (args.values.skip || []).map((p) => path.resolve(p));

    // Positional and --skip pathnames are both constrained to the unit-test
    // tree, so a pathname outside it, such as another package's tests, fails
    // loudly instead of importing files that are not unit tests.
    assertPathsInTestRoot(testPaths, TEST_ROOT, 'Test');
    assertPathsInTestRoot(skipPaths, TEST_ROOT, 'Skip');

    // Pathnames above are resolved from the caller's directory. Once they are,
    // pin the working directory to the repository root so a run behaves the
    // same no matter where the runner was invoked from.
    process.chdir(ROOT_DIRECTORY);

    const startTime = Date.now();
    let testCount = 0;
    let disabledTestCount = 0;
    let errorCount = 0;
    let testFiles;

    if (testPaths.length > 0) {
        testFiles = await readTestFilesFromPaths(testPaths, skipPaths);
    } else {
        // Load all test files from the full, nested test root.
        testFiles = await readTestFilesFromDirectory(TEST_ROOT, skipPaths);
    }

    // Sorting the fully collected list, rather than each directory during the
    // walk, makes import order a pure function of the set of selected files:
    // readdir() order and the order of the positional arguments cannot reach
    // it. Deduplication depends on this sort to put copies side by side.
    testFiles.sort(compareFilepaths);
    testFiles = dropDuplicateFilepaths(testFiles);

    // An empty selection must fail, so CI never reports a missing suite as a
    // passing one.
    const selection = selectTestFiles(testFiles, {
        pathnameGiven: testPaths.length > 0,
        all: Boolean(args.values.all),
    });

    testFiles = selection.kept;

    if (testFiles.length === 0) {
        const searched = testPaths.length > 0 ? testPaths.join(', ') : TEST_ROOT;
        throw new CommandLineError(`No test files found under ${ searched }`, false);
    }

    const leftOutNotice = formatLeftOutNotice(selection.leftOut);

    if (args.values.list) {
        const lines = testFiles.map(({ filepath }) => toRootRelative(filepath));
        write(lines.join(EOL) + EOL + leftOutNotice);
        return;
    }

    for (const file of testFiles) {
        // eslint-disable-next-line no-await-in-loop
        await dynamicallyImportFile(file);
    }

    const emitter = runTests();

    emitter.on('error', (error) => {
        // eslint-disable-next-line no-console
        console.error('Error event while running tests:');
        // eslint-disable-next-line no-console
        console.error(error);

        setTimeout(() => {
            process.exit(1);
        }, 500);
    });

    emitter.on('multipleResolves', ({ block }) => {
        errorCount += 1;
        write(`${ EOL }Error: Block [${ block.concatName(' - ') }] had multiple resolves${ EOL }`);
    });

    emitter.on('multipleRejections', ({ block, error }) => {
        errorCount += 1;
        write(`${ EOL }Error: Block [${ block.concatName(' - ') }] had multiple rejections${ EOL }`);
        if (error) {
            write(util.inspect(error, false, 2, true) + EOL);
        }
    });

    emitter.on('describeBlockStart', ({ block }) => {
        if (block.disabled) {
            write(`${ EOL }Disabled Describe Block: [${ block.concatName(' - ') }]${ EOL }`);
        }
    });

    emitter.on('blockComplete', ({ block, start, end, error }) => {
        if (block.disabled) {
            if (block.type === 'test') {
                disabledTestCount += 1;
            }
            write(`${ EOL }Disabled Block: [${ block.concatName(' - ') }]${ EOL }`);
            return;
        }

        if (block.type === 'test') {
            testCount += 1;
        }

        let timeDelta = '';
        if ((end - start) > 1) {
            timeDelta = ` (${ end - start }ms)`;
        }

        const suffix = `Block [${ block.concatName(' - ') }]${ timeDelta }`;

        if (error) {
            errorCount += 1;
            write(`${ EOL }Test failed: ${ suffix }${ EOL }`);
            write(util.inspect(error, false, 2, true) + EOL);
        }
    });

    emitter.on('complete', () => {
        const timeElapsed = Date.now() - startTime;
        let exitCode = 0;

        const prefix = `${ EOL + EOL }Test run is complete. Ran ${ testCount } tests ` +
            `with ${ disabledTestCount } disabled tests in ${ timeElapsed }ms.${ EOL }`;

        let message;
        if (errorCount > 0) {
            exitCode = 1;
            message = `${ prefix }Failed with ${ errorCount } errors`;
        } else {
            message = `${ prefix }Passed with no errors`;
        }

        message += EOL + leftOutNotice;

        write(message, () => {
            process.exit(exitCode);
        });
    });
}

function parseCommandLineArguments() {
    try {
        return util.parseArgs({
            args: process.argv.slice(2),
            // Strict parsing rejects an unknown or misspelled flag. Without it a
            // typo like --skp would be ignored and the run would include the
            // tests the caller meant to skip.
            strict: true,
            allowPositionals: true,
            options: {
                skip: { type: 'string', multiple: true },
                all: { type: 'boolean' },
                list: { type: 'boolean' },
            },
        });
    } catch (cause) {
        // parseArgs throws for unknown options, missing option values, and
        // values given to boolean flags. All of those are usage mistakes, so
        // report the message rather than a Node internal stack trace.
        throw new CommandLineError(cause.message, true);
    }
}

// Slow files are left out only of a run with no pathname argument and no
// --all. Naming a pathname always runs everything under it, so a focused run
// never skips a file silently. --skip has already been applied.
function selectTestFiles(testFiles, { pathnameGiven, all }) {
    if (pathnameGiven || all) {
        return { kept: testFiles, leftOut: [] };
    }

    const kept = [];
    const leftOut = [];

    for (const file of testFiles) {
        if (SLOW_TEST_FILE_PATTERN.test(file.filepath)) {
            leftOut.push(file);
        } else {
            kept.push(file);
        }
    }

    return { kept, leftOut };
}

function formatLeftOutNotice(leftOut) {
    if (leftOut.length === 0) {
        return '';
    }

    const noun = leftOut.length === 1 ? 'file' : 'files';
    const lines = [
        `${ EOL }Left out ${ leftOut.length } slow test ${ noun }:`,
        ...leftOut.map(({ filepath }) => `  ${ toRootRelative(filepath) }`),
        'Run every test with: node run-tests.js --all',
    ];

    return lines.join(EOL) + EOL;
}

// Repository-relative with forward slashes, so output reads the same on
// every platform.
function toRootRelative(filepath) {
    return path.relative(ROOT_DIRECTORY, filepath).split(path.sep).join('/');
}

async function assertTestRootExists(testRoot) {
    let stats;

    try {
        stats = await fsp.stat(testRoot);
    } catch (cause) {
        if (cause.code === 'ENOENT') {
            throw new CommandLineError(`Test root directory does not exist: ${ testRoot }`, false);
        }
        throw cause;
    }

    if (!stats.isDirectory()) {
        throw new CommandLineError(`Test root is not a directory: ${ testRoot }`, false);
    }
}

function assertPathsInTestRoot(filepaths, testRoot, label) {
    for (const filepath of filepaths) {
        if (!isPathInsideDirectory(filepath, testRoot)) {
            throw new CommandLineError(
                `${ label } pathname is outside the test root.${ EOL }` +
                `  Pathname  : ${ filepath }${ EOL }` +
                `  Test root : ${ testRoot }`,
                true,
            );
        }
    }
}

async function readTestFilesFromPaths(testPaths, skipPaths) {
    const testFiles = [];

    for (const testPath of testPaths) {
        let stats;
        try {
            // eslint-disable-next-line no-await-in-loop
            stats = await fsp.stat(testPath);
        } catch (cause) {
            if (cause.code === 'ENOENT') {
                throw new CommandLineError(`Test pathname does not exist: ${ testPath }`, false);
            }
            throw cause;
        }
        if (stats.isDirectory()) {
            // eslint-disable-next-line no-await-in-loop
            testFiles.push(...await readTestFilesFromDirectory(testPath, skipPaths));
        } else if (!isSkippedPath(testPath, skipPaths)) {
            testFiles.push({ filepath: testPath, stats });
        }
    }

    return testFiles;
}

async function readTestFilesFromDirectory(directory, skipPaths) {
    const files = await readTestFiles(directory);

    // Filter files here as well as pruning subdirectories below, so --skip
    // applies to an individual test file and not only to a whole directory.
    const testFiles = files.filter(({ filepath }) => !isSkippedPath(filepath, skipPaths));

    const subDirectories = await readSubDirectories(directory);

    for (const { filepath } of subDirectories) {
        if (!isSkippedPath(filepath, skipPaths)) {
            // eslint-disable-next-line no-await-in-loop
            testFiles.push(...await readTestFilesFromDirectory(filepath, skipPaths));
        }
    }

    return testFiles;
}

async function readTestFiles(directory) {
    const files = await readDirectory(directory);

    return files.filter(({ filepath, stats }) => {
        return stats.isFile() && TEST_FILE_PATTERN.test(filepath);
    });
}

async function readSubDirectories(parentDirectory) {
    const files = await readDirectory(parentDirectory);

    return files.filter(({ stats }) => {
        return stats.isDirectory();
    });
}

async function dynamicallyImportFile({ filepath }) {
    await import(pathToFileURL(filepath));
}

async function readDirectory(dirpath) {
    const entries = await fsp.readdir(dirpath);

    const promises = entries.map(async (entry) => {
        const filepath = path.join(dirpath, entry);
        const stats = await fsp.stat(filepath);
        return { filepath, stats };
    });

    return await Promise.all(promises);
}

function isSkippedPath(filepath, skipPaths) {
    return skipPaths.some((skipPath) => isPathInsideDirectory(filepath, skipPath));
}

function isPathInsideDirectory(filepath, directory) {
    const relativePath = path.relative(directory, filepath);

    // An empty relative path means the two paths are the same. A relative path
    // which walks up ('..') or stays absolute means filepath escapes directory.
    return relativePath === '' || (
        !relativePath.startsWith('..') &&
        !path.isAbsolute(relativePath)
    );
}

// Compares by UTF-16 code unit rather than with localeCompare(). Locale aware
// collation resolves against the host ICU build and the environment locale, so
// it can order the same pathnames differently between machines, and between
// Node.js and Deno. A code unit comparison is a total order over pathnames on
// every runtime, which is what makes a failing run reproduce elsewhere.
function compareFilepaths(a, b) {
    if (a.filepath === b.filepath) {
        return 0;
    }
    return a.filepath < b.filepath ? -1 : 1;
}

// Overlapping positional pathnames walk the same file more than once, so the
// sorted list can hold consecutive copies of a filepath. Reducing it to a set
// keeps each test file imported exactly once by construction instead of
// relying on the ESM module cache to swallow the repeated import().
function dropDuplicateFilepaths(testFiles) {
    return testFiles.filter(({ filepath }, index) => {
        return index === 0 || filepath !== testFiles[index - 1].filepath;
    });
}

function write(msg, callback) {
    process.stdout.write(msg, callback);
}

function writeError(msg, callback) {
    process.stderr.write(msg, callback);
}

main().catch((error) => {
    // Invocation problems are reported on stderr as a plain message so that
    // piping stdout to a file still surfaces the reason the run failed.
    if (error instanceof CommandLineError) {
        const message = error.showUsage
            ? `${ error.message }${ EOL }${ USAGE }${ EOL }`
            : `${ error.message }${ EOL }`;

        writeError(message, () => {
            process.exit(1);
        });

        return;
    }

    // eslint-disable-next-line no-console
    console.error('Error running tests:');
    // eslint-disable-next-line no-console
    console.error(error);

    setTimeout(() => {
        process.exit(1);
    }, 500);
});
