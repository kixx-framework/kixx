import { describe } from 'kixx-test';
import { assert, assertEqual, assertMatches, assertNotMatches } from '../../../lib/vendor/kixx-assert/mod.js';
import { renderDeployResult } from '../../../lib/cloudflare/render-deploy-result.js';


const HEAD = 'a'.repeat(40);

function makeResult(overrides) {
    return {
        environment: 'production',
        origin: 'https://www.example.com',
        branch: 'main',
        worker: 'my-site',
        dryRun: false,
        mode: 'code',
        window: null,
        buildId: 'build-2',
        previousBuildId: 'build-1',
        sourceRevision: HEAD,
        codeFingerprint: `kxfp1:${ '1'.repeat(64) }`,
        forced: false,
        forceReason: null,
        publish: makePublish(),
        upload: makeUpload(),
        secrets: { inherited: [ 'API_KEY', 'DEPLOY_KEY_HASH' ], extra: [] },
        ...overrides,
    };
}

function makePublish(overrides) {
    return {
        dryRun: false,
        intent: 'prestage',
        releaseId: 'release-new',
        unchanged: false,
        objects: { total: 2, matched: 1, uploaded: 1 },
        unmatchedFiles: [],
        ...overrides,
    };
}

function makeUpload(overrides) {
    return {
        versionId: 'version-2',
        deployed: true,
        readBackFailed: false,
        moduleCount: 212,
        sizeBytes: 1_572_864,
        compatibilityDate: '2026-12-01',
        plainText: [ 'BRANCH', 'BUILD_ID', 'ENVIRONMENT' ],
        durableObjects: [
            { className: 'ContentAddressableIndexStore', bindingName: 'CA_STORE_DURABLE_OBJECT', status: 'present' },
        ],
        ...overrides,
    };
}


describe('cloudflare/render-deploy-result', ({ it }) => {

    it('prints a code deploy in full', () => {
        assertEqual(
            [
                'Deployed code and content, as build "build-2".',
                '',
                'Environment:         production',
                'Site origin:         https://www.example.com',
                'Branch:              main',
                'Worker:              my-site',
                `Commit:              aaaaaaaaaaaa (${ HEAD })`,
                'Build:               build-2',
                'Previous build:      build-1',
                'Worker version:      version-2',
                'Modules:             212 (1.5 MiB)',
                'Compatibility date:  2026-12-01',
                'Release:             release-new',
                'Content objects:     2 total; 1 already stored; 1 uploaded',
                '',
                'Secrets carried over (names only):',
                '  API_KEY',
                '  DEPLOY_KEY_HASH',
                '',
                'Cloudflare takes a few seconds to serve the new build everywhere.',
                '',
            ].join('\n'),
            renderDeployResult(makeResult()),
        );
    });

    it('says a content deploy uploaded no code, and lists no Worker facts', () => {
        const text = renderDeployResult(makeResult({
            mode: 'content',
            buildId: 'build-1',
            upload: null,
            publish: makePublish({ intent: 'publish' }),
        }));

        assertMatches('Published content only, as build "build-1".', text);
        assertMatches('The site is serving this content now. No code was uploaded', text);
        assertNotMatches('Worker version:', text);
        assertNotMatches('Previous build:', text);
        assertNotMatches('Secrets carried over', text);
        assertNotMatches('a few seconds', text);

        const unchanged = renderDeployResult(makeResult({
            mode: 'content',
            upload: null,
            publish: makePublish({ intent: 'publish', unchanged: true }),
        }));

        assertMatches('already pointed at this Release', unchanged);
    });

    it('prints a first deploy, with the Durable Object classes it created', () => {
        const text = renderDeployResult(makeResult({
            mode: 'code-first',
            window: 'first-deploy',
            previousBuildId: null,
            upload: makeUpload({
                durableObjects: [
                    { className: 'ContentAddressableIndexStore', bindingName: 'CA_STORE_DURABLE_OBJECT', status: 'created' },
                ],
            }),
        }));

        assertMatches('Deployed code, then content, as build "build-2".', text);
        assertMatches('Previous build:      none (first deploy)', text);
        assertMatches('Durable Object class created:\n  ContentAddressableIndexStore (CA_STORE_DURABLE_OBJECT)\n', text);
        assertMatches('Cloudflare takes a few seconds to serve the new build everywhere.', text);
    });

    it('prints the classes deleted, those a dry run would delete, and those already gone', () => {
        const upload = (status) => makeUpload({ deletedDurableObjects: [ { className: 'JobQueueStore', status } ] });

        assertMatches(
            'Durable Object class permanently deleted, with everything stored:\n  JobQueueStore\n',
            renderDeployResult(makeResult({ upload: upload('deleted') })),
        );
        assertMatches(
            'Durable Object class the upload would permanently delete, with everything stored:\n  JobQueueStore\n',
            renderDeployResult(makeResult({ dryRun: true, publish: null, upload: upload('pending') })),
        );

        const absent = renderDeployResult(makeResult({ upload: upload('absent') }));

        assertMatches('names JobQueueStore, which the Worker doesn\'t have', absent.replace(/\s+/g, ' '));
        assertNotMatches('permanently', absent);
    });

    it('says what --allow-downtime let through, and nothing when it let nothing through', () => {
        const rolledBack = { runningBuildUnreachable: false, newestVersionNotServed: true, servedVersionId: 'v1', newestVersionId: 'v2' };
        const unanswered = { runningBuildUnreachable: true, newestVersionNotServed: false, servedVersionId: 'v1', newestVersionId: 'v1' };
        const flat = (text) => text.replace(/\s+/g, ' ');

        const none = renderDeployResult(makeResult({ recovery: null }));
        const afterRollback = flat(renderDeployResult(makeResult({ recovery: rolledBack })));
        const recovered = flat(renderDeployResult(makeResult({ mode: 'code-first', window: 'recovery', recovery: unanswered })));
        const both = flat(renderDeployResult(makeResult({
            mode: 'code-first',
            window: 'recovery',
            recovery: { ...rolledBack, runningBuildUnreachable: true },
        })));
        const dryRun = flat(renderDeployResult(makeResult({ dryRun: true, publish: null, recovery: rolledBack })));
        const content = flat(renderDeployResult(makeResult({ mode: 'content', upload: null, recovery: rolledBack })));

        assertEqual(renderDeployResult(makeResult()), none);
        assertNotMatches('--allow-downtime', none);

        assertMatches(
            '--allow-downtime let this deploy go on, though the Worker served version v1, not its newest version (v2). '
            + 'The upload carried the secrets of version v2.',
            afterRollback,
        );
        assertNotMatches('did not answer', afterRollback);

        assertMatches('Deployed code, then content, as build "build-2".', recovered);
        assertMatches(
            '--allow-downtime let this deploy go on, though the running build did not answer. The code went live '
            + 'before its content, and whether this commit contains the commit the site was serving could not be checked.',
            recovered,
        );
        assertNotMatches('newest version', recovered);

        assertMatches('not its newest version (v2)', both);
        assertMatches('though the running build did not answer', both);

        assertMatches(
            '--allow-downtime would let this deploy go on, though the Worker serves version v1, not its newest '
            + 'version (v2). An upload would carry the secrets of version v2.',
            dryRun,
        );
        assertMatches('not its newest version (v2). No code was uploaded.', content);
    });

    it('says first that a dry run is one, and that nothing was written', () => {
        const code = renderDeployResult(makeResult({
            dryRun: true,
            publish: makePublish({ dryRun: true, releaseId: null, objects: { total: 2, matched: 1, uploaded: 1 } }),
            upload: makeUpload({
                versionId: null,
                deployed: false,
                durableObjects: [ { className: 'Jobs', bindingName: 'JOBS', status: 'pending' } ],
            }),
        }));

        assert(code.startsWith('Dry run: this would deploy code and content, as build "build-2".\n'), 'the first line');
        assertMatches('Content objects:     2 total; 1 already stored; 1 to upload', code);
        assertMatches('Durable Object class the upload would create:\n  Jobs (JOBS)', code);
        assertMatches('Secrets the upload would carry over (names only):', code);
        assertMatches('Every check passed. Nothing was written.', code);
        assertNotMatches('Worker version:', code);
        assertNotMatches('Release:', code);
        assertNotMatches('a few seconds', code);

        // The running build could not be asked.
        const first = renderDeployResult(makeResult({
            dryRun: true,
            mode: 'code-first',
            window: 'first-deploy',
            previousBuildId: null,
            publish: null,
            upload: makeUpload({ versionId: null, deployed: false }),
        }));

        assert(first.startsWith('Dry run: this would deploy code, then content, as build "build-2".\n'), 'the first line');
        assertMatches('Every check that can be made before the code is live passed. Nothing was written.', first.replace(/\n/g, ' '));
        assertNotMatches('Content objects:', first);

        const content = renderDeployResult(makeResult({
            dryRun: true,
            mode: 'content',
            upload: null,
            publish: makePublish({ dryRun: true, intent: 'publish' }),
        }));

        assert(content.startsWith('Dry run: this would publish content only, as build "build-2".\n'), 'the first line');
    });

    it('names the secrets the project doesn\'t declare, and what example.env.secrets has to do with it', () => {
        const one = renderDeployResult(makeResult({ secrets: { inherited: [ 'DEPLOY_KEY_HASH', 'OLD' ], extra: [ 'OLD' ] } }));
        const two = renderDeployResult(makeResult({ secrets: { inherited: [ 'A', 'B' ], extra: [ 'A', 'B' ] } }));

        assertMatches('Note: example.env.secrets doesn\'t declare OLD. It is on the Worker, and was carried over as it is.', one.replace(/\n/g, ' '));
        assertMatches('doesn\'t declare A, B. They are on the Worker, and were carried over as they are.', two.replace(/\n/g, ' '));
    });

    it('prints a recorded override, and the files no content rule matched', () => {
        const text = renderDeployResult(makeResult({
            forced: true,
            forceReason: 'the live commit was reverted',
            publish: makePublish({ unmatchedFiles: [ 'templates/README.md' ] }),
        }));

        assertMatches('1 file matches no content rule (information, not a problem):\n  templates/README.md', text);
        assertMatches('Reason: the live commit was reverted', text.replace(/\n/g, ' '));
    });

    it('says when the version is not known, or not the one served', () => {
        const unread = renderDeployResult(makeResult({ upload: makeUpload({ versionId: null, deployed: null, readBackFailed: true }) }));
        const notServed = renderDeployResult(makeResult({ upload: makeUpload({ deployed: false }) })).replace(/\n/g, ' ');

        assertMatches('Worker version:      not known', unread);
        assertMatches('did not answer the read after it', unread);
        assertMatches('Cloudflare does not report the new version as the one it serves', notServed);
        assertMatches('run "kixx-dev deploy -e production" again', notServed);
    });

    it('never wraps a fact, and wraps its sentences', () => {
        const text = renderDeployResult(makeResult({ origin: `https://${ 'long-'.repeat(20) }example.com` }));

        assertMatches(`Site origin:         https://${ 'long-'.repeat(20) }example.com\n`, text);
    });
});
