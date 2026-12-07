import { describe, it, expect } from 'vitest';
import { parseSupportContacts } from './supportContacts.js';

describe('parseSupportContacts (B12)', () => {
  it('reads name:phone pairs separated by semicolons', () => {
    expect(parseSupportContacts('Tias Mondal:+919062692914; Rounak Jana : +91 98363-07146')).toEqual([
      { name: 'Tias Mondal', phone: '+919062692914' },
      { name: 'Rounak Jana', phone: '+919836307146' },
    ]);
  });

  it('is empty when unset, so the rider app keeps its built-in contacts', () => {
    expect(parseSupportContacts(undefined)).toEqual([]);
    expect(parseSupportContacts('')).toEqual([]);
  });

  it('drops entries without a name or a valid phone', () => {
    expect(parseSupportContacts(':+919062692914;Ops:12;Ops:not-a-number;Desk:+918282070270')).toEqual([
      { name: 'Desk', phone: '+918282070270' },
    ]);
  });
});
