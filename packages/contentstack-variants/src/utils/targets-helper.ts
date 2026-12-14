/**
 * Personalize V2 targets (TRD sections 4, 5 and 7).
 *
 * A V2 target is a tree of `RuleCombination` (AND / OR) and `Rule` nodes. Import has to rewrite it for
 * the new project: custom attribute uids change, legacy audiences can't be created in a V2 project (their
 * rules are copied in instead) and Lytics rules can't be carried.
 *
 * Every function here is pure: no API calls, no logging. Callers log the returned report lines.
 * Rule values are never put in a report line (privacy).
 */

export const LEGACY_AUDIENCE_REF = 'LEGACY_PERSONALIZE_AUDIENCE';
export const DEFAULT_RULE_LIMIT = 50;

export type TargetNode = Record<string, any>;

export interface AudienceDefinition {
  uid?: string;
  name?: string;
  source?: string;
  definition?: TargetNode;
}

export interface RemapContext {
  /** old custom attribute uid → new uid */
  attributeMap: Record<string, string>;
  /** old audience uid → exported audience (from audiences.json) */
  audienceDefs: Record<string, AudienceDefinition>;
  ruleLimit?: number;
}

export interface RemapResult {
  target: TargetNode | null;
  report: string[];
  ruleCount: number;
}

const isCombination = (node: TargetNode) => node?.__type === 'RuleCombination';

/** Leaf rules, nested ones included (the API's 50-rule limit counts these). */
export function countRules(node: TargetNode | null | undefined): number {
  if (!node) return 0;
  if (!isCombination(node)) return 1;
  return (node.rules || []).reduce((total: number, rule: TargetNode) => total + countRules(rule), 0);
}

/**
 * NOT (a AND b) = (NOT a) OR (NOT b). Never put invertCondition on a RuleCombination: the API accepts it
 * and silently drops it, so the rule would mean the opposite.
 */
export function negate(node: TargetNode): TargetNode {
  if (isCombination(node)) {
    return {
      ...node,
      combinationType: node.combinationType === 'AND' ? 'OR' : 'AND',
      rules: (node.rules || []).map(negate),
    };
  }
  return { ...node, invertCondition: !node.invertCondition };
}

const reachEffect = (combinationType: string) =>
  combinationType === 'OR' ? 'it now matches fewer visitors' : 'it now matches more visitors';

/** Rewrite one target for the new project. Returns null when nothing usable is left or the target is too big. */
export function remapTarget(target: TargetNode | null | undefined, ctx: RemapContext): RemapResult {
  const report: string[] = [];
  const ruleLimit = ctx.ruleLimit ?? DEFAULT_RULE_LIMIT;
  if (!target || !isCombination(target)) return { target: null, report, ruleCount: 0 };

  const audienceStack: string[] = [];

  const walk = (combination: TargetNode): TargetNode => {
    const rules: TargetNode[] = [];
    for (const rule of combination.rules || []) {
      if (isCombination(rule)) {
        const inner = walk(rule);
        if (inner.rules.length) rules.push(inner);
        continue;
      }
      const type = rule?.attribute?.__type;
      if (type === 'PresetAttributeReference') {
        rules.push(rule);
      } else if (type === 'CustomAttributeReference') {
        const newRef = ctx.attributeMap[rule.attribute.ref];
        if (newRef) {
          rules.push({ ...rule, attribute: { ...rule.attribute, ref: newRef } });
        } else {
          report.push(`a rule on custom attribute ${rule.attribute.ref} was dropped (attribute not created); ${reachEffect(combination.combinationType)}`);
        }
      } else if (type === 'LegacyAudienceReference') {
        const audienceUid = rule?.attributeMatchOptions?.value;
        const audience = ctx.audienceDefs[audienceUid];
        if (!audience) {
          report.push(`a rule on audience ${audienceUid} was dropped (audience not in the export); ${reachEffect(combination.combinationType)}`);
        } else if (String(audience.source || '').toUpperCase() === 'LYTICS') {
          report.push(`Lytics audience "${audience.name}" was dropped (Lytics rules can't be carried); ${reachEffect(combination.combinationType)}`);
        } else if (audienceStack.includes(audienceUid)) {
          report.push(`audience "${audience.name}" refers to itself; the rule was dropped`);
        } else if (!audience.definition || !isCombination(audience.definition)) {
          report.push(`audience "${audience.name}" has no rules; the rule was dropped`);
        } else {
          audienceStack.push(audienceUid);
          let copied = walk(audience.definition);
          audienceStack.pop();
          if (copied.rules.length) {
            if (rule.invertCondition) copied = negate(copied);
            rules.push(copied);
            report.push(`audience "${audience.name}" was copied in as rules${rule.invertCondition ? ' (negated)' : ''}`);
          } else {
            report.push(`audience "${audience.name}" had no rules left; ${reachEffect(combination.combinationType)}`);
          }
        }
      } else if (type === 'LyticsAttributeReference') {
        report.push(`a Lytics rule was dropped (Lytics rules can't be carried); ${reachEffect(combination.combinationType)}`);
      } else {
        report.push(`a rule of unknown type ${type} was dropped`);
      }
    }
    return { ...combination, rules };
  };

  const remapped = walk(target);
  if (!remapped.rules.length) {
    report.push('no rules were left');
    return { target: null, report, ruleCount: 0 };
  }
  const ruleCount = countRules(remapped);
  if (ruleCount > ruleLimit) {
    report.push(`${ruleCount} rules is over the API limit of ${ruleLimit}`);
    return { target: null, report, ruleCount };
  }
  return { target: remapped, report, ruleCount };
}

/** A rule that points at a legacy audience (how V2 keeps references to V1 audiences). */
export function legacyAudienceRule(audienceUid: string, invertCondition = false): TargetNode {
  return {
    __type: 'Rule',
    attribute: { __type: 'LegacyAudienceReference', ref: LEGACY_AUDIENCE_REF },
    attributeMatchCondition: 'IS_MEMBER_OF',
    attributeMatchOptions: { __type: 'AudienceMatchOptions', value: audienceUid },
    invertCondition,
  };
}

/** Old (audience-based) shape → a V2 target made of legacy audience references (TRD section 5). */
export function targetFromAudiences(audienceUids: string[], combinationType?: string): TargetNode | null {
  if (!audienceUids?.length) return null;
  return {
    __type: 'RuleCombination',
    combinationType: combinationType === 'OR' ? 'OR' : 'AND',
    rules: audienceUids.map((uid) => legacyAudienceRule(uid)),
  };
}

/**
 * V2 target → old audience shape, possible only when the target is a flat list of legacy audience
 * references (TRD section 7). Returns null when the target holds anything else (inline rules).
 */
export function audiencesFromTarget(
  target: TargetNode | null | undefined,
): { audiences: string[]; audienceCombinationType: string } | null {
  if (!target || !isCombination(target) || !target.rules?.length) return null;
  const audiences: string[] = [];
  for (const rule of target.rules) {
    if (rule?.attribute?.__type !== 'LegacyAudienceReference' || rule.invertCondition) return null;
    audiences.push(rule.attributeMatchOptions?.value);
  }
  return { audiences, audienceCombinationType: target.combinationType === 'OR' ? 'OR' : 'AND' };
}
