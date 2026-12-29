import { deployKeyActor } from '../../../../../kixx/deploy-key/mod.js';
import { BadRequestError, OperationalError } from '../../../../../kixx/errors/mod.js';
import { JSON_API_CONTENT_TYPE } from '../../../../../kixx/http-router/http-router.js';
import { jsonApiResource } from '../../../../../kixx/publishing-api/json-api.js';
import { assertMediaSize } from '../media-config.js';
import uploadMedia from '../upload-media.js';


/**
 * Stores the request's raw body as media, and answers with its path: 201 when
 * it was stored, 200 when the site already had it. The bytes decide the type,
 * so the request's Content-Type is not read.
 *
 * @param {import('../../../../../kixx/context/request-context.js').default} context
 * @param {import('../../../../../kixx/http-router/server-request-interface.js').ServerRequestInterface} request
 * @param {import('../../../../../kixx/http-router/server-response.js').default} response
 * @returns {Promise<import('../../../../../kixx/http-router/server-response.js').default>}
 * @throws {OperationalError} With status 411 and code `LengthRequired` when there is no Content-Length
 * @throws {BadRequestError} When Content-Length isn't a decimal integer
 * @throws {PayloadTooLargeError} With code `MediaTooLarge` when the declared or the real length is over the limit
 * @throws {UnsupportedMediaTypeError} With code `MediaTypeNotAllowed` when the bytes are not an image of an allowed type
 */
export default async function postMedia(context, request, response) {
    const contentLength = request.headers.get('content-length');

    if (contentLength === null) {
        throw new OperationalError('Media uploads require Content-Length.', {
            expected: true,
            httpStatusCode: 411,
            code: 'LengthRequired',
            name: 'LengthRequiredError',
        });
    }

    if (!/^\d+$/.test(contentLength)) {
        throw new BadRequestError('Content-Length must be a decimal integer.');
    }

    // Refuses a file that is too large before it is read. A declared length can
    // understate the body, so uploadMedia() checks the bytes too.
    assertMediaSize(context, Number(contentLength));

    const media = await uploadMedia(context, await request.arrayBuffer());

    if (media.created) {
        context.logger.info('media uploaded', {
            requestId: context.requestId,
            actor: deployKeyActor(context).id,
            key: media.key,
        });
    }

    return response.respondWithJSON(
        media.created ? 201 : 200,
        jsonApiResource({
            type: 'Media',
            id: media.key,
            attributes: { path: media.path, contentType: media.contentType, size: media.size },
        }),
        { contentType: JSON_API_CONTENT_TYPE },
    );
}
