import { describe } from 'kixx-test';
import { assertEqual } from '../../../../lib/vendor/kixx-assert/mod.js';
import {
    PLACEHOLDER_MODULE,
    buildPlaceholderUpload,
} from '../../../../lib/cloudflare/provision/worker.js';


describe('cloudflare/provision/worker placeholder', ({ it }) => {
    it('is one ES module whose default fetch answers every request with 503', async () => {
        // Imported as data, to read what it answers; never run in a Worker.
        const placeholder = await import(`data:text/javascript,${ encodeURIComponent(PLACEHOLDER_MODULE) }`);

        assertEqual('default', Object.keys(placeholder).join(','));
        assertEqual('fetch', Object.keys(placeholder.default).join(','));

        for (const request of [ new Request('https://example.com/'), new Request('https://example.com/a/b?c', { method: 'POST' }) ]) {
            // eslint-disable-next-line no-await-in-loop
            const response = await placeholder.default.fetch(request, {}, {});

            assertEqual(503, response.status);
            assertEqual('text/plain; charset=utf-8', response.headers.get('content-type'));
            assertEqual('no-store', response.headers.get('cache-control'));
            // eslint-disable-next-line no-await-in-loop
            assertEqual('This site has not been deployed yet.\n', await response.text());
        }
    });

    it('is uploaded with one secret_text binding per secret, sorted, and nothing else bound', () => {
        const upload = buildPlaceholderUpload({ ZED: 'z', DEPLOY_KEY_HASH: 'h', API_KEY: 'a' });

        assertEqual('placeholder.js', upload.metadata.main_module);
        assertEqual('2026-12-01', upload.metadata.compatibility_date);
        assertEqual('bindings,compatibility_date,main_module', Object.keys(upload.metadata).sort().join(','));
        assertEqual(
            'secret_text:API_KEY,secret_text:DEPLOY_KEY_HASH,secret_text:ZED',
            upload.metadata.bindings.map(({ type, name }) => `${ type }:${ name }`).join(','),
        );
        assertEqual(1, upload.modules.length);
        assertEqual(PLACEHOLDER_MODULE, upload.modules[0].content);
    });
});
