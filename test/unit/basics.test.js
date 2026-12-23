'use strict';

const { expect } = require('chai');
const { segmentsFromName, uniqueId, cleanSegment } = require('../../lib/ids');
const { flatten, int64ToNumber } = require('../../lib/flatten');
const { iobToScalar, scalarToIob, kindOfDataType } = require('../../lib/convert');
const { DataType } = require('node-opcua-client');

describe('IDs', () => {
    it('entfernt verbotene Zeichen und Punkte', () => {
        expect(cleanSegment('A.b c*')).to.equal('A_b_c_');
        expect(cleanSegment('')).to.equal('_');
    });
    it('legt Array-Elemente unter das Array', () => {
        expect(segmentsFromName('Werte[3]')).to.deep.equal(['Werte', '3']);
        expect(segmentsFromName('M[1][2]')).to.deep.equal(['M', '1', '2']);
    });
    it('vergibt keine ID doppelt', () => {
        const used = new Set();
        expect([uniqueId(used, 'a'), uniqueId(used, 'a')]).to.deep.equal(['a', 'a_2']);
    });
});

describe('flatten', () => {
    it('löst verschachtelte Objekte und Arrays bis zum letzten Element auf', () => {
        const list = flatten({ a: 1, b: { c: [true, false] }, d: [{ e: 'x' }] });
        expect(list.map(i => `${i.path.join('.')}=${i.value}`)).to.deep.equal(['a=1', 'b.c.0=true', 'b.c.1=false', 'd.0.e=x']);
    });
    it('rechnet 64-Bit-Werte um', () => {
        expect(int64ToNumber([0, 5], true)).to.equal(5);
        expect(int64ToNumber([0xffffffff, 0xfffffffb], true)).to.equal(-5);
        expect(int64ToNumber([1, 0], false)).to.equal(4294967296);
    });
});

describe('Werte', () => {
    it('ordnet Typen zu', () => {
        expect(kindOfDataType(DataType.Boolean)).to.equal('boolean');
        expect(kindOfDataType(DataType.Float)).to.equal('number');
        expect(kindOfDataType(DataType.String)).to.equal('string');
    });
    it('wandelt zum Schreiben', () => {
        expect(iobToScalar(DataType.Int16, '12.6')).to.equal(13);
        expect(iobToScalar(DataType.Boolean, 'true')).to.equal(true);
        expect(scalarToIob(DataType.Int64, iobToScalar(DataType.Int64, -5))).to.equal(-5);
    });
});
