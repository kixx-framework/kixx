/**
 * The doc-store plugin's public classes and helpers. App code imports them
 * from `plugins/doc-store/mod.js`, and another plugin from
 * `../doc-store/mod.js`; never from a file inside the plugin, which may move.
 *
 * The services themselves (`DocumentStore`, `DocStoreDatabase`) come from
 * `context.getService()`. The migration transaction scripts are here for an
 * admin interface that runs migrations; they read the `Migration` collection
 * this plugin registers.
 */

export { default as BaseDocumentStoreCollection } from './lib/collections/base-document-store-collection.js';
export { default as BaseDocumentStoreRecord } from './lib/collections/base-document-store-record.js';
export { default as BaseTableCollection } from './lib/collections/base-table-collection.js';
export { default as BaseTableRecord } from './lib/collections/base-table-record.js';
export { default as RetryLimitExceededError } from './lib/collections/retry-limit-exceeded-error.js';
export { default as TableNotReadyError } from './lib/collections/table-not-ready-error.js';

export { sortKeyPrefixRange } from './lib/document-store/document-store.js';
export { default as DocumentAlreadyExistsError } from './lib/document-store/document-already-exists-error.js';
export { default as DocumentNotFoundError } from './lib/document-store/document-not-found-error.js';
export { default as DocumentUniqueIndexViolationError } from './lib/document-store/document-unique-index-violation-error.js';
export { default as InvalidCursorError } from './lib/document-store/invalid-cursor-error.js';
export { default as VersionConflictError } from './lib/document-store/version-conflict-error.js';

export { isIsoDateTime, parseIsoDateTime } from './lib/iso-date-time.js';

export { getMigration } from './lib/migrations/get-migration.js';
export { listMigrations } from './lib/migrations/list-migrations.js';
export { runMigration } from './lib/migrations/run-migration.js';
export { default as RunMigrationForm } from './lib/migrations/run-migration-form.js';
