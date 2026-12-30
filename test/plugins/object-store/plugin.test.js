import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

import { describe } from 'kixx-test';
import { assertEqual } from 'kixx-assert';

import { validatePluginManifest } from '../../../kixx/tooling/plugin-manifest.js';
import { readInstallation } from '../../../kixx/tooling/generate-project-files.js';
import { createProjectFileSystem } from '../../../kixx/adapters/node/tooling/lib/project-file-system.js';


// The repository root is a project: core in kixx/, the plugins in plugins/.
const REPOSITORY_DIRECTORY = fileURLToPath(new URL('../../../', import.meta.url));
const MANIFEST_FILE = fileURLToPath(new URL('../../../plugins/object-store/plugin.json', import.meta.url));


describe('object-store plugin manifest', ({ it }) => {
    it('validates with core\'s validator', () => {
        const manifest = JSON.parse(fs.readFileSync(MANIFEST_FILE, 'utf8'));
        const validated = validatePluginManifest(manifest, {
            file: 'plugins/object-store/plugin.json',
            directoryName: 'object-store',
        });

        assertEqual('ObjectStore', validated.services.join(','));
        assertEqual('', validated.dependencies.join(','), 'needs no other plugin');
        assertEqual(0, validated.secrets.length, 'declares no secret');
        assertEqual('/media media,/admin-api/v1/media admin-api-media', validated.routes.map(({ mount, name }) => `${ mount } ${ name }`).join(','));
    });

    it('adds Files only when doc-store is installed (DATA-5)', () => {
        const { whenInstalled, ...rest } = JSON.parse(fs.readFileSync(MANIFEST_FILE, 'utf8'));

        assertEqual('doc-store', Object.keys(whenInstalled).join(','));
        assertEqual(
            JSON.stringify({ lifecycle: [ './files-plugin.js' ], routes: [ { module: './files-routes.js', mount: '/files', name: 'files' } ] }),
            JSON.stringify(whenInstalled['doc-store']),
        );
        assertEqual(false, JSON.stringify(rest).includes('./files-'));
    });

    it('declares its buckets in config, with media shared (DATA-2, PLUG-1, CF-1)', async () => {
        const installation = await readInstallation({ fileSystem: createProjectFileSystem(REPOSITORY_DIRECTORY) });
        const { node, cloudflare } = installation.targets;

        assertEqual(
            JSON.stringify([ { owner: 'object-store', configMap: 'OBJECT_STORE.buckets', shared: [ 'media' ] } ]),
            JSON.stringify(installation.r2Buckets),
        );
        assertEqual(
            JSON.stringify({ path: 'data/object-store', buckets: { files: {}, media: { path: 'data/media' } } }),
            JSON.stringify(node.configDefaults.OBJECT_STORE),
        );
        assertEqual(
            JSON.stringify({ buckets: { files: { bindingName: 'FILES_BUCKET' }, media: { bindingName: 'MEDIA_BUCKET' } } }),
            JSON.stringify(cloudflare.configDefaults.OBJECT_STORE),
        );
    });

    it('takes files up to 50 MB into the files bucket by default, on both targets (DATA-5)', async () => {
        const { targets } = await readInstallation({ fileSystem: createProjectFileSystem(REPOSITORY_DIRECTORY) });

        for (const { configDefaults } of [ targets.node, targets.cloudflare ]) {
            assertEqual(JSON.stringify({ bucket: 'files', maxUploadBytes: 50 * 1024 * 1024 }), JSON.stringify(configDefaults.FILES));
        }
    });

    it('allows five image types up to 10 MB by default, on both targets (STU-22)', async () => {
        const { targets } = await readInstallation({ fileSystem: createProjectFileSystem(REPOSITORY_DIRECTORY) });

        for (const { configDefaults } of [ targets.node, targets.cloudflare ]) {
            assertEqual(10 * 1024 * 1024, configDefaults.MEDIA.maxUploadBytes);
            assertEqual('image/jpeg,image/png,image/webp,image/gif,image/avif', configDefaults.MEDIA.allowedTypes.join(','));
        }
    });
});
