import { describe } from 'kixx-test';
import { assert, assertEqual } from 'kixx-assert';

import { checkReleaseVersion, formatReleaseOutput } from '../../tools/lib/release-version.js';


describe('checkReleaseVersion (VER-1)', ({ it }) => {

    it('accepts v plus a prerelease version and derives the dist-tag', () => {
        const result = checkReleaseVersion({ tag: 'v7.0.0-alpha.0', sourceVersion: '7.0.0-alpha.0' });

        assertEqual(0, result.problems.length);
        assertEqual('7.0.0-alpha.0', result.version);
        assertEqual('alpha', result.distTag);
    });

    it('takes the dist-tag from the first prerelease identifier', () => {
        assertEqual('rc', checkReleaseVersion({ tag: 'v7.0.0-rc.2', sourceVersion: '7.0.0-rc.2' }).distTag);
        assertEqual('beta', checkReleaseVersion({ tag: 'v7.1.0-beta', sourceVersion: '7.1.0-beta' }).distTag);
    });

    it('refuses a tag without the v prefix', () => {
        const { problems } = checkReleaseVersion({ tag: '7.0.0-alpha.0', sourceVersion: '7.0.0-alpha.0' });

        assertEqual(1, problems.length);
        assert(problems[0].includes('"v7.0.0-alpha.0"'), problems[0]);
    });

    it('refuses a tag that differs from the version', () => {
        const { problems } = checkReleaseVersion({ tag: 'v7.0.0-alpha.1', sourceVersion: '7.0.0-alpha.0' });

        assertEqual(1, problems.length);
        assert(problems[0].includes('"v7.0.0-alpha.1"'), problems[0]);
    });

    it('refuses a stable version until S55', () => {
        const { problems } = checkReleaseVersion({ tag: 'v7.0.0', sourceVersion: '7.0.0' });

        assertEqual(1, problems.length);
        assert(problems[0].includes('stable releases are not published until S55'), problems[0]);
    });

    it('refuses a numeric or uppercase first prerelease identifier', () => {
        for (const version of [ '7.0.0-1', '7.0.0-Alpha.1', '7.0.0-1alpha' ]) {
            const { problems } = checkReleaseVersion({ tag: `v${ version }`, sourceVersion: version });
            assertEqual(1, problems.length, version);
        }
    });

    it('refuses a version that is not semver', () => {
        const { problems } = checkReleaseVersion({ tag: 'v7.0.0+build', sourceVersion: '7.0.0+build' });
        assertEqual(1, problems.length);
    });

    it('formats GITHUB_OUTPUT lines', () => {
        assertEqual('version=7.0.0-alpha.0\ndist-tag=alpha\n', formatReleaseOutput({ version: '7.0.0-alpha.0', distTag: 'alpha' }));
    });
});
