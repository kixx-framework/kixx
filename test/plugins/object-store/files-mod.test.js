import { describe } from 'kixx-test';
import { assertEqual } from 'kixx-assert';

import * as files from '../../../plugins/object-store/files-mod.js';
import * as objectStore from '../../../plugins/object-store/mod.js';


describe('object-store files-mod.js', ({ it }) => {
    it('exports the classes and functions of Files, and mod.js none of them (DATA-5)', () => {
        assertEqual([
            'FileActionForm',
            'FileCollection',
            'FileContentCollection',
            'FileMetadataForm',
            'FileRecord',
            'UploadFileForm',
            'createFile',
            'deleteFile',
            'getContentDisposition',
            'getFile',
            'getFileEtag',
            'listFiles',
            'publishFile',
            'replaceFile',
            'unpublishFile',
            'updateFileMetadata',
        ].join('\n'), Object.keys(files).sort().join('\n'));

        assertEqual('', Object.keys(objectStore).filter((name) => Object.hasOwn(files, name)).join(','));
    });
});
