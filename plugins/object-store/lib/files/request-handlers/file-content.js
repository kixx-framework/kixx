import { OperationalError } from '../../../../../kixx/errors/mod.js';
import matchesIfNoneMatch from '../../../../../kixx/http-router/matches-if-none-match.js';
import { UUID_PATTERN } from '../file-record.js';
import { getContentDisposition, getFileEtag } from '../file-response.js';
import { getFile } from '../transaction-scripts/get-file.js';


const READ_RETRY_LIMIT = 3;

/** Serves published file bytes from the stable public pathname. */
export async function getPublicFile(context, request, response) {
    const fileId = request.pathnameParams.fileId;

    // The document store throws on an id it can't hold, such as one with a
    // control character, and that error would stop a Node.js server.
    if (!UUID_PATTERN.test(fileId)) {
        return respondNotFound(response);
    }

    let file = await getFile(context, fileId);

    if (!file?.isPublished) {
        return respondNotFound(response);
    }

    const etag = getFileEtag(file);
    if (matchesIfNoneMatch(request.headers.get('if-none-match'), etag)) {
        return respondFile(response, request, file, null, 304);
    }

    for (let attempt = 0; attempt <= READ_RETRY_LIMIT; attempt += 1) {
        const object = await context.getCollection('FileContent').get(context, file.content.key);
        if (object) {
            return respondFile(response, request, file, object.body, 200);
        }

        const latest = await getFile(context, fileId);
        if (!latest?.isPublished) {
            return respondNotFound(response);
        }
        if (latest.content.key === file.content.key) {
            break;
        }
        file = latest;
    }

    throw new OperationalError(`Published file content is unavailable for "${ fileId }"`, {
        code: 'FileContentUnavailable',
    });
}

function respondFile(response, request, file, body, status) {
    const headers = {
        'cache-control': 'public, no-cache',
        'content-disposition': getContentDisposition(file),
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

function respondNotFound(response) {
    return response.respondWithUtf8(404, 'Not Found', {
        headers: { 'cache-control': 'no-store' },
    });
}
