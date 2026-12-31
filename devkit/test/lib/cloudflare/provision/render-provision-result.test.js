import { describe } from 'kixx-test';
import { assertEqual, assertMatches } from '../../../../lib/vendor/kixx-assert/mod.js';
import { renderProvisionResult } from '../../../../lib/cloudflare/provision/render-provision-result.js';


function makeResult(overrides) {
    return {
        environment: 'production',
        accountId: '0123456789abcdef0123456789abcdef',
        worker: { name: 'my-site', action: 'verified' },
        kvNamespaces: [
            { owner: 'kixx', config: 'KEY_VALUE_STORE', bindingName: 'KEY_VALUE_STORE', namespaceName: 'my-site-kv', namespaceId: 'a', action: 'adopted' },
        ],
        durableObjects: [
            { owner: 'kixx', className: 'Present', config: 'A', bindingName: 'PRESENT', status: 'present' },
            { owner: 'search', className: 'Pending', config: 'B', bindingName: 'PENDING', status: 'pending' },
        ],
        secrets: {
            deployKeyHash: 'set',
            deployKeySource: 'generated',
            set: [ { name: 'API_KEY', source: 'prompt' } ],
            unchangedFromFile: [],
            optionalNotSet: [],
            extra: [],
            versionId: null,
            deployed: null,
            readBackFailed: false,
        },
        workersDev: { url: 'https://my-site.acme.workers.dev', action: 'verified' },
        customDomain: { hostname: 'www.example.com', zoneName: 'example.com', action: 'attached' },
        origin: { value: 'https://www.example.com', action: 'unchanged' },
        files: [ { path: 'cloudflare-config.jsonc', action: 'updated' } ],
        nextSteps: [ 'Commit the changed files:\n    git add cloudflare-config.jsonc\n    git commit -m "Provision"' ],
        warnings: [ 'Something to read.' ],
        ...overrides,
    };
}


describe('cloudflare/provision/renderProvisionResult()', ({ it }) => {
    it('prints each item with its action, the files, the next steps, and the notes', () => {
        assertEqual(
            [
                'The "production" environment on Cloudflare account',
                '0123456789abcdef0123456789abcdef:',
                '',
                'Item                          Name                              Action',
                'Worker                        my-site                           verified',
                'KV namespace KEY_VALUE_STORE  my-site-kv                        adopted',
                'Durable Object PRESENT        Present                           verified',
                'Durable Object PENDING        Pending                           created when the code is first deployed',
                'Secret                        DEPLOY_KEY_HASH                   set, from a new key saved in .kixx/secrets.json',
                'Secret                        API_KEY                           set, from the prompt',
                'workers.dev                   https://my-site.acme.workers.dev  verified',
                'Custom domain                 www.example.com                   attached',
                'Site origin                   https://www.example.com           verified',
                '',
                'Files:',
                '  updated  cloudflare-config.jsonc',
                '',
                'Next:',
                '',
                'Commit the changed files:',
                '    git add cloudflare-config.jsonc',
                '    git commit -m "Provision"',
                '',
                'Note: Something to read.',
                '',
            ].join('\n'),
            renderProvisionResult(makeResult()),
        );
    });

    it('prints a row for each D1 database after the KV namespaces', () => {
        const text = renderProvisionResult(makeResult({
            d1Databases: [
                { owner: 'doc-store', config: 'DOCUMENT_STORE', bindingName: 'DOCUMENT_STORE', databaseName: 'my-site-document-store', databaseId: 'u', action: 'created' },
            ],
        }));

        assertMatches(/KV namespace KEY_VALUE_STORE +my-site-kv +adopted\nD1 database DOCUMENT_STORE +my-site-document-store +created\n/, text);
    });

    it('prints a row for each R2 bucket after the D1 databases, and says which is shared', () => {
        const text = renderProvisionResult(makeResult({
            r2Buckets: [
                { bindingName: 'FILES_BUCKET', bucketName: 'my-site-files', shared: false, action: 'created' },
                { bindingName: 'MEDIA_BUCKET', bucketName: 'my-site-media', shared: true, action: 'verified' },
            ],
        }));

        assertMatches(/R2 bucket FILES_BUCKET +my-site-files +created\nR2 bucket MEDIA_BUCKET +my-site-media +verified, shared by every environment\n/, text);
    });

    it('says when no file changed, and prints no next steps when there are none', () => {
        const text = renderProvisionResult(makeResult({ files: [], nextSteps: [], warnings: [], customDomain: null }));

        assertEqual(true, text.includes('\n\nNo file changed.\n'));
        assertEqual(false, text.includes('Next:'));
        assertEqual(false, text.includes('Custom domain'));
    });
});
