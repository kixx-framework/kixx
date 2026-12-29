import { NotFoundError } from '../../../../../kixx/errors/mod.js';
import matchesIfNoneMatch from '../../../../../kixx/http-router/matches-if-none-match.js';
import { IMMUTABLE_CACHE_CONTROL } from '../../../../../kixx/static-assets/static-asset-request-handler.js';
import { MEDIA_BUCKET, MEDIA_TYPES } from '../media-types.js';


const FILENAME_PATTERN = new RegExp(`^([0-9a-f]{64})\\.(${ MEDIA_TYPES.map(({ extension }) => extension).join('|') })$`);


/**
 * Serves one media file at `/media/<sha256>.<ext>`. The name is the object's
 * key, so a stored hash under another extension is not found.
 *
 * @param {import('../../../../../kixx/context/request-context.js').default} context
 * @param {import('../../../../../kixx/http-router/server-request-interface.js').ServerRequestInterface} request
 * @param {import('../../../../../kixx/http-router/server-response.js').default} response
 * @returns {Promise<import('../../../../../kixx/http-router/server-response.js').default>}
 * @throws {NotFoundError} When the name can't be media, or nothing is stored under it
 */
export default async function getMedia(context, request, response) {
    const { filename } = request.pathnameParams;
    const [ , sha256, extension ] = FILENAME_PATTERN.exec(filename) ?? [];

    if (!sha256) {
        throw notFound(request);
    }

    const store = context.getService('ObjectStore');
    const etag = `"${ sha256 }"`;
    const isNotModified = matchesIfNoneMatch(request.headers.get('if-none-match'), etag);
    const needsBody = !isNotModified && !request.isHeadRequest();

    const object = needsBody
        ? await store.get(context, MEDIA_BUCKET, filename)
        : await store.head(context, MEDIA_BUCKET, filename);

    if (!object) {
        throw notFound(request);
    }

    response.setHeader('etag', etag);
    response.setHeader('cache-control', IMMUTABLE_CACHE_CONTROL);
    response.setHeader('x-content-type-options', 'nosniff');

    if (isNotModified) {
        return response.respondWithStream(304, null);
    }

    const { contentType } = MEDIA_TYPES.find((type) => type.extension === extension);

    return response.respondWithStream(200, needsBody ? object.body : null, {
        contentType,
        contentLength: object.contentLength,
    });
}

function notFound(request) {
    return new NotFoundError(`Media not found: ${ request.url.pathname }`);
}
