/**
 * The logic behind `kixx-dev media upload`: check every file on disk, then
 * send each one to an environment's site through the Admin API.
 * @module media/upload-media
 */

import path from 'node:path';
import AdminApiError from '../admin/admin-api-error.js';
import { capitalize, describeSite, translateAdminApiError } from '../admin/translate-admin-api-error.js';
import defaultFileSystem from '../file-system.js';
import { ServerUnreachableError } from '../publishing/refusals.js';
import UsageError from '../usage-error.js';
import { assert, isNonEmptyString } from '../vendor/kixx-assert/mod.js';


/**
 * The site refused one or more files as media. `data` is `{ environment,
 * origin, uploaded, rejected }`: `uploaded` is what `uploadMedia()` resolves
 * for the files the site took, and each refusal is `{ file, status, code,
 * detail }`.
 */
export class MediaRejectedError extends UsageError {
    static code = 'MediaRejected';

    constructor(message, data, options) {
        super(message, options);
        this.data = data;
    }
}


/**
 * @typedef {Object} UploadedFile
 * @property {string} file - The path as the caller gave it
 * @property {string} path - Where the site serves it, `/media/…`
 * @property {string} contentType
 * @property {number} size - In bytes
 * @property {boolean} created - False when the site already had the file
 */

/**
 * Uploads each file, in the order given. No request is sent unless every
 * file can be read. An upload can't be undone, but repeating one is safe.
 * @param {Object} args
 * @param {Object} args.client - An `AdminAPIClient` made with the deploy key
 * @param {import('../admin/translate-admin-api-error.js').AdminApiTarget} args.target
 * @param {string[]} [args.files] - Paths, resolved against `cwd`
 * @param {string} args.cwd - The working directory
 * @param {(uploaded: UploadedFile) => void} [args.onUploaded] - Called after each file the site takes, so a run that stops part-way has still reported them
 * @param {import('../file-system.js').FileSystem} [args.fileSystem]
 * @returns {Promise<{environment: string, origin: string, uploaded: UploadedFile[]}>}
 * @throws {MediaRejectedError} When the site refused a file, after every file was sent
 * @throws {UsageError} When no file is given or one can't be read, or the site can't be reached or refuses the deploy key
 */
export async function uploadMedia(args) {
    const {
        client,
        target,
        files = [],
        cwd,
        onUploaded = () => {},
        fileSystem = defaultFileSystem,
    } = args ?? {};

    assert(client, 'uploadMedia() requires an Admin API client');
    assert(
        isNonEmptyString(target?.environment) && isNonEmptyString(target?.origin),
        'uploadMedia() requires a target with an environment and an origin',
    );
    assert(isNonEmptyString(cwd), 'uploadMedia() requires a working directory');

    if (files.length === 0) {
        throw new UsageError('Name each file to upload with --file, such as "--file photo.jpg --file logo.png".');
    }

    await checkFiles(files, { cwd, fileSystem });

    const uploaded = [];
    const rejected = [];

    for (const file of files) {
        // One at a time, so only one file is held in memory.
        // eslint-disable-next-line no-await-in-loop
        const bytes = await readFile(file, { cwd, fileSystem });

        try {
            // eslint-disable-next-line no-await-in-loop
            const media = await client.uploadMedia(bytes);
            const { path: mediaPath, contentType, size, created } = media;
            const record = { file, path: mediaPath, contentType, size, created };

            uploaded.push(record);
            onUploaded(record);
        } catch (error) {
            if (!isFileRefusal(error)) {
                throw translateUploadError(error, target);
            }

            // A platform in front of the app may answer 413 itself, with a
            // body that holds no code or detail.
            rejected.push({
                file,
                status: error.status,
                code: error.apiCode ?? null,
                detail: error.errors?.[0]?.detail ?? null,
            });
        }
    }

    const data = { environment: target.environment, origin: target.origin, uploaded };

    if (rejected.length > 0) {
        throw new MediaRejectedError(renderRejection(rejected, target), { ...data, rejected });
    }

    return data;
}

/**
 * Renders one uploaded file: its path on the site, then the file as given.
 * @param {UploadedFile} uploaded
 * @returns {string}
 */
export function renderUploadedFile(uploaded) {
    return `${ uploaded.path }  ${ uploaded.file }\n`;
}

async function checkFiles(files, context) {
    const problems = [];

    for (const file of files) {
        // eslint-disable-next-line no-await-in-loop
        const problem = await findFileProblem(file, context);

        if (problem) {
            problems.push(`  "${ file }" ${ problem }`);
        }
    }

    if (problems.length > 0) {
        throw new UsageError(`Nothing was uploaded, because of these files:\n${ [ ...new Set(problems) ].join('\n') }`);
    }
}

async function findFileProblem(file, { cwd, fileSystem }) {
    if (!isNonEmptyString(file)) {
        return 'is not a path';
    }

    const filepath = path.resolve(cwd, file);

    try {
        const stats = await fileSystem.stat(filepath);

        if (stats.isDirectory()) {
            return 'is a directory';
        }

        // Checked before the open below, which would wait on a named pipe.
        if (!stats.isFile()) {
            return 'is not a regular file';
        }

        await fileSystem.checkReadable(filepath);
    } catch (error) {
        return describeReadFailure(error);
    }

    return null;
}

async function readFile(file, { cwd, fileSystem }) {
    try {
        return await fileSystem.readBinaryFile(path.resolve(cwd, file));
    } catch (cause) {
        // It could be read a moment ago, so it changed during the run.
        throw new UsageError(`"${ file }" ${ describeReadFailure(cause) }.`, { cause });
    }
}

function describeReadFailure(error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') {
        return 'does not exist';
    }

    return error?.code ? `can't be read (${ error.code })` : 'can\'t be read';
}

function isFileRefusal(error) {
    return error instanceof AdminApiError && (error.status === 413 || error.status === 415);
}

function translateUploadError(error, target) {
    if (error instanceof AdminApiError && error.status === 404) {
        return new ServerUnreachableError(
            `No media endpoint answered at ${ target.origin }, the site origin of the "${ target.environment }" `
            + 'environment. Check that the app running there installs the object-store plugin, and that '
            + `app.environments.${ target.environment }.origin in .kixx/config.json is its site origin.`,
            { cause: error },
        );
    }

    return translateAdminApiError(error, target);
}

function renderRejection(rejected, target) {
    const lines = rejected.map(({ file, status, detail }) => {
        return `  "${ file }" (HTTP ${ status })${ detail ? `: ${ detail }` : '' }`;
    });

    const count = rejected.length === 1 ? '1 file' : `${ rejected.length } files`;

    return `${ capitalize(describeSite(target)) } refused ${ count }:\n${ lines.join('\n') }`;
}
