/**
 * The public classes and functions of Files. App code imports them from
 * `plugins/object-store/files-mod.js`, and another plugin from
 * `../object-store/files-mod.js`; never from a file inside the plugin, which
 * may move.
 *
 * It imports the doc-store plugin, so a project without doc-store can't load
 * it. That is why it is not part of `mod.js`.
 */

export { default as FileCollection } from './lib/files/file-collection.js';
export { default as FileContentCollection } from './lib/files/file-content-collection.js';
export { default as FileRecord } from './lib/files/file-record.js';

export { createFile } from './lib/files/transaction-scripts/create-file.js';
export { deleteFile } from './lib/files/transaction-scripts/delete-file.js';
export { getFile } from './lib/files/transaction-scripts/get-file.js';
export { listFiles } from './lib/files/transaction-scripts/list-files.js';
export { publishFile } from './lib/files/transaction-scripts/publish-file.js';
export { replaceFile } from './lib/files/transaction-scripts/replace-file.js';
export { unpublishFile } from './lib/files/transaction-scripts/unpublish-file.js';
export { updateFileMetadata } from './lib/files/transaction-scripts/update-file-metadata.js';

export { default as FileActionForm } from './lib/files/forms/file-action-form.js';
export { default as FileMetadataForm } from './lib/files/forms/file-metadata-form.js';
export { default as UploadFileForm } from './lib/files/forms/upload-file-form.js';

export { getContentDisposition, getFileEtag } from './lib/files/file-response.js';
