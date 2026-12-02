import { describe } from 'kixx-test';
import { assert, assertEqual, isNonEmptyString } from '../lib/vendor/kixx-assert/mod.js';
import denoManifest from '../deno.json' with { type: 'json' };
import npmManifest from '../package.json' with { type: 'json' };


describe('package manifests', ({ it }) => {

    it('publish the same version to npm and JSR', () => {
        assert(isNonEmptyString(denoManifest.version), 'deno.json version');
        assertEqual(denoManifest.version, npmManifest.version, 'package.json version');
    });

    it('install the kixx-dev executable from kixx-dev.js on both registries', () => {
        assertEqual('kixx-dev', npmManifest.name, 'package.json name');
        assertEqual('@kixx/dev', denoManifest.name, 'deno.json name');
        assertEqual('./kixx-dev.js', npmManifest.bin?.['kixx-dev'], 'package.json bin["kixx-dev"]');
        assertEqual(1, Object.keys(npmManifest.bin ?? {}).length, 'package.json bin has one executable');
        // The default export is what `deno run jsr:@kixx/dev` resolves.
        assertEqual('./kixx-dev.js', denoManifest.exports?.['.'], 'deno.json exports["."]');
    });

    it('ship the entry point in both published file lists', () => {
        assert(npmManifest.files?.includes('kixx-dev.js'), 'package.json files has kixx-dev.js');
        assert(denoManifest.publish?.include?.includes('kixx-dev.js'), 'deno.json publish.include has kixx-dev.js');
        // --version reads deno.json, so npm must ship it too.
        assert(npmManifest.files?.includes('deno.json'), 'package.json files has deno.json');
    });

    // create-kixx runs the CLI in process through `kixx-dev/cli`. JSR has
    // no create-kixx, so its exports stay the bin alone.
    it('export the CLI runner to npm only, and ship it on both registries', () => {
        assertEqual('./cli.js', npmManifest.exports?.['./cli'], 'package.json exports["./cli"]');
        assertEqual(1, Object.keys(npmManifest.exports ?? {}).length, 'package.json exports has one entry');
        assertEqual('.', Object.keys(denoManifest.exports ?? {}).join(','), 'deno.json exports has only "."');
        // kixx-dev.js imports cli.js, so both registries ship it.
        assert(npmManifest.files?.includes('cli.js'), 'package.json files has cli.js');
        assert(denoManifest.publish?.include?.includes('cli.js'), 'deno.json publish.include has cli.js');
    });

    // CLI-4: the payload is git-ignored, staged by
    // tools/stage-devkit-payload.js. npm's `files` overrides the package's
    // .gitignore; JSR needs the negated exclude to publish a git-ignored path.
    it('ship the staged payload in both published file lists', () => {
        assert(npmManifest.files?.includes('payload/'), 'package.json files has payload/');
        assert(denoManifest.publish?.include?.includes('payload/'), 'deno.json publish.include has payload/');
        assert(denoManifest.publish?.exclude?.includes('!payload/'), 'deno.json publish.exclude has !payload/');
    });

    // JSR rewrites the import specifiers of published JavaScript, so the
    // skeleton ships only as staged payload files, never from templates/.
    it('leave the skeleton source out of both published file lists', () => {
        assert(!npmManifest.files?.some((entry) => entry.startsWith('templates')), 'package.json files has no templates/');
        assert(
            !denoManifest.publish?.include?.some((entry) => entry.startsWith('templates')),
            'deno.json publish.include has no templates/',
        );
    });

    // Third-party runtime code is vendored under lib/vendor/. Dev tools come
    // from package.json devDependencies on both runtimes.
    it('declare no runtime dependencies', () => {
        assertEqual(undefined, npmManifest.dependencies, 'package.json dependencies');
        assertEqual(undefined, denoManifest.imports, 'deno.json imports');
    });

    it('leave tests out of both published file lists', () => {
        const npmFiles = npmManifest.files ?? [];
        const denoIncludes = denoManifest.publish?.include ?? [];
        const denoExcludes = denoManifest.publish?.exclude ?? [];

        assert(npmFiles.length > 0, 'package.json files is set');
        assert(!npmFiles.some(isTestPath), 'package.json files includes test/');
        assert(!denoIncludes.some(isTestPath), 'deno.json publish.include includes test/');
        assert(denoExcludes.includes('test/'), 'deno.json publish.exclude has test/');
    });
});


function isTestPath(entry) {
    return /^(?:\.\/)?test(?:\/|$)/.test(entry);
}
