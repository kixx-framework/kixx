import { describe } from 'kixx-test';
import { assert, assertEqual } from 'kixx-assert';
import FileActionForm from '../../../../../../plugins/object-store/lib/files/forms/file-action-form.js';
import FileMetadataForm from '../../../../../../plugins/object-store/lib/files/forms/file-metadata-form.js';
import UploadFileForm from '../../../../../../plugins/object-store/lib/files/forms/upload-file-form.js';

function catchError(fn) {
    try {
        fn();
    } catch (error) {
        return error;
    }
    return null;
}

describe('File forms', ({ it }) => {
    it('normalizes blank metadata to null', () => {
        const form = new FileMetadataForm({ title: '  ', description: '' });
        form.validate();
        assertEqual(null, form.title);
        assertEqual(null, form.description);
    });

    it('accepts a zero-byte upload', () => {
        const form = new UploadFileForm({
            filename: 'empty.txt',
            contentType: 'text/plain',
            contentLength: 0,
            body: new ReadableStream({
                start(controller) {
                    controller.close();
                },
            }),
            maxUploadBytes: 50,
        });
        assertEqual(undefined, form.validate());
    });

    it('treats the null body of an empty request as zero bytes', () => {
        const form = new UploadFileForm({
            filename: 'empty.txt',
            contentType: 'text/plain',
            contentLength: 0,
            body: null,
            maxUploadBytes: 50,
        });
        assertEqual(undefined, form.validate());
        assertEqual(0, form.body.byteLength);
    });

    it('still requires a body for a nonzero declared length', () => {
        const form = new UploadFileForm({
            filename: 'missing.txt',
            contentType: 'text/plain',
            contentLength: 5,
            body: null,
            maxUploadBytes: 50,
        });
        const error = catchError(() => form.validate());
        assert(error);
        assertEqual('ValidationError', error.name);
    });

    it('reports configured size violations as payload-too-large errors', () => {
        const form = new UploadFileForm({
            filename: 'large.txt',
            contentType: 'text/plain',
            contentLength: 51,
            body: new Blob([ 'x' ]).stream(),
            maxUploadBytes: 50,
        });
        const error = catchError(() => form.validate());
        assert(error);
        assertEqual(413, error.httpStatusCode);
        assertEqual('FileUploadTooLarge', error.code);
    });

    it('reports metadata beyond its bounds by field', () => {
        const form = new FileMetadataForm({ title: 'x'.repeat(201), description: 5 });
        const error = catchError(() => form.validate());
        assertEqual('ValidationError', error?.name);
        assertEqual('title,description', error.errors.map(({ source }) => source).join(','));
    });

    it('requires a UUID to act on a file', () => {
        assertEqual(undefined, new FileActionForm({ fileId: crypto.randomUUID() }).validate());

        for (const fileId of [ undefined, '', 'report' ]) {
            const error = catchError(() => new FileActionForm({ fileId }).validate());
            assertEqual('ValidationError', error?.name);
            assertEqual('fileId', error.errors[0].source);
        }
    });

    it('takes the type from the filename, and drops the directories', () => {
        const form = new UploadFileForm({ filename: 'C:\\photos\\logo.png', contentType: 'text/html', contentLength: 0 });
        assertEqual('logo.png', form.filename);
        assertEqual('image/png', form.contentType);
    });

    it('is a set of plain classes', () => {
        for (const Form of [ FileActionForm, FileMetadataForm, UploadFileForm ]) {
            assertEqual(Object.prototype, Object.getPrototypeOf(Form.prototype), Form.name);
        }
    });
});
