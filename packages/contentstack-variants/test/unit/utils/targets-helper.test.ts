import { expect } from 'chai';
import {
  remapTarget,
  targetFromAudiences,
  audiencesFromTarget,
  legacyAudienceRule,
  countRules,
  RemapContext,
} from '../../../src/utils/targets-helper';
import { toPersonalizeAPIError } from '../../../src/utils/error-helper';

const preset = (ref: string, value: string) => ({
  __type: 'Rule',
  attribute: { __type: 'PresetAttributeReference', ref },
  attributeMatchOptions: { __type: 'StringMatchOptions', value },
  attributeMatchCondition: 'STRING_EQUALS',
  invertCondition: false,
});
const custom = (ref: string) => ({
  __type: 'Rule',
  attribute: { __type: 'CustomAttributeReference', ref },
  attributeMatchOptions: { __type: 'StringMatchOptions', value: 'gold' },
  attributeMatchCondition: 'STRING_EQUALS',
  invertCondition: false,
});
const and = (...rules: any[]) => ({ __type: 'RuleCombination', combinationType: 'AND', rules });

const ctx: RemapContext = {
  attributeMap: { oldA: 'newA' },
  audienceDefs: {
    aud1: { uid: 'aud1', name: 'Mobile visitors', definition: and(preset('DEVICE_TYPE', 'MOBILE'), preset('COUNTRY', 'US')) },
    lytics1: { uid: 'lytics1', name: 'Lytics', source: 'LYTICS' },
  },
};

describe('targets-helper (Personalize V2 targets)', () => {
  it('maps custom attribute refs to the new project and keeps preset rules', () => {
    const result = remapTarget(and(custom('oldA'), preset('COUNTRY', 'IN')), ctx);
    expect(result.target?.rules[0].attribute.ref).to.equal('newA');
    expect(result.target?.rules[1]).to.deep.equal(preset('COUNTRY', 'IN'));
    expect(result.report).to.be.empty;
  });

  it('drops a rule on an attribute that was not created and reports the reach change', () => {
    const result = remapTarget(and(custom('missing'), preset('COUNTRY', 'US')), ctx);
    expect(result.target?.rules).to.have.length(1);
    expect(result.report[0]).to.match(/matches more visitors/);
    expect(result.report.join(' ')).not.to.contain('gold'); // rule values never reported
  });

  it('copies a legacy audience in as its rules (old export into a V2 project)', () => {
    const result = remapTarget(targetFromAudiences(['aud1'], 'AND'), ctx);
    expect(JSON.stringify(result.target)).to.contain('DEVICE_TYPE');
    expect(JSON.stringify(result.target)).not.to.contain('LegacyAudienceReference');
    expect(result.ruleCount).to.equal(2);
  });

  it('negates a NOT-member audience with De Morgan, never on the combination', () => {
    const result = remapTarget(and({ ...legacyAudienceRule('aud1'), invertCondition: true }), ctx);
    const group = result.target?.rules[0];
    expect(group.combinationType).to.equal('OR');
    expect(group.invertCondition).to.equal(undefined);
    expect(group.rules.every((rule: any) => rule.invertCondition === true)).to.equal(true);
  });

  it('returns null for a Lytics-only target', () => {
    const result = remapTarget(targetFromAudiences(['lytics1']), ctx);
    expect(result.target).to.equal(null);
    expect(result.report[0]).to.match(/Lytics/);
  });

  it('returns null over the 50-rule limit, counting nested rules', () => {
    const big = and(...Array.from({ length: 26 }, () => preset('COUNTRY', 'US')), and(...Array.from({ length: 25 }, () => preset('COUNTRY', 'IN'))));
    expect(countRules(big)).to.equal(51);
    expect(remapTarget(big, ctx).target).to.equal(null);
  });

  it('removes groups left empty', () => {
    const result = remapTarget(and(and(custom('missing')), preset('COUNTRY', 'US')), ctx);
    expect(result.target?.rules).to.deep.equal([preset('COUNTRY', 'US')]);
  });

  it('turns a target of plain audience references back into the V1 shape, and refuses inline rules', () => {
    expect(audiencesFromTarget(targetFromAudiences(['a', 'b'], 'OR'))).to.deep.equal({
      audiences: ['a', 'b'],
      audienceCombinationType: 'OR',
    });
    expect(audiencesFromTarget(and(preset('COUNTRY', 'US')))).to.equal(null);
  });

  it('makes nested API errors readable', () => {
    const error = toPersonalizeAPIError(400, { errors: { variants: [{ target: { rules: 'must not be empty' } }] } });
    expect(error).to.be.instanceOf(Error);
    expect(error.status).to.equal(400);
    expect(error.message).to.equal('variants: target: must not be empty');
    expect(error.includes('must not be empty')).to.equal(true);
  });
});
