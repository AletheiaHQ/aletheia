import { isAddress, normalise, pad32, isWalletCode } from '../../src/lib/address';
describe('address', () => {
  it('accepts 40 hex chars with 0x', () => { expect(isAddress('0x' + 'a'.repeat(40))).toBe(true); expect(isAddress('0x' + 'A'.repeat(40))).toBe(true); });
  it('rejects short, long and non-hex input', () => { expect(isAddress('0x123')).toBe(false); expect(isAddress('hello')).toBe(false); expect(isAddress('0x' + 'g'.repeat(40))).toBe(false); expect(isAddress('0x' + 'a'.repeat(41))).toBe(false); });
  it('normalises to trimmed lowercase', () => { expect(normalise('  0xABCDEF' + '0'.repeat(34) + ' ')).toBe('0xabcdef' + '0'.repeat(34)); });
  it('pads an address to a 32-byte topic', () => { expect(pad32('0x' + 'ab'.repeat(20))).toBe('0x' + '0'.repeat(24) + 'ab'.repeat(20)); });
});

describe('isWalletCode', () => {
  it('empty code and EIP-7702 delegations are wallets; contracts are not', () => {
    expect(isWalletCode('0x')).toBe(true);
    expect(isWalletCode('0xef0100000000009b1d0af20d8c6d0a44e162d11f9b8f00')).toBe(true);
    expect(isWalletCode('0x6080604052')).toBe(false);
    expect(isWalletCode('0xef0100abcd')).toBe(false);
  });
});
