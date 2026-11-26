import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SchedulingEngine } from '../../src/services/engine/SchedulingEngine';
import { createSchedulingObjective } from '../../src/services/engine/schedulingObjective';
import { assignmentCanCoverDoctor } from '../../src/services/engine/assignmentPresence';
import { listProblem } from '../../src/services/engine/assignmentChecks';
import { checkSwap } from '../../src/services/engine/handMoveChecks';
import { isLastResortShift } from '../../src/services/engine/lastResort';
import { profileAllocationSetting } from '../../src/services/engine/profileAllocation';
import { ScheduleValidator } from '../../src/services/validation/ScheduleValidator';
import { pendingAllocationReviews, publicationReport } from '../../src/services/publish/publicationChecks';
import { allocationAssessment } from '../../src/services/reports/rosterReview';
import { cellLookupsOf, cellViewOf } from '../../src/components/workbook/grid/cellView';
import type { Assignment, Doctor, DoctorSession, Rule } from '../../src/types';
import { ANNUAL_LEAVE, makeLeave, makeNurse, makeSchedule, SENIOR } from './fixtures';

const FULL = { id: 'd-full', name: '9-9', acronym: '9-9', startTime: '09:00', endTime: '21:00', color: '#000', active: true };
const PEDS = { id: 'sp-peds', name: 'Pediatrics', code: 'PEDS' };
const ENT = { id: 'sp-ent', name: 'ENT', code: 'ENT' };
const DR_PEDS: Doctor = { id: 'doc-peds', fullName: 'Dr Peds', specialtyIds: [PEDS.id], weeklyPattern: [], active: true };
const DR_ENT: Doctor = { id: 'doc-ent', fullName: 'Dr Ent', specialtyIds: [ENT.id], weeklyPattern: [], active: true };

const BASE_RULES: Rule[] = [
  { id: 'rule-nurse-clinic', name: 'NC', templateKey: 'DEDICATED_NURSE_CLINIC', enabled: false, severity: 'SOFT', value: 0 },
  { id: 'rule-nurse-plus-one', name: 'Plus one', templateKey: 'MIN_ADDITIONAL_NURSE_OVER_DOCTORS', enabled: false, severity: 'SOFT', value: 0 },
  { id: 'rule-h1', name: 'Senior', templateKey: 'SENIOR_ON_DUTY', enabled: false, severity: 'SOFT', value: 0 },
  { id: 'rule-h2', name: 'Maximum consecutive shifts', templateKey: 'MAX_CONSECUTIVE_DAYS', enabled: true, severity: 'HARD', value: 14 },
] as unknown as Rule[];

const rulesWithProfile = (enabled: boolean, severity: 'HARD' | 'SOFT' = 'HARD'): Rule[] => [
  ...BASE_RULES,
  {
    id: 'rule-h8-strict-allocation',
    name: 'Strict Profile Allocation (Doctors/Specialties)',
    templateKey: 'STRICT_PROFILE_ALLOCATION',
    enabled,
    severity,
  } as Rule,
];

const sessionFor = (doctor: Doctor, date: string): DoctorSession =>
  ({
    id: `s-${doctor.id}-${date}`,
    doctorId: doctor.id,
    date,
    startTime: '09:00',
    endTime: '21:00',
    specialtyId: doctor.specialtyIds[0],
    source: 'PATTERN',
    cancelled: false,
  }) as DoctorSession;

test('profileAllocationSetting resolves default, HARD, SOFT, OFF, and legacy keyword rules', () => {
  assert.equal(profileAllocationSetting(undefined).mode, 'HARD');
  assert.equal(profileAllocationSetting([]).mode, 'HARD');
  assert.equal(profileAllocationSetting(rulesWithProfile(true, 'HARD')).mode, 'HARD');
  assert.equal(profileAllocationSetting(rulesWithProfile(true, 'SOFT')).mode, 'SOFT');
  assert.equal(profileAllocationSetting(rulesWithProfile(false, 'HARD')).mode, 'OFF');
  assert.equal(
    profileAllocationSetting([{ id: 'legacy-1', name: 'Strict allocation by specialty', enabled: true, severity: 'SOFT' } as Rule]).mode,
    'SOFT'
  );
});

test('validator, coverage presence, and Publish checks adapt to HARD, SOFT, and OFF while keeping clinical eligibility strict', () => {
  const date = '2026-11-03';
  const amy = makeNurse('amy', { preferences: [{ kind: 'SPECIALTY', refId: ENT.id, rank: 1 }] });
  const restricted = makeNurse('zara', {
    preferences: [{ kind: 'SPECIALTY', refId: ENT.id, rank: 1 }],
    doctorEligibility: { doctorIds: [], specialtyIds: [ENT.id], reviewedBy: 'Lead', reviewedAt: '2026-10-01T00:00:00Z' },
  });
  const schedule = makeSchedule({ startDate: date, endDate: date, hoursTargetFullTime: 12 });
  const sess = sessionFor(DR_PEDS, date);
  const manualAmy: Assignment = {
    id: 'm-amy', scheduleId: schedule.id, nurseId: 'amy', date, dutyWindowId: FULL.id,
    kind: 'DOCTOR', doctorId: DR_PEDS.id, locked: false, source: 'MANUAL',
  };
  const manualRestricted: Assignment = { ...manualAmy, id: 'm-zara', nurseId: 'zara' };
  const refs = (rules: Rule[]) => ({ doctors: [DR_PEDS, DR_ENT], specialties: [PEDS, ENT], sessions: [sess], rules });

  // HARD: unreviewed manual outside-profile shift is an ERROR, does not cover doctor, blocks Publish
  const hardRules = rulesWithProfile(true, 'HARD');
  assert.equal(assignmentCanCoverDoctor(manualAmy, { nurses: [amy], roles: [], doctors: [DR_PEDS], specialties: [PEDS, ENT], sessions: [sess], rules: hardRules, leaveEntries: [] }, DR_PEDS.id), false);
  const hardReport = ScheduleValidator.validate(schedule, [manualAmy], [amy], [SENIOR], [FULL] as any, [sess], [], [], [], hardRules, [], [PEDS, ENT], [DR_PEDS]);
  assert.equal(hardReport.findings.find(f => f.id.startsWith('h8-doctor-allocation'))?.severity, 'ERROR');
  assert.equal(pendingAllocationReviews([manualAmy], [amy], refs(hardRules)).length, 1);
  assert.ok(publicationReport(hardReport, [manualAmy], [amy], refs(hardRules)).errorCount > 0);

  // SOFT: manual outside-profile shift covers doctor, emits WARN only, does NOT block Publish
  const softRules = rulesWithProfile(true, 'SOFT');
  assert.equal(assignmentCanCoverDoctor(manualAmy, { nurses: [amy], roles: [], doctors: [DR_PEDS], specialties: [PEDS, ENT], sessions: [sess], rules: softRules, leaveEntries: [] }, DR_PEDS.id), true);
  const softReport = ScheduleValidator.validate(schedule, [manualAmy], [amy], [SENIOR], [FULL] as any, [sess], [], [], [], softRules, [], [PEDS, ENT], [DR_PEDS]);
  assert.equal(softReport.findings.find(f => f.id.startsWith('h8-doctor-allocation'))?.severity, 'WARN');
  assert.ok(!softReport.findings.some(f => f.id.startsWith('unassigned-session')));
  assert.equal(pendingAllocationReviews([manualAmy], [amy], refs(softRules)).length, 0);
  assert.equal(publicationReport(softReport, [manualAmy], [amy], refs(softRules)).errorCount, 0);
  assert.equal(allocationAssessment(manualAmy, amy, refs(softRules)).exceptionReview, 'NOT_REQUIRED');

  // OFF: manual outside-profile shift covers doctor, emits NO H8 findings, does NOT block Publish
  const offRules = rulesWithProfile(false, 'HARD');
  assert.equal(assignmentCanCoverDoctor(manualAmy, { nurses: [amy], roles: [], doctors: [DR_PEDS], specialties: [PEDS, ENT], sessions: [sess], rules: offRules, leaveEntries: [] }, DR_PEDS.id), true);
  const offReport = ScheduleValidator.validate(schedule, [manualAmy], [amy], [SENIOR], [FULL] as any, [sess], [], [], [], offRules, [], [PEDS, ENT], [DR_PEDS]);
  assert.equal(offReport.findings.filter(f => f.id.startsWith('h8-')).length, 0);
  assert.ok(!offReport.findings.some(f => f.id.startsWith('unassigned-session')));
  assert.equal(pendingAllocationReviews([manualAmy], [amy], refs(offRules)).length, 0);
  assert.equal(publicationReport(offReport, [manualAmy], [amy], refs(offRules)).errorCount, 0);
  assert.equal(allocationAssessment(manualAmy, amy, refs(offRules)).allowedByProfile, true);

  // Separate clinical eligibility stays strictly enforced even when the rule is OFF
  assert.equal(assignmentCanCoverDoctor(manualRestricted, { nurses: [restricted], roles: [], doctors: [DR_PEDS], specialties: [PEDS, ENT], sessions: [sess], rules: offRules, leaveEntries: [] }, DR_PEDS.id), false);
  const eligReport = ScheduleValidator.validate(schedule, [manualRestricted], [restricted], [SENIOR], [FULL] as any, [sess], [], [], [], offRules, [], [PEDS, ENT], [DR_PEDS]);
  assert.equal(eligReport.findings.find(f => f.id.startsWith('h8-doctor-allocation'))?.severity, 'ERROR');
  assert.ok(publicationReport(eligReport, [manualRestricted], [restricted], refs(offRules)).errorCount > 0);
  assert.equal(allocationAssessment(manualRestricted, restricted, refs(offRules)).exceptionReview, 'NOT_PERMITTED');
});

test('SchedulingEngine respects HARD last resort, SOFT fallback without last-resort stamp, OFF preference-free pairing, and strict clinical eligibility', async () => {
  const date = '2026-11-03';
  const noor = makeNurse('noor', { preferences: [{ kind: 'SPECIALTY', refId: PEDS.id, rank: 1 }] });
  const amy = makeNurse('amy', { preferences: [{ kind: 'SPECIALTY', refId: ENT.id, rank: 1 }] });
  const schedule = makeSchedule({ startDate: date, endDate: date, hoursTargetFullTime: 12 });
  const leave = [makeLeave({ nurseId: 'noor', startDate: date, endDate: date })];
  const sess = sessionFor(DR_PEDS, date);

  // SOFT: assigns amy without LAST_RESORT_NOTE, validator shows WARN and Publish passes
  const softRules = rulesWithProfile(true, 'SOFT');
  const softGen = await SchedulingEngine.generate(
    schedule, 'GENERATE_ALL', [], [noor, amy], [SENIOR], [FULL], [], [PEDS, ENT], [sess], [], leave, softRules,
    undefined, [], [DR_PEDS], [ANNUAL_LEAVE]
  );
  assert.equal(softGen.assignments.length, 1);
  assert.equal(softGen.assignments[0].nurseId, 'amy');
  assert.equal(isLastResortShift(softGen.assignments[0]), false);
  const softVal = ScheduleValidator.validate(schedule, softGen.assignments, [noor, amy], [SENIOR], [FULL] as any, [sess], leave, [], [], softRules, [], [PEDS, ENT], [DR_PEDS], [ANNUAL_LEAVE]);
  assert.equal(softVal.errorCount, 0);
  assert.equal(softVal.findings.find(f => f.id.startsWith('h8-'))?.severity, 'WARN');
  assert.equal(publicationReport(softVal, softGen.assignments, [noor, amy], { doctors: [DR_PEDS], specialties: [PEDS, ENT], sessions: [sess], rules: softRules }).errorCount, 0);

  // OFF: assigns amy without LAST_RESORT_NOTE and zero H8 findings
  const offRules = rulesWithProfile(false, 'HARD');
  const offGen = await SchedulingEngine.generate(
    schedule, 'GENERATE_ALL', [], [noor, amy], [SENIOR], [FULL], [], [PEDS, ENT], [sess], [], leave, offRules,
    undefined, [], [DR_PEDS], [ANNUAL_LEAVE]
  );
  assert.equal(offGen.assignments.length, 1);
  assert.equal(offGen.assignments[0].nurseId, 'amy');
  assert.equal(isLastResortShift(offGen.assignments[0]), false);
  const offVal = ScheduleValidator.validate(schedule, offGen.assignments, [noor, amy], [SENIOR], [FULL] as any, [sess], leave, [], [], offRules, [], [PEDS, ENT], [DR_PEDS], [ANNUAL_LEAVE]);
  assert.equal(offVal.findings.filter(f => f.id.startsWith('h8-')).length, 0);
  assert.equal(offVal.errorCount, 0);

  // OFF with clinical eligibility: never assigns clinically ineligible nurse
  const ineligible = makeNurse('inelig', {
    preferences: [{ kind: 'SPECIALTY', refId: ENT.id, rank: 1 }],
    doctorEligibility: { doctorIds: [], specialtyIds: [ENT.id], reviewedBy: 'Lead', reviewedAt: '2026-10-01T00:00:00Z' },
  });
  const eligGen = await SchedulingEngine.generate(
    schedule, 'GENERATE_ALL', [], [ineligible], [SENIOR], [FULL], [], [PEDS, ENT], [sess], [], [], offRules,
    undefined, [], [DR_PEDS], [ANNUAL_LEAVE]
  );
  assert.equal(eligGen.assignments.filter(a => a.doctorId === DR_PEDS.id).length, 0);

  // Objective preferencePenalty for doctor preferences is zero when OFF and non-zero when SOFT/HARD
  const shiftAmy: Assignment = {
    id: 'obj-amy', scheduleId: schedule.id, nurseId: 'amy', date, dutyWindowId: FULL.id,
    kind: 'DOCTOR', doctorId: DR_PEDS.id, locked: false, source: 'GENERATED',
  };
  const softObj = createSchedulingObjective({
    schedule, nurses: [noor, amy], seniorityLevels: [SENIOR], dutyWindows: [FULL] as any, sessions: [sess],
    leaveEntries: [], locks: [], roles: [], rules: softRules, specialties: [PEDS, ENT], doctors: [DR_PEDS],
  });
  const offObj = createSchedulingObjective({
    schedule, nurses: [noor, amy], seniorityLevels: [SENIOR], dutyWindows: [FULL] as any, sessions: [sess],
    leaveEntries: [], locks: [], roles: [], rules: offRules, specialties: [PEDS, ENT], doctors: [DR_PEDS],
  });
  assert.ok(softObj.score([shiftAmy]).preferencePenalty > 0);
  assert.equal(offObj.score([shiftAmy]).preferencePenalty, 0);
});

test('listProblem, checkSwap, and cellView respect HARD, SOFT, and OFF settings', () => {
  const date = '2026-11-03';
  const noor = makeNurse('noor', { preferences: [{ kind: 'SPECIALTY', refId: PEDS.id, rank: 1 }] });
  const amy = makeNurse('amy', { preferences: [{ kind: 'SPECIALTY', refId: ENT.id, rank: 1 }] });
  const restricted = makeNurse('zara', {
    preferences: [{ kind: 'SPECIALTY', refId: ENT.id, rank: 1 }],
    doctorEligibility: { doctorIds: [], specialtyIds: [ENT.id], reviewedBy: 'Lead', reviewedAt: '2026-10-01T00:00:00Z' },
  });
  const schedule = makeSchedule({ startDate: date, endDate: date, hoursTargetFullTime: 12 });
  const sessPeds = sessionFor(DR_PEDS, date);
  const sessEnt = sessionFor(DR_ENT, date);
  const shiftNoor: Assignment = { id: 'a1', scheduleId: schedule.id, nurseId: 'noor', date, dutyWindowId: FULL.id, kind: 'DOCTOR', doctorId: DR_PEDS.id, locked: false, source: 'GENERATED' };
  const shiftAmy: Assignment = { id: 'a2', scheduleId: schedule.id, nurseId: 'amy', date, dutyWindowId: FULL.id, kind: 'DOCTOR', doctorId: DR_ENT.id, locked: false, source: 'GENERATED' };
  const shiftOutsideAmy: Assignment = { ...shiftAmy, doctorId: DR_PEDS.id };
  const shiftOutsideRestricted: Assignment = { ...shiftOutsideAmy, id: 'a3', nurseId: 'zara' };

  const makeSwap = (rules: Rule[]) => {
    const checkRoster = (list: Assignment[]) => ScheduleValidator.validate(
      schedule, list, [noor, amy], [SENIOR], [FULL] as any, [sessPeds, sessEnt], [], [], [], rules, [], [PEDS, ENT], [DR_PEDS, DR_ENT]
    ).findings;
    return checkSwap({
      assignments: [shiftNoor, shiftAmy],
      shiftA: shiftNoor,
      shiftB: shiftAmy,
      ctx: { nurses: [noor, amy], dutyWindows: [FULL] as any, leaveEntries: [], locks: [], roles: [], rules, doctors: [DR_PEDS, DR_ENT], specialties: [PEDS, ENT], sessions: [sessPeds, sessEnt] },
      checkRoster,
      before: checkRoster([shiftNoor, shiftAmy]),
    });
  };

  // HARD: listProblem flags outside-profile, swap requires exception
  const hardRules = rulesWithProfile(true, 'HARD');
  assert.ok(listProblem({ assignments: [shiftOutsideAmy], nurses: [amy], dutyWindows: [FULL] as any, leaveEntries: [], locks: [], roles: [], rules: hardRules, doctors: [DR_PEDS], specialties: [PEDS, ENT], sessions: [sessPeds] }, shiftOutsideAmy));
  const hardSwap = makeSwap(hardRules);
  assert.equal(hardSwap.ok, false);
  assert.equal(hardSwap.exceptionOnly, true);

  // SOFT: listProblem is null, swap succeeds with soft Check warnings
  const softRules = rulesWithProfile(true, 'SOFT');
  assert.equal(listProblem({ assignments: [shiftOutsideAmy], nurses: [amy], dutyWindows: [FULL] as any, leaveEntries: [], locks: [], roles: [], rules: softRules, doctors: [DR_PEDS], specialties: [PEDS, ENT], sessions: [sessPeds] }, shiftOutsideAmy), null);
  const softSwap = makeSwap(softRules);
  assert.equal(softSwap.ok, true);
  assert.equal(softSwap.exceptionOnly, false);
  assert.ok(softSwap.checks.length > 0);

  // OFF: listProblem is null, swap succeeds with zero warnings
  const offRules = rulesWithProfile(false, 'HARD');
  assert.equal(listProblem({ assignments: [shiftOutsideAmy], nurses: [amy], dutyWindows: [FULL] as any, leaveEntries: [], locks: [], roles: [], rules: offRules, doctors: [DR_PEDS], specialties: [PEDS, ENT], sessions: [sessPeds] }, shiftOutsideAmy), null);
  const offSwap = makeSwap(offRules);
  assert.equal(offSwap.ok, true);
  assert.equal(offSwap.exceptionOnly, false);
  assert.equal(offSwap.checks.length, 0);

  // cellView hides preference mismatch when OFF, keeps it when SOFT/HARD, and always shows clinical eligibility mismatch
  const day = { dateStr: date, day: 3, weekday: 2, isWeekend: false, isToday: false };
  const hardLookups = cellLookupsOf({ dutyWindows: [FULL] as any, doctors: [DR_PEDS, DR_ENT], roles: [], specialties: [PEDS, ENT], leaveTypes: [], sessions: [sessPeds], rules: hardRules });
  const offLookups = cellLookupsOf({ dutyWindows: [FULL] as any, doctors: [DR_PEDS, DR_ENT], roles: [], specialties: [PEDS, ENT], leaveTypes: [], sessions: [sessPeds], rules: offRules });
  assert.equal(cellViewOf({ nurse: amy, day, assignment: shiftOutsideAmy, problems: [], problemsMustFix: false }, hardLookups).mismatch, true);
  assert.equal(cellViewOf({ nurse: amy, day, assignment: shiftOutsideAmy, problems: [], problemsMustFix: false }, offLookups).mismatch, false);
  assert.equal(cellViewOf({ nurse: restricted, day, assignment: shiftOutsideRestricted, problems: [], problemsMustFix: false }, offLookups).mismatch, true);
});
