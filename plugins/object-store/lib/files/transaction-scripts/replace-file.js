import { cleanupContent, requireFile, settleFailedWrite, storeContent, translateMissingFile } from './lib.js';

/** Commits a fresh content reference while preserving every unrelated field. */
export async function replaceFile(context, fileId, form) {
    form.validate();
    const files = context.getCollection('File');
    const existing = await requireFile(context, fileId);
    const content = await storeContent(context, fileId, form);
    let displacedKey = existing.get('content').key;
    let record;

    try {
        existing.set('content', content);
        record = await files.updateWithRetry(context, existing, (latest) => {
            displacedKey = latest.get('content').key;
            return latest.set('content', content);
        });
    } catch (cause) {
        record = await settleFailedWrite(context, fileId, content.key, 'failed file replacement');
        if (!record) {
            throw translateMissingFile(cause, fileId);
        }
    }

    await cleanupContent(context, displacedKey, 'file replacement');
    return record.toObject();
}
