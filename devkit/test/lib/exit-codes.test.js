import fsp from 'node:fs/promises';
import { describe } from 'kixx-test';
import { assert, assertEqual } from '../../lib/vendor/kixx-assert/mod.js';
import {
    EXIT_CODES,
    EXIT_CODE_BY_ERROR_CODE,
    describeError,
    getExitCodeForError,
    isProjectError,
    readValidationProblems,
} from '../../lib/exit-codes.js';
import UsageError from '../../lib/usage-error.js';
import { CommandNotAvailableError } from '../../lib/placeholder-command.js';
import {
    CommitNotPushedError,
    GitFetchFailedError,
    LiveCommitNotContainedError,
    WorkingTreeDirtyError,
} from '../../lib/git/errors.js';
import {
    BuildCodeMismatchError,
    BuildCodeUnknownError,
    BuildNotFoundError,
    BuildPointerConflictError,
    CodeFingerprintMismatchError,
    DeployKeyRejectedError,
    ServerOverloadedError,
    ServerUnreachableError,
} from '../../lib/publishing/refusals.js';
import {
    CloudflareRateLimitedError,
    CloudflareUnreachableError,
    WorkerVersionNotDeployedError,
} from '../../lib/cloudflare/errors.js';

import BundleError from '../../lib/bundler/bundle-error.js';
import { MediaRejectedError } from '../../lib/media/upload-media.js';
import { KixxVersionMismatchError, PluginFilesEditedError, PluginInUseError, PluginNotInstallableError } from '../../lib/plugins/errors.js';


const COMMANDS_README = new URL('../../commands/README.md', import.meta.url);

// A row of the README's exit-code table: | 2 | `UsageError` | Meaning. |
const TABLE_ROW_PATTERN = /^\| (\d+) \| `([A-Za-z]+)` \| (.+) \|$/gm;


// The refusals of a publish that have a row of their own.
const PUBLISH_REFUSALS = Object.freeze([
    [ WorkingTreeDirtyError, 'WorkingTreeDirty', 15 ],
    [ CommitNotPushedError, 'CommitNotPushed', 16 ],
    [ LiveCommitNotContainedError, 'LiveCommitNotContained', 17 ],
    [ CodeFingerprintMismatchError, 'CodeFingerprintMismatch', 18 ],
    [ BuildCodeUnknownError, 'BuildCodeUnknown', 19 ],
    [ BuildCodeMismatchError, 'BuildCodeMismatch', 20 ],
    [ BuildNotFoundError, 'BuildNotFound', 21 ],
]);

// The failures of a publish a script may handle, which exit 2.
const PLAIN_PUBLISH_FAILURES = Object.freeze([
    GitFetchFailedError,
    DeployKeyRejectedError,
    ServerUnreachableError,
    ServerOverloadedError,
    BuildPointerConflictError,
]);


function makeNamedError(name, message) {
    const error = new Error(message);
    error.name = name;
    return error;
}


describe('exit-codes', ({ describe }) => {

    describe('EXIT_CODES', ({ it }) => {
        it('holds the documented rows in order', () => {
            assertEqual(
                '0 Success,1 UnexpectedError,2 UsageError,3 ProjectNotFound,3 UnsupportedProjectVersion,4 CommandNotAvailable,'
                + '10 ContentCheckFailed,11 DirectoryNotEmpty,12 GitNotReady,13 InstallFailed,14 PushFailed,'
                + '15 WorkingTreeDirty,16 CommitNotPushed,17 LiveCommitNotContained,18 CodeFingerprintMismatch,'
                + '19 BuildCodeUnknown,20 BuildCodeMismatch,21 BuildNotFound,22 WorkerVersionNotDeployed,'
                + '23 BundleFailed,24 DeployIncomplete,25 MigrationNotFound,26 MigrationConflict,27 MigrationFailed,'
                + '28 KixxVersionMismatch,29 PluginNotInstallable,30 PluginInUse,31 PluginFilesEdited,32 MediaRejected,'
                + '33 JobNotFound,34 JobConflict',
                EXIT_CODES.map(({ code, name }) => `${ code } ${ name }`).join(','),
            );
        });

        it('keeps every code below 126, where shells start', () => {
            for (const { code, name } of EXIT_CODES) {
                assert(Number.isInteger(code) && code >= 0 && code < 126, `code of ${ name }`);
            }
        });

        it('never repeats a name', () => {
            const names = EXIT_CODES.map(({ name }) => name);

            assertEqual(names.length, new Set(names).size);
        });

        it('gives every row a meaning', () => {
            for (const { name, meaning } of EXIT_CODES) {
                assert(meaning.trim().length > 0, `meaning of ${ name }`);
            }
        });

        it('is frozen', () => {
            assert(Object.isFrozen(EXIT_CODES), 'the table');
            assert(EXIT_CODES.every((row) => Object.isFrozen(row)), 'each row');
            assert(Object.isFrozen(EXIT_CODE_BY_ERROR_CODE), 'the map');
        });

        it('equals the table in commands/README.md', async () => {
            const text = await fsp.readFile(COMMANDS_README, 'utf8');

            const documented = [ ...text.matchAll(TABLE_ROW_PATTERN) ]
                .map(([ , code, name, meaning ]) => `${ code } | ${ name } | ${ meaning }`);

            const actual = EXIT_CODES.map(({ code, name, meaning }) => `${ code } | ${ name } | ${ meaning }`);

            assertEqual(actual.join('\n'), documented.join('\n'));
        });
    });

    describe('EXIT_CODE_BY_ERROR_CODE', ({ it }) => {
        it('maps every row an error can carry', () => {
            assertEqual(
                'UnexpectedError=1,UsageError=2,ProjectNotFound=3,UnsupportedProjectVersion=3,CommandNotAvailable=4,ContentCheckFailed=10,'
                + 'DirectoryNotEmpty=11,GitNotReady=12,InstallFailed=13,PushFailed=14,'
                + 'WorkingTreeDirty=15,CommitNotPushed=16,LiveCommitNotContained=17,CodeFingerprintMismatch=18,'
                + 'BuildCodeUnknown=19,BuildCodeMismatch=20,BuildNotFound=21,WorkerVersionNotDeployed=22,'
                + 'BundleFailed=23,DeployIncomplete=24,MigrationNotFound=25,MigrationConflict=26,MigrationFailed=27,'
                + 'KixxVersionMismatch=28,PluginNotInstallable=29,PluginInUse=30,PluginFilesEdited=31,MediaRejected=32,'
                + 'JobNotFound=33,JobConflict=34',
                Object.entries(EXIT_CODE_BY_ERROR_CODE).map(([ name, code ]) => `${ name }=${ code }`).join(','),
            );
        });
    });

    describe('describeError()', ({ it }) => {
        it('uses the row of an error whose code has one', () => {
            const report = describeError(new CommandNotAvailableError('Not yet.'));

            assertEqual('CommandNotAvailable', report.code);
            assertEqual(4, report.exitCode);
            assertEqual('Not yet.', report.message);
            assertEqual('code,exitCode,message', Object.keys(report).join(','));
        });

        it('uses the row for a code on an error of any class', () => {
            // T3's project errors are matched by code, the same way.
            const error = Object.assign(new Error('No project here.'), { code: 'ProjectNotFound' });

            assertEqual(3, describeError(error).exitCode);
            assertEqual('ProjectNotFound', describeError(error).code);
        });

        it('exits 2 for a UsageError', () => {
            const report = describeError(new UsageError('Fix it.'));

            assertEqual('UsageError', report.code);
            assertEqual(2, report.exitCode);
        });

        it('exits 2 for a UsageError subclass and keeps its code', () => {
            class OutOfPaintError extends UsageError {}

            const report = describeError(new OutOfPaintError('Buy paint.'));

            assertEqual('OutOfPaintError', report.code);
            assertEqual(2, report.exitCode);
        });

        for (const [ RefusalError, name, exitCode ] of PUBLISH_REFUSALS) {
            it(`exits ${ exitCode } for a ${ RefusalError.name }`, () => {
                const report = describeError(new RefusalError('Refused.', { data: { branch: 'main' } }));

                assertEqual(name, report.code);
                assertEqual(exitCode, report.exitCode);
                assertEqual('Refused.', report.message);
                assertEqual('code,exitCode,message', Object.keys(report).join(','));
            });
        }

        it('exits 2 for each plain failure of a publish and keeps its class name', () => {
            for (const FailureError of PLAIN_PUBLISH_FAILURES) {
                const report = describeError(new FailureError('Try again.'));

                assertEqual(FailureError.name, report.code);
                assertEqual(2, report.exitCode);
                assertEqual('Try again.', report.message);
            }
        });

        it('exits 23 for a BundleError, whose name stays its class name', () => {
            const error = new BundleError([
                { importer: './a.js', specifier: './b.js', line: 1, column: 0, message: 'Not found.' },
            ]);
            const report = describeError(error);

            assertEqual('BundleError', error.name);
            assertEqual('BundleFailed', report.code);
            assertEqual(23, report.exitCode);
        });

        it('exits 22 for a WorkerVersionNotDeployedError', () => {
            const report = describeError(new WorkerVersionNotDeployedError('Deploy first.', { data: { worker: 'w' } }));

            assertEqual('WorkerVersionNotDeployed', report.code);
            assertEqual(22, report.exitCode);
            assertEqual('Deploy first.', report.message);
        });

        it('exits 2 for each Cloudflare failure a script may retry and keeps its class name', () => {
            for (const FailureError of [ CloudflareUnreachableError, CloudflareRateLimitedError ]) {
                const report = describeError(new FailureError('Try again.'));

                assertEqual(FailureError.name, report.code);
                assertEqual(2, report.exitCode);
            }
        });

        it('exits 2 for a project ValidationError and carries its problems', () => {
            const error = makeNamedError('ValidationError', 'Invalid manifest.');
            error.errors = [
                { message: 'name is required', source: 'plugin.json', extra: true },
                { message: 'version is required' },
            ];

            const report = describeError(error);

            assertEqual('ValidationError', report.code);
            assertEqual(2, report.exitCode);
            assertEqual('Invalid manifest.', report.message);
            assertEqual(2, report.problems.length);
            assertEqual('message,source', Object.keys(report.problems[0]).join(','));
            assertEqual('plugin.json', report.problems[0].source);
            assertEqual(null, report.problems[1].source);
        });

        it('leaves problems out when a ValidationError has no errors array', () => {
            const report = describeError(makeNamedError('ValidationError', 'Invalid.'));

            assertEqual(2, report.exitCode);
            assert(!Object.hasOwn(report, 'problems'), 'no problems key');
        });

        it('exits 2 for a project OperationalError', () => {
            const report = describeError(makeNamedError('OperationalError', 'Missing file.'));

            assertEqual('OperationalError', report.code);
            assertEqual(2, report.exitCode);
            assert(!Object.hasOwn(report, 'problems'), 'no problems key');
        });

        it('exits 10 for a ContentCheckFailed error and carries its problems', () => {
            class ContentCheckFailedError extends UsageError {
                static code = 'ContentCheckFailed';
            }

            const problem = { code: 'empty-template', message: 'The template is empty', filepath: 'templates/a.html' };
            const error = new ContentCheckFailedError('Content check failed: 1 problem.');
            error.problems = [ problem ];

            const report = describeError(error);

            assertEqual('ContentCheckFailed', report.code);
            assertEqual(10, report.exitCode);
            assertEqual('Content check failed: 1 problem.', report.message);
            assertEqual(JSON.stringify([ problem ]), JSON.stringify(report.problems));
            assert(report.problems[0] !== problem, 'a copy');
            assert(!Object.hasOwn(report, 'pathname'), 'no pathname key');
        });

        it('gives a ContentCheckFailed error with no problems an empty list', () => {
            const error = new Error('Content check failed.');
            error.code = 'ContentCheckFailed';

            assertEqual(0, describeError(error).problems.length);
        });

        it('adds no problems to another row of the table', () => {
            const error = new Error('Not here.');
            error.code = 'ProjectNotFound';
            error.problems = [ { code: 'a' } ];

            assert(!Object.hasOwn(describeError(error), 'problems'), 'no problems key');
        });

        it('exits 2 for a project ContentProblems error and carries its problems and pathname', () => {
            // Shaped like core's OperationalError, which the devkit never imports.
            const error = makeNamedError('OperationalError', 'The page /blog has content problems.');
            error.code = 'ContentProblems';
            error.pathname = '/blog';
            error.problems = [
                {
                    code: 'template-syntax-error',
                    message: 'Unclosed block',
                    filepath: 'pages/blog/page.html',
                    page: '/blog',
                    line: 4,
                },
                null,
            ];

            const report = describeError(error);

            assertEqual('ContentProblems', report.code);
            assertEqual(2, report.exitCode);
            assertEqual('The page /blog has content problems.', report.message);
            assertEqual('/blog', report.pathname);
            assertEqual(JSON.stringify([ error.problems[0] ]), JSON.stringify(report.problems));
        });

        it('gives a ContentProblems error with no pathname a null one', () => {
            const error = makeNamedError('OperationalError', 'A base template has content problems.');
            error.code = 'ContentProblems';

            const report = describeError(error);

            assertEqual(null, report.pathname);
            assertEqual(0, report.problems.length);
        });

        it('maps an OperationalError with another code as before', () => {
            const error = makeNamedError('OperationalError', 'Missing file.');
            error.code = 'SomethingElse';
            error.problems = [ { code: 'a' } ];
            error.pathname = '/blog';

            const report = describeError(error);

            assertEqual('OperationalError', report.code);
            assertEqual(2, report.exitCode);
            assert(!Object.hasOwn(report, 'problems'), 'no problems key');
            assert(!Object.hasOwn(report, 'pathname'), 'no pathname key');
        });

        it('does not take the ContentProblems code from an error of another name', () => {
            const error = new Error('It broke.');
            error.code = 'ContentProblems';

            assertEqual(1, describeError(error).exitCode);
        });

        it('exits 1 for everything else', () => {
            const errors = [
                new Error('Broken.'),
                new TypeError('Broken.'),
                makeNamedError('AssertionError', 'Broken.'),
                Object.assign(new Error('Broken.'), { code: 'ENOENT' }),
                Object.assign(new Error('Broken.'), { code: 'Success' }),
            ];

            for (const error of errors) {
                const report = describeError(error);

                assertEqual('UnexpectedError', report.code);
                assertEqual(1, report.exitCode);
                assertEqual('Broken.', report.message);
            }
        });

        it('describes a thrown value that is not an error', () => {
            assertEqual('a string', describeError('a string').message);
            assertEqual('undefined', describeError(undefined).message);
            assertEqual('null', describeError(null).message);
            assertEqual(1, describeError(null).exitCode);
        });
    });

    // PLUG-3: the two refusals of an install that a script may handle.
    describe('the refusals of installing a plugin', ({ it }) => {
        it('exits 28 for a KixxVersionMismatch error, which carries data', () => {
            const data = { plugin: 'notes', kixxDevVersion: '7.1.0', projectVersion: '7.0.9' };
            const error = new KixxVersionMismatchError('Run the other version.', data);
            const report = describeError(error);

            assert(error instanceof UsageError, 'a UsageError');
            assertEqual('KixxVersionMismatchError', error.name);
            assertEqual('KixxVersionMismatch', report.code);
            assertEqual(28, report.exitCode);
            assertEqual('Run the other version.', report.message);
            assert(error.data === data, 'its data');
        });

        it('exits 29 for a PluginNotInstallable error, which carries data and its cause', () => {
            const cause = makeNamedError('ValidationError', 'Invalid plugin manifest.');
            const data = { plugin: 'notes', plugins: [ 'notes' ], kixxVersion: '7.1.0', problems: [] };
            const error = new PluginNotInstallableError('Refused.', data, { cause });
            const report = describeError(error);

            assert(error instanceof UsageError, 'a UsageError');
            assertEqual('PluginNotInstallableError', error.name);
            assertEqual('PluginNotInstallable', report.code);
            assertEqual(29, report.exitCode);
            assert(error.data === data, 'its data');
            assert(error.cause === cause, 'its cause');
        });
    });

    // PLUG-4: the two refusals of a removal that a script may handle.
    describe('the refusals of removing a plugin', ({ it }) => {
        it('exits 30 for a PluginInUse error, which carries data', () => {
            const data = { plugin: 'doc-store', dependents: [ 'notes' ] };
            const error = new PluginInUseError('Remove notes first.', data);
            const report = describeError(error);

            assert(error instanceof UsageError, 'a UsageError');
            assertEqual('PluginInUseError', error.name);
            assertEqual('PluginInUse', report.code);
            assertEqual(30, report.exitCode);
            assertEqual('Remove notes first.', report.message);
            assert(error.data === data, 'its data');
        });

        it('exits 31 for a PluginFilesEdited error, which carries data', () => {
            const data = { plugin: 'doc-store', changed: [ 'plugins/doc-store/plugin.js' ], missing: [], added: [] };
            const error = new PluginFilesEditedError('Run it again with --force.', data);
            const report = describeError(error);

            assert(error instanceof UsageError, 'a UsageError');
            assertEqual('PluginFilesEditedError', error.name);
            assertEqual('PluginFilesEdited', report.code);
            assertEqual(31, report.exitCode);
            assert(error.data === data, 'its data');
        });
    });

    // CLI-5, DATA-3: a site that refuses a file as media.
    describe('the refusal of a media upload', ({ it }) => {
        it('exits 32 for a MediaRejected error, which carries data', () => {
            const data = { environment: 'production', origin: 'https://www.example.com', uploaded: [], rejected: [] };
            const error = new MediaRejectedError('The site refused logo.svg.', data);
            const report = describeError(error);

            assert(error instanceof UsageError, 'a UsageError');
            assertEqual('MediaRejectedError', error.name);
            assertEqual('MediaRejected', report.code);
            assertEqual(32, report.exitCode);
            assert(error.data === data, 'its data');
        });
    });

    describe('isProjectError()', ({ it }) => {
        it('is true for an error with the name of a project error the developer can fix', () => {
            assertEqual(true, isProjectError(makeNamedError('ValidationError', 'Invalid.')));
            assertEqual(true, isProjectError(makeNamedError('OperationalError', 'Missing file.')));
        });

        it('is false for any other error, and for what is not an error', () => {
            assertEqual(false, isProjectError(new TypeError('Not a function.')));
            assertEqual(false, isProjectError(new UsageError('Fix it.')));
            assertEqual(false, isProjectError(makeNamedError('AssertionError', 'Broken.')));
            assertEqual(false, isProjectError('ValidationError'));
            assertEqual(false, isProjectError(null));
            assertEqual(false, isProjectError(undefined));
        });
    });

    describe('readValidationProblems()', ({ it }) => {
        it('reads each problem\'s message and source, as describeError() reports them', () => {
            const error = makeNamedError('ValidationError', 'Invalid manifest.');
            error.errors = [
                { message: 'name is required', source: 'name', extra: true },
                { message: 'a and b conflict', source: '' },
                { message: 'no source' },
                null,
            ];

            const problems = readValidationProblems(error);

            assertEqual(JSON.stringify([
                { message: 'name is required', source: 'name' },
                { message: 'a and b conflict', source: '' },
                { message: 'no source', source: null },
                { message: '', source: null },
            ]), JSON.stringify(problems));
            assertEqual(JSON.stringify(describeError(error).problems), JSON.stringify(problems));
        });
    });

    describe('getExitCodeForError()', ({ it }) => {
        it('returns the exit code alone', () => {
            assertEqual(2, getExitCodeForError(new UsageError('Fix it.')));
            assertEqual(4, getExitCodeForError(new CommandNotAvailableError('Not yet.')));
            assertEqual(1, getExitCodeForError(new Error('Broken.')));
        });
    });
});
