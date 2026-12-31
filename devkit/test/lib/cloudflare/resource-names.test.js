import { describe } from 'kixx-test';
import { assertEqual } from '../../../lib/vendor/kixx-assert/mod.js';
import {
    PLACEHOLDER_PREFIX,
    isRecordedName,
    placeholderResourceName,
    suggestBucketName,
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

    describe('suggestBucketName()', ({ it }) => {
        const NAMES = { workerName: 'my-site-staging', appName: 'my-site' };

        it('names a bucket after the environment\'s Worker, and a shared one after the app (CF-1)', () => {
            assertEqual('my-site-staging-files', suggestBucketName({ ...NAMES, bucket: 'files', isShared: false }));
            assertEqual('my-site-media', suggestBucketName({ ...NAMES, bucket: 'media', isShared: true }));
        });

        it('makes the suffix from the member name as it does from a config path', () => {
            assertEqual('my-site-staging-monthly-reports', suggestBucketName({ ...NAMES, bucket: 'monthlyReports', isShared: false }));
        });

        it('gives the suffix alone when the name it starts with is not recorded', () => {
            assertEqual('files', suggestBucketName({ appName: 'my-site', bucket: 'files', isShared: false }));
            assertEqual('media', suggestBucketName({ workerName: 'my-site', bucket: 'media', isShared: true }));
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
