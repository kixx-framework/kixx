import fs from 'node:fs';
import { describe } from 'kixx-test';
import { assert, assertEqual, isNonEmptyString } from '../../lib/vendor/kixx-assert/mod.js';
import denoManifest from '../../deno.json' with { type: 'json' };
import npmManifest from '../../package.json' with { type: 'json' };
// Conformance tests may read the rest of the repository. Core, plugins, and
// the CLI share one version (D32), and the devkit's test and lint tools are
// installed from the root package.json.
import coreManifest from '../../../kixx/plugin.json' with { type: 'json' };
import rootManifest from '../../../package.json' with { type: 'json' };
import skeletonManifest from '../../templates/project/package.json' with { type: 'json' };
import createKixxManifest from '../../../create-kixx/package.json' with { type: 'json' };


const PLUGINS_DIRECTORY = new URL('../../../plugins/', import.meta.url);

// The one way to change the version (OP1).
const FIX = 'fix: node tools/set-version.js <version>';


describe('versions conformance with the repository', ({ it }) => {

    it('gives the CLI the version of core on npm and JSR', () => {
        assert(isNonEmptyString(coreManifest.version), 'kixx/plugin.json version');
        assertEqual(coreManifest.version, npmManifest.version, `devkit/package.json version; ${ FIX }`);
        assertEqual(coreManifest.version, denoManifest.version, `devkit/deno.json version; ${ FIX }`);
    });

    it('gives create-kixx the version of core and pins kixx-dev to it', () => {
        assertEqual(coreManifest.version, createKixxManifest.version, `create-kixx/package.json version; ${ FIX }`);
        assertEqual(
            coreManifest.version,
            createKixxManifest.dependencies?.['kixx-dev'],
            `create-kixx/package.json dependencies["kixx-dev"]; ${ FIX }`,
        );
    });

    it('gives every plugin the version of core', () => {
        const names = fs.readdirSync(PLUGINS_DIRECTORY, { withFileTypes: true })
            .filter((entry) => entry.isDirectory() && fs.existsSync(new URL(`${ entry.name }/plugin.json`, PLUGINS_DIRECTORY)))
            .map((entry) => entry.name);

        for (const name of names) {
            const manifest = JSON.parse(fs.readFileSync(new URL(`${ name }/plugin.json`, PLUGINS_DIRECTORY), 'utf8'));

            assertEqual(coreManifest.version, manifest.version, `plugins/${ name }/plugin.json version; ${ FIX }`);
        }

        assert(names.length >= 0, `checked ${ names.length } plugin manifests (none is a pass)`);
    });

    // The devkit has no node_modules/ of its own, so its runners resolve
    // these packages from the root's. A different version here would name a
    // tool the suite never ran with.
    it('pins every devkit devDependency to the root version', () => {
        const names = Object.keys(npmManifest.devDependencies ?? {});

        assert(names.length > 0, 'devkit/package.json has devDependencies');

        for (const name of names) {
            assertEqual(
                rootManifest.devDependencies?.[name],
                npmManifest.devDependencies[name],
                `devkit/package.json devDependencies["${ name }"]`,
            );
        }
    });

    // A new project installs these from the skeleton's package.json. The
    // repository's tests and CI ran with the root's versions (R8, TECH-6).
    it('pins every skeleton devDependency to the root version', () => {
        const names = Object.keys(skeletonManifest.devDependencies ?? {});

        assert(names.length > 0, 'templates/project/package.json has devDependencies');

        for (const name of names) {
            assertEqual(
                rootManifest.devDependencies?.[name],
                skeletonManifest.devDependencies[name],
                `templates/project/package.json devDependencies["${ name }"]`,
            );
        }
    });
});
