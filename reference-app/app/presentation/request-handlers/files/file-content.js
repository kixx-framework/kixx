import { NotFoundError, OperationalError } from '../../../../kixx/errors/mod.js';
import { getFile } from '../../../transaction-scripts/files/get-file.js';
import { getContentDisposition, getFileEtag } from '../../lib/file-response.js';

/** Serves authenticated admin downloads as private attachments. */
export async function getAdminFileDownload(context, request, response) {
    const file = await getFile(context, request.pathnameParams.fileId);
    if (!file) {
        throw new NotFoundError('File was not found', { code: 'FileNotFound' });
    }
    const object = await context.getCollection('FileContent').get(context, file.content.key);
    if (!object) {
        throw new OperationalError(`File content is unavailable for "${ file.id }"`, {
            code: 'FileContentUnavailable',
        });
    }
    return respondFile(response, request, file, object.body, 200, true);
}

function respondFile(response, request, file, body, status, forceAttachment) {
    const headers = {
        'cache-control': forceAttachment ? 'private, no-store' : 'public, no-cache',
        'content-disposition': getContentDisposition(file, forceAttachment),
        etag: getFileEtag(file),
        'x-content-type-options': 'nosniff',
    };
    const stream = request.isHeadRequest() || status === 304 ? null : body;
    if (stream === null && body?.cancel) {
        void body.cancel();
    }
    return response.respondWithStream(status, stream, {
        contentType: file.content.contentType,
        contentLength: status === 304 ? undefined : file.content.length,
        headers,
    });
}
