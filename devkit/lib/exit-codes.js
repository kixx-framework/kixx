/**
 * The one exit-code table of the CLI, and the mapping from a thrown error to
 * a row of it. Each number means one thing for every command.
 *
 * WARNING: also update the tables in `commands/README.md` and in
 * `usage-docs/kixx-dev/commands.md`. Tests compare the three.
 * @module exit-codes
 */

import UsageError from './usage-error.js';
import { isNonEmptyString, isObjectNotNull } from './vendor/kixx-assert/mod.js';


/**
 * @typedef {Object} ExitCodeRow
 * @property {number} code - Process exit code; always below 126, where shells start
 * @property {string} name - Stable name; also the `error.code` of the envelope
 * @property {string} meaning - One sentence for the docs and for help
 */

/**
 * Codes 10 and up are named refusals that later commands add here.
 * @type {ReadonlyArray<ExitCodeRow>}
 */
export const EXIT_CODES = Object.freeze([
    { code: 0, name: 'Success', meaning: 'The command finished.' },
    { code: 1, name: 'UnexpectedError', meaning: 'An unexpected error: a defect, printed with its stack.' },
    { code: 2, name: 'UsageError', meaning: 'A mistake the user can fix. The message is printed with no stack.' },
    { code: 3, name: 'ProjectNotFound', meaning: 'The command needs a Kixx project and was not run inside one.' },
    { code: 3, name: 'UnsupportedProjectVersion', meaning: 'This kixx-dev does not support the project\'s Kixx version.' },
    { code: 4, name: 'CommandNotAvailable', meaning: 'The command is not available in this version of kixx-dev.' },
    { code: 10, name: 'ContentCheckFailed', meaning: 'The content check found problems.' },
    { code: 11, name: 'DirectoryNotEmpty', meaning: 'The directory to create a project in already holds files.' },
    { code: 12, name: 'GitNotReady', meaning: 'git is not installed, or has no commit identity.' },
    { code: 13, name: 'InstallFailed', meaning: 'The project was written and committed, but installing its dev dependencies failed.' },
    { code: 14, name: 'PushFailed', meaning: 'The project was written and committed, but pushing it to the repository failed.' },
    { code: 15, name: 'WorkingTreeDirty', meaning: 'The working tree differs from the commit: uncommitted, untracked, or git-ignored files would be published.' },
    { code: 16, name: 'CommitNotPushed', meaning: 'The commit is not on the environment\'s branch on origin.' },
    { code: 17, name: 'LiveCommitNotContained', meaning: 'The commit does not contain the commit of the environment\'s live Release.' },
    { code: 18, name: 'CodeFingerprintMismatch', meaning: 'The commit\'s code differs from the build\'s code.' },
    { code: 19, name: 'BuildCodeUnknown', meaning: 'The build has no code recorded.' },
    { code: 20, name: 'BuildCodeMismatch', meaning: 'The build id already names other code.' },
    { code: 21, name: 'BuildNotFound', meaning: 'The build has no Release assigned yet.' },
    { code: 22, name: 'WorkerVersionNotDeployed', meaning: 'The Worker\'s newest version is not the one it serves, so a secret change would put that version live.' },
    { code: 23, name: 'BundleFailed', meaning: 'The Worker\'s modules can\'t be bundled.' },
    { code: 24, name: 'DeployIncomplete', meaning: 'The code was deployed, but its content was not assigned: pages answer 503 until the deploy is run again.' },
    { code: 25, name: 'MigrationNotFound', meaning: 'The environment\'s app declares no migration with that id.' },
    { code: 26, name: 'MigrationConflict', meaning: 'The migration\'s ledger refused the batch: it is already applied, its stored cursor is invalid, or another run advanced it first.' },
    { code: 27, name: 'MigrationFailed', meaning: 'A batch of the migration failed on the server. After a real batch, the ledger records it as failed.' },
    { code: 28, name: 'KixxVersionMismatch', meaning: 'This kixx-dev and the project\'s Kixx are different versions, so it can\'t install a plugin in the project.' },
    { code: 29, name: 'PluginNotInstallable', meaning: 'The project\'s own Kixx refused the plugin: the installation with it added is not valid.' },
    { code: 30, name: 'PluginInUse', meaning: 'Another installed plugin depends on the plugin, so it can\'t be removed.' },
    { code: 31, name: 'PluginFilesEdited', meaning: 'The plugin\'s files differ from kixx.lock.json, so removing it needs --force.' },
    { code: 32, name: 'MediaRejected', meaning: 'The site refused one or more files as media: too large, or not an allowed image type.' },
    { code: 33, name: 'JobNotFound', meaning: 'The environment\'s queue holds no job with that id.' },
    { code: 34, name: 'JobConflict', meaning: 'The job can\'t be retried: it is not failed, or an active job holds its key or its schedule.' },
].map((row) => Object.freeze(row)));

const SUCCESS = 'Success';
const UNEXPECTED_ERROR = 'UnexpectedError';
const USAGE_ERROR = 'UsageError';
const CONTENT_CHECK_FAILED = 'ContentCheckFailed';

// The code of the OperationalError a project's Kixx throws when a page or a
// base template it was asked to render has content problems.
const CONTENT_PROBLEMS = 'ContentProblems';

/**
 * Error code to exit code, for every row an error can carry.
 * @type {Readonly<Object<string, number>>}
 */
export const EXIT_CODE_BY_ERROR_CODE = Object.freeze(Object.fromEntries(
    EXIT_CODES
        .filter(({ name }) => name !== SUCCESS)
        .map(({ name, code }) => [ name, code ]),
));

// Errors thrown by a project's own Kixx code that describe a problem the
// developer can fix. They are matched by name because the class comes from the
// project's copy of core, so `instanceof` against any devkit class is false.
const PROJECT_ERROR_NAMES = Object.freeze([ 'ValidationError', 'OperationalError' ]);


/**
 * @typedef {Object} ErrorReport
 * @property {string} code - Stable name of the failure
 * @property {number} exitCode
 * @property {string} message
 * @property {Array<Object>} [problems] - For `ValidationError`, the entries of the
 *   project error's `errors` array as `{ message, source }`. For `ContentCheckFailed`
 *   and `ContentProblems`, the content compiler's problems as it made them:
 *   `{ code, message, filepath }`, an optional `page`, and per-code fields.
 * @property {string|null} [pathname] - For `ContentProblems`, the page asked for
 */

/**
 * Maps a thrown value to the `error` object of the `--json` envelope.
 * @param {*} error - Whatever was thrown
 * @returns {ErrorReport}
 */
export function describeError(error) {
    const message = isObjectNotNull(error) && isNonEmptyString(error.message) ? error.message : String(error);
    const code = isObjectNotNull(error) ? error.code : undefined;
    const name = isObjectNotNull(error) ? error.name : undefined;

    if (isNonEmptyString(code) && Object.hasOwn(EXIT_CODE_BY_ERROR_CODE, code)) {
        const report = { code, exitCode: EXIT_CODE_BY_ERROR_CODE[code], message };

        if (code === CONTENT_CHECK_FAILED) {
            report.problems = copyContentProblems(error.problems);
        }

        return report;
    }

    // UsageError is a devkit class, so instanceof is safe here and also
    // matches subclasses, which keep their own code.
    if (error instanceof UsageError) {
        return { code: isNonEmptyString(code) ? code : USAGE_ERROR, exitCode: EXIT_CODE_BY_ERROR_CODE[USAGE_ERROR], message };
    }

    // Matched by name and code: the class is the project's.
    if (name === 'OperationalError' && code === CONTENT_PROBLEMS) {
        return {
            code: CONTENT_PROBLEMS,
            exitCode: EXIT_CODE_BY_ERROR_CODE[USAGE_ERROR],
            message,
            problems: copyContentProblems(error.problems),
            pathname: isNonEmptyString(error.pathname) ? error.pathname : null,
        };
    }

    if (isProjectError(error)) {
        const report = { code: name, exitCode: EXIT_CODE_BY_ERROR_CODE[USAGE_ERROR], message };

        if (name === 'ValidationError' && Array.isArray(error.errors)) {
            report.problems = readValidationProblems(error);
        }

        return report;
    }

    return { code: UNEXPECTED_ERROR, exitCode: EXIT_CODE_BY_ERROR_CODE[UNEXPECTED_ERROR], message };
}

/**
 * Whether a thrown value is an error of a project's own Kixx code that
 * describes a problem the developer can fix. It is matched by name: the
 * class is the project's.
 * @param {*} error - Whatever was thrown
 * @returns {boolean}
 */
export function isProjectError(error) {
    return isObjectNotNull(error) && PROJECT_ERROR_NAMES.includes(error.name);
}

/**
 * Reads the problems a project's `ValidationError` lists, as the `--json`
 * envelope reports them. The error is read by its shape: its class is the
 * project's.
 * @param {*} error - An error whose `errors` is an array
 * @returns {Array<{ message: string, source: * }>} One entry per problem; `source` is `null` when the problem names none
 */
export function readValidationProblems(error) {
    return error.errors.map((problem) => ({
        message: String(problem?.message ?? ''),
        source: problem?.source ?? null,
    }));
}

/**
 * @param {*} error - Whatever was thrown
 * @returns {number} The process exit code for the error
 */
export function getExitCodeForError(error) {
    return describeError(error).exitCode;
}

// A JSON-safe copy of the content compiler's problems, each as the compiler
// made it. A problem that is not an object, or can't be serialized, is left out.
function copyContentProblems(problems) {
    if (!Array.isArray(problems)) {
        return [];
    }

    const copies = [];

    for (const problem of problems) {
        if (!isObjectNotNull(problem)) {
            continue;
        }

        try {
            copies.push(JSON.parse(JSON.stringify(problem)));
        } catch {
            // Nothing a compiler makes fails here; a cycle would.
        }
    }

    return copies;
}
