import { describe } from 'kixx-test';
import { assertEqual } from 'kixx-assert';
import {
    compareUtf8,
    getParentPath,
    isAtOrBelow,
    listAncestors,
    selectMaximalPaths,
} from '../../../../../plugins/studio/lib/workspace/paths.js';


const REPLACEMENT = String.fromCodePoint(0xFFFD);
const EMOJI = String.fromCodePoint(0x1F600);


describe('workspace/paths', ({ it }) => {

    it('orders strings by UTF-8 bytes, not UTF-16 code units', () => {
        // UTF-16 puts the surrogate pair (0xD83D...) before U+FFFD.
        assertEqual(-1, Math.sign(compareUtf8(`/${ REPLACEMENT }`, `/${ EMOJI }`)));
        assertEqual(1, Math.sign(compareUtf8(`/${ EMOJI }`, `/${ REPLACEMENT }`)));
        assertEqual(-1, Math.sign(compareUtf8('/a', '/a/b')));
        assertEqual(-1, Math.sign(compareUtf8('/a.txt', '/a/b')));
        assertEqual(0, compareUtf8(`/${ EMOJI }`, `/${ EMOJI }`));
    });

    it('lists ancestors root first and finds parents', () => {
        assertEqual('/,/a,/a/b', listAncestors('/a/b/c').join(','));
        assertEqual('', listAncestors('/').join(','));
        assertEqual('/', getParentPath('/a'));
        assertEqual('/a/b', getParentPath('/a/b/c'));
    });

    it('tests containment by whole names', () => {
        assertEqual(true, isAtOrBelow('/a/b', '/a'));
        assertEqual(true, isAtOrBelow('/a', '/a'));
        assertEqual(false, isAtOrBelow('/ab', '/a'));
        assertEqual(true, isAtOrBelow('/anything', '/'));
    });

    it('keeps only maximal paths, sorted', () => {
        assertEqual('/a,/ab,/c', selectMaximalPaths([ '/c', '/a/x', '/ab', '/a', '/a/y/z', '/c' ]).join(','));
        assertEqual('/', selectMaximalPaths([ '/a', '/' ]).join(','));
        assertEqual('', selectMaximalPaths([]).join(','));
    });
});
