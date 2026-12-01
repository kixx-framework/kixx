// A Kixx version is a SemVer 2.0.0 version with an optional prerelease and no
// build metadata, which npm drops. Numeric identifiers have no leading zeros.
const NUMERIC = '(?:0|[1-9][0-9]*)';
const PRERELEASE_IDENTIFIER = `(?:${ NUMERIC }|[0-9]*[A-Za-z-][0-9A-Za-z-]*)`;

const VERSION_PATTERN = new RegExp(
    `^${ NUMERIC }\\.${ NUMERIC }\\.${ NUMERIC }(?:-${ PRERELEASE_IDENTIFIER }(?:\\.${ PRERELEASE_IDENTIFIER })*)?$`,
);


export function isSemanticVersion(value) {
    return typeof value === 'string' && VERSION_PATTERN.test(value);
}

/**
 * Throws an Error naming the value and an example unless it is a version
 * such as 7.0.0 or 7.0.0-alpha.1. A leading "v", build metadata, and
 * surrounding whitespace are refused.
 */
export function assertSemanticVersion(value) {
    if (!isSemanticVersion(value)) {
        throw new Error(
            `${ JSON.stringify(value) } is not a version; use MAJOR.MINOR.PATCH with an optional prerelease, such as 7.0.0-alpha.1`,
        );
    }
}

/**
 * Splits a valid version into its MAJOR.MINOR.PATCH and its prerelease
 * identifiers (an empty array when it has none).
 */
export function parseSemanticVersion(value) {
    assertSemanticVersion(value);

    const dash = value.indexOf('-');
    const core = dash === -1 ? value : value.slice(0, dash);
    const prerelease = dash === -1 ? [] : value.slice(dash + 1).split('.');

    return { core, prerelease };
}
