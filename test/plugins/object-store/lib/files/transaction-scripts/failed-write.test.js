// What createFile() and replaceFile() do with the new bytes when the record
// write fails. A database can save a write and still fail to answer.
import { describe } from 'kixx-test';
import { assertEqual } from 'kixx-assert';
import FileRecord from '../../../../../../plugins/object-store/lib/files/file-record.js';
import { createFile } from '../../../../../../plugins/object-store/lib/files/transaction-scripts/create-file.js';
import { replaceFile } from '../../../../../../plugins/object-store/lib/files/transaction-scripts/replace-file.js';


const FILE_ID = '3d3805fa-f652-4c5d-a62a-ce24e36e696a';

function makeContent(key) {
    return {
        key,
        filename: 'report.txt',
        contentType: 'text/plain',
        length: 3,
        etag: 'etag',
        generation: 'a88a54e6-4208-4af8-a86d-98dfca8a332d',
    };
}

function makeRecord(id, content) {
    return FileRecord.forWrite({
        type: 'File',
        id,
        sortKey: 'stable',
        attributes: {
            title: null,
            description: null,
            isPublished: false,
            originalUploadedAt: '2026-09-10T12:00:00.000Z',
            content,
        },
    });
}

// A database whose write throws `cause` after `write` changed `state.record`,
// or left it alone, and whose reads after that throw `readError` when given.
function makeContext(options) {
    const { record = null, write, cause, readError } = options;

    const state = { record, deleted: [], logged: [] };
    let hasWritten = false;

    const collections = {
        File: {
            async getFile() {
                if (hasWritten && readError) {
                    throw readError;
                }
                // A copy, as a database gives.
                return state.record && makeRecord(state.record.id, state.record.get('content'));
            },
            async createFile(_context, { id, content }) {
                hasWritten = true;
                write(state, makeRecord(id, content));
                throw cause;
            },
            async updateWithRetry(_context, updated) {
                hasWritten = true;
                write(state, makeRecord(updated.id, updated.get('content')));
                throw cause;
            },
        },
        FileContent: {
            async create() {
                return makeContent('new-content');
            },
            async delete(_context, key) {
                state.deleted.push(key);
            },
        },
    };

    return {
        state,
        context: {
            getCollection: (name) => collections[name],
            logger: { error: (message, info, error) => state.logged.push({ message, info, error }) },
        },
    };
}

async function run(fn) {
    try {
        return { result: await fn() };
    } catch (error) {
        return { error };
    }
}

const form = { validate() {}, body: null };

const scripts = {
    createFile: {
        makeStored: () => null,
        run: (context) => createFile(context, form),
        displaced: '',
    },
    replaceFile: {
        makeStored: () => makeRecord(FILE_ID, makeContent('old-content')),
        run: (context) => replaceFile(context, FILE_ID, form),
        displaced: 'old-content',
    },
};


describe('a File record write that fails', ({ describe }) => {
    for (const [ name, script ] of Object.entries(scripts)) {
        describe(name, ({ it }) => {
            it('finishes as a success when the write was saved, and keeps the new bytes (DATA-5)', async () => {
                const { context, state } = makeContext({
                    record: script.makeStored(),
                    cause: new Error('the reply was lost'),
                    write(database, record) {
                        database.record = record;
                    },
                });

                const { result, error } = await run(() => script.run(context));

                assertEqual(undefined, error);
                assertEqual('new-content', result.content.key);
                assertEqual(script.displaced, state.deleted.join(','));
            });

            it('deletes the new bytes and throws the error when the write was not saved', async () => {
                const cause = new Error('the write was refused');
                const { context, state } = makeContext({ record: script.makeStored(), cause, write() {} });

                const { error } = await run(() => script.run(context));

                assertEqual(cause, error);
                assertEqual('new-content', state.deleted.join(','));
            });

            it('keeps the bytes, logs, and throws the first error when the record can\'t be read', async () => {
                const cause = new Error('the reply was lost');
                const readError = new Error('the database is away');
                const { context, state } = makeContext({ record: script.makeStored(), cause, readError, write() {} });

                const { error } = await run(() => script.run(context));

                assertEqual(cause, error);
                assertEqual('', state.deleted.join(','));
                assertEqual(1, state.logged.length);
                assertEqual('new-content', state.logged[0].info.key);
                assertEqual(readError, state.logged[0].error);
            });
        });
    }

    describe('replaceFile, when another replacement was saved since', ({ it }) => {
        it('deletes its own bytes only', async () => {
            const cause = new Error('the reply was lost');
            const { context, state } = makeContext({
                record: scripts.replaceFile.makeStored(),
                cause,
                write(database) {
                    database.record = makeRecord(FILE_ID, makeContent('other-content'));
                },
            });

            const { error } = await run(() => scripts.replaceFile.run(context));

            assertEqual(cause, error);
            assertEqual('new-content', state.deleted.join(','));
        });
    });
});
