// Stages the payload kixx-dev carries (CLI-4, A5) into the devkit package:
// core, plugins, and themes under devkit/payload/, and payload/index.json.
// The skeleton ships in devkit/templates/project/ already, so only the
// index names it. The files come from the devkit's own source reader, so
// the package holds exactly what kixx-dev reads from the monorepo.
import fsp from 'node:fs/promises';
import path from 'node:path';

import { sha256HexBytes } from '../../devkit/lib/canonical-hash.js';
import { PAYLOAD_INDEX_PATH, packagePathFor, serializePayloadIndex } from '../../devkit/lib/payload/payload-index.js';


/**
 * Replaces `<devkitDirectory>/payload/` with the payload's core, plugins,
 * and themes, and writes `payload/index.json` listing every logical path,
 * the skeleton's included, with its SHA-256.
 *
 * @param {Object} options
 * @param {import('../../devkit/lib/payload/directory-payload.js').Payload} options.payload - Usually the source payload from locatePayload().
 * @param {string} options.devkitDirectory - Absolute path of the package root.
 * @returns {Promise<{ stagedFiles: string[], indexedFiles: number }>} Staged files as POSIX paths relative to the package root, sorted, and the number of files the index lists.
 */
export async function stageDevkitPayload({ payload, devkitDirectory }) {
    const payloadDirectory = path.join(devkitDirectory, 'payload');

    await fsp.rm(payloadDirectory, { recursive: true, force: true });
    await fsp.mkdir(payloadDirectory, { recursive: true });

    const digests = {};
    const stagedFiles = [];

    for (const logicalPath of await payload.listFiles()) {
        const bytes = await payload.readFile(logicalPath);

        digests[logicalPath] = sha256HexBytes(bytes);

        if (!logicalPath.startsWith('skeleton/')) {
            const packagePath = packagePathFor(logicalPath);
            const destination = path.join(devkitDirectory, ...packagePath.split('/'));

            await fsp.mkdir(path.dirname(destination), { recursive: true });
            await fsp.writeFile(destination, bytes);
            stagedFiles.push(packagePath);
        }
    }

    const indexText = serializePayloadIndex({ kixxVersion: payload.version, files: digests });
    await fsp.writeFile(path.join(devkitDirectory, ...PAYLOAD_INDEX_PATH.split('/')), indexText);
    stagedFiles.push(PAYLOAD_INDEX_PATH);

    return { stagedFiles: stagedFiles.sort(), indexedFiles: Object.keys(digests).length };
}
