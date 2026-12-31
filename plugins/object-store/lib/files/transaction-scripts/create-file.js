import { settleFailedWrite, storeContent } from './lib.js';

/** Stores bytes before making a new unpublished file visible. */
export async function createFile(context, form) {
    form.validate();
    const files = context.getCollection('File');
    const id = crypto.randomUUID();
    const content = await storeContent(context, id, form);

    try {
        const record = await files.createFile(context, {
            id,
            title: null,
            description: null,
            isPublished: false,
            content,
        });
        return record.toObject();
    } catch (cause) {
        const saved = await settleFailedWrite(context, id, content.key, 'failed file creation');
        if (saved) {
            return saved.toObject();
        }
        throw cause;
    }
}
