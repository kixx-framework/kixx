import { JSON_API_CONTENT_TYPE } from '../../../../../kixx/http-router/http-router.js';
import { jsonApiResource } from '../../../../../kixx/publishing-api/json-api.js';
import { listMigrations as listMigrationStatus } from '../list-migrations.js';


/**
 * Lists every declared migration and its status as JSON:API resources.
 * @param {import('../../../../../kixx/context/request-context.js').default} context - Active request context.
 * @param {import('../../../../../kixx/http-router/server-request-interface.js').ServerRequestInterface} _request - Incoming request.
 * @param {import('../../../../../kixx/http-router/server-response.js').default} response - Current response state.
 * @returns {Promise<import('../../../../../kixx/http-router/server-response.js').default>} Migration collection response.
 */
export async function listMigrations(context, _request, response) {
    const migrations = await listMigrationStatus(context);
    const data = migrations.map((migration) => {
        const {
            id,
            owner,
            description,
            status,
            stats,
            batchCount,
            startedBy,
            startedAt,
            completedAt,
            error,
        } = migration;

        return jsonApiResource({
            type: 'Migration',
            id,
            attributes: {
                owner,
                description,
                status,
                stats,
                batchCount,
                startedBy,
                startedAt,
                completedAt,
                error,
            },
        }).data;
    });

    return response.respondWithJSON(
        200,
        { data },
        { contentType: JSON_API_CONTENT_TYPE },
    );
}
