import { isSemanticVersion, parseSemanticVersion } from './semantic-version.js';


// `latest` would point every plain install at a prerelease. npm refuses a tag
// that is a valid semver range, and `x` is the only lowercase word that is.
const RESERVED_IDENTIFIERS = Object.freeze([ 'latest', 'x' ]);

/**
 * The npm dist-tag a version publishes under: `latest` for a release, else
 * the first prerelease identifier (`alpha` for 7.0.0-alpha.1). Throws when
 * that identifier isn't lowercase letters only, because it names no sensible
 * tag, and when it is `latest` (a prerelease must never move it) or `x` (a
 * semver range, which npm refuses as a tag).
 */
export function distTagFor(version) {
    const { prerelease } = parseSemanticVersion(version);

    if (prerelease.length === 0) {
        return 'latest';
    }

    const [ identifier ] = prerelease;

    if (!/^[a-z]+$/.test(identifier)) {
        throw new Error(
            `${ version } has the prerelease identifier "${ identifier }", which names no dist-tag; start the prerelease with lowercase letters only, such as 7.0.0-alpha.1`,
        );
    }

    if (RESERVED_IDENTIFIERS.includes(identifier)) {
        throw new Error(
            `${ version } has the prerelease identifier "${ identifier }", which can't be a prerelease dist-tag; use another, such as 7.0.0-alpha.1`,
        );
    }

    return identifier;
}

/**
 * Checks a release tag against the version manifests. `manifests` lists
 * { path, field, value } (readVersionFields()). Returns
 * { version, distTag, problems }; the tag is good when problems is empty.
 */
export function checkReleaseTag({ tag, manifests }) {
    const problems = [];
    const version = typeof tag === 'string' && tag.startsWith('v') ? tag.slice(1) : null;

    if (version === null || !isSemanticVersion(version)) {
        problems.push(`${ JSON.stringify(tag) } is not a release tag; use v plus the version, such as v7.0.0-alpha.1`);
        return { version: null, distTag: null, problems };
    }

    let distTag = null;

    try {
        distTag = distTagFor(version);
    } catch (error) {
        problems.push(error.message);
    }

    for (const { path, field, value } of manifests) {
        if (value !== version) {
            problems.push(`${ path } ${ field } is ${ JSON.stringify(value) }, not ${ version }`);
        }
    }

    return { version, distTag, problems };
}
