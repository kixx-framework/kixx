import { describe } from 'kixx-test';
import { assertEqual } from '../../../lib/vendor/kixx-assert/mod.js';
import {
    PLACEHOLDER_PREFIX,
    isRecordedName,
    placeholderResourceName,
    suggestResourceName,
} from '../../../lib/cloudflare/resource-names.js';


describe('cloudflare/resource-names', ({ describe }) => {

    describe('suggestResourceName()', ({ it }) => {
        it('joins the Worker\'s name and the config path, lowercased and hyphenated', () => {
            assertEqual('my-site-document-store', suggestResourceName({ workerName: 'my-site', configPath: 'DOCUMENT_STORE' }));
            assertEqual('my-site-staging-key-value-store', suggestResourceName({ workerName: 'my-site-staging', configPath: 'KEY_VALUE_STORE' }));
        });

        it('puts a hyphen at each dot, underscore, and lowercase-to-uppercase boundary of the path', () => {
            assertEqual('w-content-store-kv-namespace', suggestResourceName({ workerName: 'w', configPath: 'CONTENT_STORE.kvNamespace' }));
            assertEqual('w-notes-v2-database', suggestResourceName({ workerName: 'w', configPath: 'NOTES.v2Database' }));
        });

        it('gives the suffix alone when the Worker has no name or a placeholder', () => {
            assertEqual('document-store', suggestResourceName({ workerName: undefined, configPath: 'DOCUMENT_STORE' }));
            assertEqual('document-store', suggestResourceName({ workerName: '', configPath: 'DOCUMENT_STORE' }));
            assertEqual('document-store', suggestResourceName({ workerName: 42, configPath: 'DOCUMENT_STORE' }));
            assertEqual('document-store', suggestResourceName({ workerName: 'replace-with-worker-name', configPath: 'DOCUMENT_STORE' }));
        });
    });

    describe('placeholderResourceName()', ({ it }) => {
        it('is replace-with-<suffix>-name, which provisioning reads as not recorded', () => {
            assertEqual('replace-with-document-store-name', placeholderResourceName('DOCUMENT_STORE'));
            assertEqual('replace-with-notes-kv-namespace-name', placeholderResourceName('NOTES.kvNamespace'));
            assertEqual(false, isRecordedName(placeholderResourceName('DOCUMENT_STORE')));
        });
    });

    describe('isRecordedName()', ({ it }) => {
        it('is true for a non-empty string that is not a placeholder', () => {
            assertEqual(true, isRecordedName('my-site'));
            assertEqual(false, isRecordedName(`${ PLACEHOLDER_PREFIX }worker-name`));
            assertEqual(false, isRecordedName(''));
            assertEqual(false, isRecordedName(null));
            assertEqual(false, isRecordedName(undefined));
            assertEqual(false, isRecordedName({ name: 'my-site' }));
        });
    });
});
