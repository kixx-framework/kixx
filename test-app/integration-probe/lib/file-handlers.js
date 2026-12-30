// The probe's file routes. Files has no HTTP upload of its own, so these run
// its transaction scripts for the integration suite, one script a route. The
// bytes are read at the plugin's own public route, /files/:fileId.
import { BadRequestError } from '../../../kixx/errors/mod.js';
import {
    FileActionForm,
    UploadFileForm,
    createFile,
    deleteFile,
    publishFile,
    replaceFile,
    unpublishFile,
} from '../../../plugins/object-store/files-mod.js';


/**
 * Creates a File from the request's raw body, unpublished. The file's name is
 * the `filename` query parameter.
 */
export async function postFile(context, request, response) {
    return respondWithFile(response, 201, await createFile(context, readUpload(context, request)));
}

/** Replaces a File's bytes with the request's raw body. */
export async function putFile(context, request, response) {
    const { fileId } = request.pathnameParams;

    return respondWithFile(response, 200, await replaceFile(context, fileId, readUpload(context, request)));
}

export async function postPublishFile(context, request, response) {
    return respondWithFile(response, 200, await publishFile(context, readAction(request)));
}

export async function postUnpublishFile(context, request, response) {
    return respondWithFile(response, 200, await unpublishFile(context, readAction(request)));
}

/** Deletes an unpublished File and its bytes. A published one is a 409. */
export async function deleteFileById(context, request, response) {
    return respondWithFile(response, 200, await deleteFile(context, readAction(request)));
}


function readAction(request) {
    return new FileActionForm({ fileId: request.pathnameParams.fileId });
}

function readUpload(context, request) {
    const contentLength = request.headers.get('content-length');

    if (!/^\d+$/.test(contentLength ?? '')) {
        throw new BadRequestError('An upload needs a Content-Length');
    }

    return new UploadFileForm({
        filename: request.url.searchParams.get('filename'),
        contentLength: Number(contentLength),
        body: request.body,
        maxUploadBytes: context.config.env.FILES.maxUploadBytes,
    });
}

function respondWithFile(response, status, { id, isPublished }) {
    return response.respondWithJSON(status, { id, isPublished });
}
