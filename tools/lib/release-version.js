// Decides whether a pushed tag publishes, and under which npm dist-tag
// (OP4, R13, VER-1). The release workflow runs it before anything else sees
// the tag. Copies of the version are checked by test/versions.test.js in the
// same workflow, not here.
import { parseVersion } from './version-files.js';


// npm reads a dist-tag that looks like a version or range as one, so the
// first prerelease identifier must be a plain lowercase word.
const DIST_TAG_PATTERN = /^[a-z][a-z0-9-]*$/;


// Returns { problems, version, distTag }. Publishes only when problems is
// empty.
export function checkReleaseVersion({ tag, sourceVersion }) {
    const problems = [];

    if (tag !== `v${ sourceVersion }`) {
        problems.push(`the tag ${ JSON.stringify(tag) } must be "v" plus kixx/plugin.json's version: "v${ sourceVersion }"`);
        return { problems, version: null, distTag: null };
    }

    let parsed;
    try {
        parsed = parseVersion(sourceVersion);
    } catch (error) {
        problems.push(error.message);
        return { problems, version: null, distTag: null };
    }

    // PRERELEASE GUARD (S55): stable releases are refused until 7.0.0.
    // S55 removes this block and decides the stable dist-tag.
    if (parsed.prerelease.length === 0) {
        problems.push(`${ sourceVersion }: stable releases are not published until S55 (7.0.0); remove this guard then`);
        return { problems, version: null, distTag: null };
    }
    // END PRERELEASE GUARD

    const distTag = parsed.prerelease[0];

    if (!DIST_TAG_PATTERN.test(distTag)) {
        problems.push(`${ sourceVersion }: the first prerelease identifier ${ JSON.stringify(distTag) } can't be an npm dist-tag; use a lowercase word such as "alpha"`);
        return { problems, version: null, distTag: null };
    }

    return { problems, version: sourceVersion, distTag };
}

// $GITHUB_OUTPUT's format.
export function formatReleaseOutput({ version, distTag }) {
    return `version=${ version }\ndist-tag=${ distTag }\n`;
}
