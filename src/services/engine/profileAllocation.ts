/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * Rule H8 ("Doctors in the profile"): controls how nurses' preferred doctors
 * and specialties are enforced across scheduling, validation, manual edits,
 * swaps, and Publish checks.
 *
 *   - HARD ("Must"): prefer in-profile nurses first; outside-profile nurses
 *     are used only as a last resort and need an explicit pairing review
 *     before publishing.
 *   - SOFT ("Try to"): prefer in-profile nurses first; outside-profile
 *     pairings are allowed when needed and reported as a Check warning without
 *     blocking Publish or manual swaps.
 *   - OFF (switched off): preference-based doctor and specialty lists are
 *     ignored so any clinically eligible clinic nurse can work with any doctor.
 *
 * Separate clinical eligibility (`nurse.doctorEligibility`) is always enforced
 * as a hard safety boundary regardless of this rule's setting.
 */

import type { Rule } from '../../types';

/** How the rule is found (matches resolveRule): templateKey, canonical id, and legacy keywords. */
export const PROFILE_ALLOCATION_RULE = {
  key: 'STRICT_PROFILE_ALLOCATION' as const,
  id: 'rule-h8-strict-allocation',
  keywords: ['strict allocation', 'profile allocation', 'allocated specialty'],
};

export type ProfileAllocationMode = 'HARD' | 'SOFT' | 'OFF';

export interface ProfileAllocationSetting {
  rule?: Rule;
  enabled: boolean;
  /** On and set to "Must" (HARD). */
  hard: boolean;
  /** On and set to "Try to" (SOFT). */
  soft: boolean;
  mode: ProfileAllocationMode;
}

/** Finds the canonical or legacy H8 rule in a rule list without importing SchedulingEngine. */
export function findProfileAllocationRule(rules?: readonly Rule[]): Rule | undefined {
  if (!rules || rules.length === 0) return undefined;
  const isCandidate = (r: Rule) => !r.templateKey || r.templateKey === PROFILE_ALLOCATION_RULE.key;
  const byKey = rules.find((r) => r.templateKey === PROFILE_ALLOCATION_RULE.key);
  if (byKey) return byKey;
  const byId = rules.find((r) => r.id === PROFILE_ALLOCATION_RULE.id && isCandidate(r));
  if (byId) return byId;
  return rules.find((r) => {
    if (r.templateKey) return false;
    const nameLower = (r.name || '').toLowerCase();
    return PROFILE_ALLOCATION_RULE.keywords.some((kw) => nameLower.includes(kw));
  });
}

/**
 * Resolves the active "Doctors in the profile" policy.
 * Defaults to enabled + HARD when no rule is configured (backward compatible).
 */
export function profileAllocationSetting(rulesOrRule?: readonly Rule[] | Rule): ProfileAllocationSetting {
  const rule = Array.isArray(rulesOrRule)
    ? findProfileAllocationRule(rulesOrRule)
    : rulesOrRule && typeof rulesOrRule === 'object' && 'id' in rulesOrRule
    ? (rulesOrRule as Rule)
    : undefined;
  const enabled = rule ? rule.enabled !== false : true;
  const mode: ProfileAllocationMode = !enabled ? 'OFF' : rule?.severity === 'SOFT' ? 'SOFT' : 'HARD';
  return {
    rule,
    enabled,
    hard: mode === 'HARD',
    soft: mode === 'SOFT',
    mode,
  };
}
