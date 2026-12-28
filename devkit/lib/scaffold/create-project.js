/**
 * The flow of `kixx-dev new` (SCAF-1 to SCAF-8): check the inputs and the
 * prerequisites before writing anything, ask what is left to ask, write the
 * project with the one writer, commit it on `main`, install its dev
 * dependencies, and push it when given a repository.
 *
 * Every collaborator is injectable, so a unit test drives each path with
 * fakes: the payload locator, the project tooling loader, the process
 * runner, the file system, and the prompts.
 * @module scaffold/create-project
 */

import path from 'node:path';
import process from 'node:process';

import defaultFileSystem from '../file-system.js';
import { LOCKFILE_NAME } from '../lockfile/lockfile.js';
import { locatePayload as defaultLocatePayload } from '../payload/locate-payload.js';
import defaultLoadProjectTooling from '../project/load-project-tooling.js';
import * as defaultPrompts from '../prompt.js';
import { runProcess as defaultRunProcess } from '../run-process.js';
import UsageError from '../usage-error.js';
import { wrapText } from '../text-wrap.js';
import { GitFailedError, GitNotReadyError, InstallFailedError, PushFailedError } from './errors.js';
import { addRemote, checkGitReady, commitAll, initRepository, pushMain, redactUrl } from './git.js';
import { installDependencies } from './install-dependencies.js';
import { deriveProjectName } from './project-name.js';
import { checkTargetDirectory, writeProject } from './write-project.js';


/** The presets this version writes. */
export const PRESETS = Object.freeze([ 'core' ]);

/**
 * The plugins each preset installs. A preset is `new` plus these plugins,
 * installed by the project writer as `kixx-dev add` installs them. A
 * preset joins `PRESETS` when this kixx-dev carries every plugin of its
 * list.
 */
export const PRESET_PLUGINS = Object.freeze({
    core: Object.freeze([]),
    'website-studio': Object.freeze([ 'doc-store', 'object-store', 'admin', 'studio' ]),
    application: Object.freeze([ 'doc-store', 'object-store', 'job-queue', 'admin' ]),
});

// Presets a later version adds (SCAF-3), refused with their own wording.
const LATER_PRESETS = Object.freeze(Object.keys(PRESET_PLUGINS).filter((preset) => !PRESETS.includes(preset)));

export const DEFAULT_PRESET = 'core';
export const DEFAULT_THEME = '2027';
export const DEFAULT_TARGETS = 'both';

/**
 * The deploy targets to choose from. Every project gets the Node.js entry
 * point and config, which `kixx-dev dev` runs (OP1), so `cloudflare` writes
 * what `both` writes. The choice is recorded for later commands (OP6).
 */
export const TARGET_CHOICES = Object.freeze([
    { value: 'both', description: 'Cloudflare and Node.js (Node.js also runs on Deno)' },
    { value: 'cloudflare', description: 'Cloudflare' },
    { value: 'node', description: 'Node.js only, without the Cloudflare entry point and config' },
].map((choice) => Object.freeze(choice)));

export const COMMIT_MESSAGE = 'Create a Kixx project with kixx-dev new';

const BRANCH = 'main';


/**
 * @typedef {Object} CreatedProject
 * @property {string} directory - Absolute path
 * @property {string} name
 * @property {string} preset
 * @property {string} theme
 * @property {'both'|'cloudflare'|'node'} targets
 * @property {string} kixxVersion
 * @property {string[]} files - Sorted paths the writer wrote
 * @property {string} lockfile
 * @property {{ branch: string, commit: string, remote: string|null, pushed: boolean }} git - `remote` has any credentials redacted
 * @property {{ ran: boolean, command: string }} install - `ran` is true only when the install finished; `command` is what ran, or what to run
 */

/**
 * @param {Object} args
 * @param {string} args.directory - Where to write the project, absolute
 * @param {string} [args.displayDirectory] - The directory as the user typed it, for the next steps
 * @param {string} [args.preset]
 * @param {string} [args.theme]
 * @param {string} [args.targets] - `both`, `cloudflare`, or `node`; asked or defaulted when absent
 * @param {string} [args.repository] - A git remote URL; asked or left out when absent
 * @param {boolean} [args.yes] - Accept the defaults without asking
 * @param {boolean} [args.json] - A script is reading: never ask
 * @param {boolean} [args.install] - Install the dev dependencies; default true
 * @param {NodeJS.ReadableStream} [args.input] - Answers to the prompts
 * @param {{write: function(string): *}} [args.output] - Text for a person
 * @param {{write: function(string): *}} [args.stdout] - The installer's output
 * @param {{write: function(string): *}} [args.stderr] - git's and the installer's errors
 * @param {Function} [args.locatePayload]
 * @param {Function} [args.loadProjectTooling]
 * @param {Function} [args.runProcess]
 * @param {import('../file-system.js').FileSystem} [args.fileSystem]
 * @param {{ promptForChoice: Function, promptForOptionalValue: Function }} [args.prompts]
 * @param {boolean} [args.isDeno] - Defaults to whether this process is Deno
 * @param {string} [args.execPath] - The Deno binary for `deno install`
 * @returns {Promise<CreatedProject>}
 * @throws {UsageError} For a bad name, preset, theme, targets, or repository
 * @throws {import('./write-project.js').DirectoryNotEmptyError} Exit 11
 * @throws {GitNotReadyError} Exit 12
 * @throws {GitFailedError} When `git init` or the commit failed; the project was removed
 * @throws {InstallFailedError} Exit 13, with `data`
 * @throws {PushFailedError} Exit 14, with `data`
 */
export async function createProject(args) {
    const {
        directory,
        displayDirectory = directory,
        preset = DEFAULT_PRESET,
        theme = DEFAULT_THEME,
        targets: targetsOption,
        repository: repositoryOption,
        yes = false,
        json = false,
        install = true,
        input = process.stdin,
        output = process.stdout,
        stdout = process.stdout,
        stderr = process.stderr,
        locatePayload = defaultLocatePayload,
        loadProjectTooling = defaultLoadProjectTooling,
        runProcess = defaultRunProcess,
        fileSystem = defaultFileSystem,
        prompts = defaultPrompts,
        isDeno = Boolean(process.versions.deno),
        execPath = process.execPath,
    } = args ?? {};

    // 1-2. The name and the flags. Nothing is read from disk yet.
    const name = deriveProjectName(directory);

    checkPreset(preset);

    if (targetsOption !== undefined) {
        checkTargets(targetsOption);
    }

    if (repositoryOption !== undefined) {
        checkRepository(repositoryOption);
    }

    // 3-4. The prerequisites.
    await checkTargetDirectory(directory, { fileSystem });

    const existingAncestor = await findExistingAncestor(directory, fileSystem);
    const gitReady = await checkGitReady({ cwd: existingAncestor, runProcess });

    if (!gitReady.ready) {
        throw createGitNotReadyError(gitReady);
    }

    // 5. The payload, and the theme it must hold.
    const payload = await locatePayload();
    const themes = await payload.listThemes();

    if (!themes.includes(theme)) {
        throw new UsageError(`There is no theme "${ theme }" in this kixx-dev. Choose one of: ${ themes.join(', ') }.`);
    }

    // 6. The choices left. A script, an agent, or --yes never gets a prompt.
    const interactive = !yes && !json && input?.isTTY === true;

    let targets = targetsOption;
    let repository = repositoryOption ?? null;

    if (interactive && targets === undefined) {
        targets = await prompts.promptForChoice({
            label: 'Targets',
            choices: TARGET_CHOICES,
            defaultValue: DEFAULT_TARGETS,
            input,
            output,
        });
    }

    if (interactive && repositoryOption === undefined) {
        repository = await prompts.promptForOptionalValue({
            label: 'GitHub repository URL (optional)',
            input,
            output,
        });
    }

    targets = targets ?? DEFAULT_TARGETS;

    if (!interactive) {
        const remote = repository === null ? 'no repository' : `repository ${ redactUrl(repository) }`;
        output.write(`${ wrapText(`Creating ${ name } with preset ${ preset }, theme ${ theme }, targets ${ targets }, and ${ remote }.`) }\n`);
    }

    const installCommand = isDeno ? 'deno install' : 'npm install';

    const result = {
        directory,
        name,
        preset,
        theme,
        targets,
        kixxVersion: payload.version,
        files: [],
        lockfile: LOCKFILE_NAME,
        git: { branch: BRANCH, commit: null, remote: null, pushed: false },
        install: { ran: false, command: installCommand },
    };

    // 7-8. Write and commit. Until the commit exists, a failure removes
    // everything this wrote: the directory was absent or empty, and any
    // parent directories made for it go too.
    const existed = existingAncestor === directory;

    try {
        await fileSystem.makeDirectory(directory);

        const { files } = await writeProject({
            payload,
            targetDirectory: directory,
            name,
            targets: { cloudflare: targets !== 'node' },
            theme,
            plugins: PRESET_PLUGINS[preset],
            loadProjectTooling,
            fileSystem,
        });

        result.files = files;

        // git's own output is dropped (the commit lists every file); its
        // errors are shown.
        await initRepository({ directory, runProcess, stderr });
        result.git.commit = await commitAll({ directory, message: COMMIT_MESSAGE, runProcess, stderr });
    } catch (cause) {
        const removed = existed ? directory : firstMissingDirectory(existingAncestor, directory);

        let kept = `Nothing was kept in ${ directory }.`;

        // A failed cleanup is reported beside the failure, never in place
        // of it.
        try {
            await removeWritten({ directory: removed, emptyOnly: existed, fileSystem });
        } catch (cleanupError) {
            kept = `Removing what it wrote failed too (${ cleanupError.message }), so remove ${ removed } yourself.`;
            stderr.write(`${ wrapText(kept) }\n`);
        }

        if (typeof cause?.step === 'string') {
            throw new GitFailedError(
                `${ cause.message } ${ kept } Fix git, then run kixx-dev new again.`,
                { cause },
            );
        }

        throw cause;
    }

    output.write(`${ wrapText(`Wrote ${ result.files.length } files to ${ directory }, and committed them on ${ BRANCH }.`) }\n`);

    // 9. The dev dependencies.
    if (install) {
        try {
            await installDependencies({ directory, isDeno, execPath, runProcess, stdout, stderr });
        } catch (cause) {
            const pushStep = repository === null
                ? ''
                : ` Then add the repository and push: git remote add origin ${ quoteShellArgument(redactUrl(repository)) } && git push -u origin ${ BRANCH }`;

            throw new InstallFailedError(
                `The project is written and committed in ${ directory }, but ${ cause.message } `
                + `Run ${ installCommand } in it.${ pushStep }`,
                result,
                { cause },
            );
        }

        result.install.ran = true;
    }

    // 10. The repository.
    if (repository !== null) {
        const redacted = redactUrl(repository);

        try {
            await addRemote({ directory, url: repository, runProcess, stderr });
            result.git.remote = redacted;

            await pushMain({ directory, interactive, runProcess, stderr });
        } catch (cause) {
            const how = result.git.remote === null
                ? `git remote add origin ${ quoteShellArgument(redacted) } && git push -u origin ${ BRANCH }`
                : `git push -u origin ${ BRANCH }`;

            throw new PushFailedError(
                `The project is written and committed in ${ directory }, but ${ cause.message } `
                + `Check the repository exists and you can push to it, then run in the project: ${ how }`,
                result,
                { cause },
            );
        }

        result.git.pushed = true;
        output.write(`${ wrapText(`Pushed ${ BRANCH } to ${ redacted }.`) }\n`);
    }

    // 11. What to do next.
    const steps = [ `cd ${ quoteShellArgument(displayDirectory) }` ];

    if (!result.install.ran) {
        steps.push(installCommand);
    }

    steps.push('kixx-dev dev');

    output.write(`\nNext:\n${ steps.map((step) => `  ${ step }\n`).join('') }`);

    return result;
}

/**
 * Quotes a value for a command the user pastes into a POSIX shell. A value
 * of only safe characters is left as it is.
 * @param {string} value
 * @returns {string}
 */
export function quoteShellArgument(value) {
    if (/^[\w@%+=:,./~-]+$/.test(value)) {
        return value;
    }

    return `'${ value.replaceAll('\'', '\'\\\'\'') }'`;
}

function checkPreset(preset) {
    if (PRESETS.includes(preset)) {
        return;
    }

    if (LATER_PRESETS.includes(preset)) {
        throw new UsageError(`The ${ preset } preset is not available in this version of kixx-dev. Use --preset ${ DEFAULT_PRESET }.`);
    }

    throw new UsageError(`There is no preset "${ preset }". Choose one of: ${ PRESETS.join(', ') }.`);
}

function checkTargets(targets) {
    const values = TARGET_CHOICES.map(({ value }) => value);

    if (!values.includes(targets)) {
        throw new UsageError(`There is no target choice "${ targets }". Choose one of: ${ values.join(', ') }.`);
    }
}

function checkRepository(repository) {
    if (typeof repository !== 'string' || repository.trim() === '') {
        throw new UsageError('The --repository value is empty. Pass a git remote URL, or leave the flag out.');
    }
}

function createGitNotReadyError({ reason, version }) {
    if (reason === 'git-too-old') {
        return new GitNotReadyError(
            `kixx-dev new needs git 2.28 or later, and this git is ${ version }. Upgrade git, then run it again.`,
        );
    }

    if (reason === 'identity-missing') {
        return new GitNotReadyError(
            'git has no commit identity, so kixx-dev new can\'t make the initial commit. Set one, then run it again:\n'
            + '  git config --global user.name "Your Name"\n'
            + '  git config --global user.email "you@example.com"',
        );
    }

    return new GitNotReadyError(
        'kixx-dev new needs git 2.28 or later, and git was not found. Install git, then run it again.',
    );
}

// git checks run where the project will be, which may not exist yet.
async function findExistingAncestor(directory, fileSystem) {
    let current = directory;

    while (!await isDirectory(current, fileSystem)) {
        const parent = path.dirname(current);

        if (parent === current) {
            return current;
        }

        current = parent;
    }

    return current;
}

async function isDirectory(filepath, fileSystem) {
    try {
        return (await fileSystem.stat(filepath)).isDirectory();
    } catch (cause) {
        if (cause.code === 'ENOENT' || cause.code === 'ENOTDIR') {
            return false;
        }

        throw cause;
    }
}

// The directory just below `ancestor` on the way to `directory`: the first
// one makeDirectory() made.
function firstMissingDirectory(ancestor, directory) {
    const [ first ] = path.relative(ancestor, directory).split(path.sep);

    return path.join(ancestor, first);
}

async function removeWritten({ directory, emptyOnly, fileSystem }) {
    if (!emptyOnly) {
        await fileSystem.remove(directory);
        return;
    }

    for (const entry of await fileSystem.readDirectory(directory)) {
        await fileSystem.remove(path.join(directory, entry.name));
    }
}
