/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 * 
 * Schedule Validation Service (Phase 8 — Complete Implementation)
 * Audits every cell update, generation pass, and manual edit.
 * 
 * Finding Categories:
 * 1. COVERAGE_GAP: An opening hour with no free nurse (not with a doctor, qualified for blood
 *    collection), evening tail deficits e.g. 19:00. The clinic rules are in engine/clinicModel.ts.
 * 2. STAFFING_SCALE: Pre-flight ratio warnings (e.g. 7 nurses vs 9 doctors, evening departure tails).
 * 3. RULE_VIOLATION: H1 (Senior on duty), H2 (Consecutive days <= 6), H3 (11h rest), H6 (Phlebotomy capability & quota), S1 (Consecutive late ends >= 21:00).
 * 4. HOURS_IMBALANCE: Nurse pacing < 75% or > 105%.
 * 5. DATA_ISSUE: Missing Gmail, unassigned doctor sessions, duplicate duties on same day, leave overlapping assignments.
 *    Also notes (INFO, never blocking) where the roster does not follow a nurse's request
 *    (a day off or a shift she asked for) or has a shift on leave waiting for approval.
 */

import { countHoursInRange, hoursCheckpoints, hoursHistoryOverlaps, resolveNurseHoursBalance } from '../hours/hoursBalance';

import { hasAllocationReview } from '../engine/allocationReview';
import { isAgreedException, isLastResortShift } from '../engine/lastResort';
import { outsideNurseList } from '../engine/nurseList';
import { profileAllocationSetting } from '../engine/profileAllocation';
import { doctorPairingProblems } from '../engine/doctorPairing';
import { separateLowAcuityCover, timedFloatRelief } from '../engine/lowAcuityLastResort';
import { followingRosterFindings, mergeFollowingRosterFindings } from '../engine/surroundingRosterChecks';
import { assignmentCanCoverDoctor, nurseIsAvailable } from '../engine/assignmentPresence';
import { manualDoctorOverlapAllowed, manualDoctorOverlapBoundaries } from '../engine/manualDoctorOverlap';
import { summarizeNurseHours } from '../reports/hoursAccounting';
import {
  Schedule,
  Assignment,
  LeaveEntry,
  LeaveType,
  LockEntry,
  DoctorSession,
  Nurse,
  DutyWindow,
  SeniorityLevel,
  ClinicalRole,
  Rule,
  WorkingHoursPeriod,
  Specialty,
  Doctor,
  AvailabilityRequest,
} from '../../types';
import { formatDate } from '../../utils/dateUtils';
import { isExclusiveNurseClinic } from '../engine/nurseClinicUtils';
import { hoursCeiling, shiftHoursAllowed } from '../hours/hoursPolicy';
import { calculateDutyDurationHours } from '../reports/hoursAccounting';
import { resolveRule, LATE_DUTY_RULE_WORDS } from '../engine/SchedulingEngine';
import { WEEK_HOURS_RULE, weekHoursSetting, weeksOverLimit } from '../engine/weekHours';
import { leaveCountingOnHoliday } from '../hours/holidayLeave';
import { pendingLeaveOn, requestOn } from '../engine/explainCell';
import {
  ClinicSetup,
  assignmentCoversDoctor,
  assignmentDoctorIds,
  bloodCollectionRole,
  canBeFreeNurse,
  isFreeDuring,
  coverageSlots,
  toMinutes,
  overlaps,
  resolveClinicSetup,
  uncoveredParts,
  doctorSessionsOn,
  effectiveDoctorCoverage,
  doctorCoverageProblems,
  simultaneousDoctorIntervals,
} from '../engine/clinicModel';

export type FindingSeverity = 'ERROR' | 'WARN' | 'INFO';

export type FindingCategory =
  | 'COVERAGE_GAP'
  | 'STAFFING_SCALE'
  | 'RULE_VIOLATION'
  | 'HOURS_IMBALANCE'
  | 'DOCTOR_COVER'
  | 'DATA_ISSUE';

export interface ValidationFinding {
  id: string;
  category: FindingCategory;
  severity: FindingSeverity;
  message: string;
  affectedNurseIds: string[];
  cellRefs: { nurseId: string; date: string }[];
  date?: string;
  hour?: string;
  /**
   * How big the problem is, for problems that can grow under the same id (hours over
   * the limit, hours without a free nurse): the swap and fairness dialogs refuse a
   * move that makes one bigger, as well as a new one.
   */
  amount?: number;
}

export interface HourCoverage {
  /** End of this interval. Older reports without this field used one hour intervals. */
  end?: string;
  /** Doctors whose session has at least one linked nurse on duty in this interval. */
  coveredDoctors?: number;
  /** Doctors whose session has no linked nurse on duty in this interval. */
  uncoveredDoctors?: number;
  nurses: number;
  doctors: number;
  /** Nurses free of a doctor at that hour who can run Nurse Clinic. */
  freeNurses?: number;
  /** Free nurses still needed at that hour (0 when covered). */
  deficit: number;
  /** A public holiday: one nurse covers the clinic. */
  holiday?: boolean;
}

export interface ValidationReport {
  scheduleId: string;
  timestamp: string;
  errorCount: number;
  warnCount: number;
  infoCount: number;
  findings: ValidationFinding[];
  /** Per date and exact coverage interval: staffing, doctor coverage and free nurse shortages. */
  hourlyCoverageMap: Record<string, Record<string, HourCoverage>>;
}

export class ScheduleValidator {
  public static validate(
    schedule: Schedule,
    assignments: Assignment[],
    nurses: Nurse[],
    seniorityLevels: SeniorityLevel[],
    dutyWindows: DutyWindow[],
    sessions: DoctorSession[],
    leaveEntries: LeaveEntry[],
    locks: LockEntry[],
    roles: ClinicalRole[],
    rules: Rule[],
    workingHoursPeriods: WorkingHoursPeriod[] = [],
    specialties: Specialty[] = [],
    doctors: Doctor[] = [],
    leaveTypes: LeaveType[] = [],
    clinicSetup?: ClinicSetup,
    /** Pending wishes are notes; a shift on an approved day off is a hard conflict. */
    availabilityRequests: AvailabilityRequest[] = []
  ): ValidationReport {
    const findings: ValidationFinding[] = [];
    // Caller requests and the clinic setup must both participate in hard availability checks.
    availabilityRequests = [...new Map([...(clinicSetup?.availabilityRequests || []), ...availabilityRequests]
      .map(r => [r.id, r])).values()];
    const presence = { leaveEntries, locks, availabilityRequests };
    const doctorCoverage = { ...presence, nurses, roles, doctors, specialties, sessions, rules };
    const profileAllocation = profileAllocationSetting(rules);
    const rosterOverlaps = hoursHistoryOverlaps(schedule, clinicSetup?.hoursHistory);
    for (const overlap of rosterOverlaps) findings.push({
      id: `schedule-overlap-${overlap.first.id}-${overlap.second.id}`, category: 'RULE_VIOLATION', severity: 'ERROR',
      message: `"${overlap.first.name}" overlaps "${overlap.second.name}". Resolve these rosters before hours can be balanced or this roster published.`,
      affectedNurseIds: [], cellRefs: [],
    });
    const clinic = resolveClinicSetup(clinicSetup);
    const phlRole = bloodCollectionRole(roles);
    /** "Dr name (Specialty)" for messages about a session. */
    const doctorLabel = (sess: DoctorSession): string => {
      const doctor = doctors.find((d) => d.id === sess.doctorId);
      const specialty =
        specialties.find((sp) => sp.id === sess.specialtyId) || specialties.find((sp) => doctor?.specialtyIds?.includes(sp.id));
      const name = doctor?.fullName || 'A doctor';
      return specialty ? `${name} (${specialty.name})` : name;
    };
    const seniorRule = resolveRule(rules, 'SENIOR_ON_DUTY', 'rule-h1', ['senior nurse', 'senior on duty']);
    const seniorRuleEnabled = seniorRule ? seniorRule.enabled !== false : true;
    const seniorSeverity: FindingSeverity = seniorRule?.severity === 'SOFT' ? 'WARN' : 'ERROR';
    const seniorLevelIds = new Set((seniorityLevels || []).filter((s) => s.isSenior).map((s) => s.id));
    const dutyMap = new Map((dutyWindows || []).map((d) => [d.id, d]));
    const nurseMap = new Map((nurses || []).map((n) => [n.id, n]));
    // Requests that still count, per nurse and day (refused ones never do), built once.
    const requestsByCell = new Map<string, AvailabilityRequest[]>();
    for (const r of availabilityRequests || []) {
      if (r.status === 'REJECTED') continue;
      const k = `${r.nurseId}_${r.date}`;
      const list = requestsByCell.get(k);
      if (list) list.push(r);
      else requestsByCell.set(k, [r]);
    }

    const start = new Date(schedule.startDate);
    const end = new Date(schedule.endDate);
    const datesList: string[] = [];
    for (let d = new Date(start); d <= end; d.setUTCDate(d.getUTCDate() + 1)) {
      datesList.push(d.toISOString().split('T')[0]);
    }

    const hourlyCoverageMap: Record<string, Record<string, HourCoverage>> = {};

    // 0. CATEGORY 2: STAFFING SCALE WARNINGS (Setup-time analysis)
    const activeDoctorIds = new Set(sessions.filter((s) => !s.cancelled).map((s) => s.doctorId));
    if (nurses.length < activeDoctorIds.size) {
      findings.push({
        id: `scale-ratio-warning`,
        category: 'STAFFING_SCALE',
        severity: 'WARN',
        message: `There are ${nurses.length} nurses and ${activeDoctorIds.size} doctors, so on busy days some doctors may not get a nurse.`,
        affectedNurseIds: [],
        cellRefs: [],
      });
    }

    // Days outside every working hours period have no hours goal, and the ledger never
    // counts their hours: the period they belong to should be added first.
    const periodsTouching = (workingHoursPeriods || []).filter((p) => p.startDate <= schedule.endDate && p.endDate >= schedule.startDate);
    if (periodsTouching.length > 0) {
      const outside = datesList.filter((d) => !(workingHoursPeriods || []).some((p) => p.startDate <= d && p.endDate >= d));
      if (outside.length > 0) {
        findings.push({
          id: `period-gap-${outside[0]}`,
          category: 'HOURS_IMBALANCE',
          severity: 'WARN',
          message: `${outside.length === 1 ? formatDate(outside[0]) : `${formatDate(outside[0])} to ${formatDate(outside[outside.length - 1])}`} ${outside.length === 1 ? 'is' : `(${outside.length} days) are`} outside every working hours period, so ${outside.length === 1 ? 'it has' : 'they have'} no hours goal and ${outside.length === 1 ? 'its' : 'their'} hours are not carried. Add the period in Settings, Time periods.`,
          affectedNurseIds: [],
          cellRefs: [],
        });
      }
    }

    // 1. CATEGORY 1 & 3: HOURLY COVERAGE & DAILY CLINIC LEVEL RULES
    datesList.forEach((date) => {
      hourlyCoverageMap[date] = {};
      const isHoliday = clinic.holidays.has(date);
      const dayAssignments = assignments.filter((a) => a.date === date);
      const daySessions = isHoliday ? [] : doctorSessionsOn(sessions, date);
      const doctorIntervals = new Map(dayAssignments.map(a => [a.id,
        effectiveDoctorCoverage(a, dutyMap.get(a.dutyWindowId), daySessions)]));
      const intervalsFor = (a: Assignment, doctorId?: string) => (doctorIntervals.get(a.id) || [])
        .filter(range => !doctorId || range.doctorId === doctorId);
      const presentAssignments = dayAssignments.filter(a => nurseIsAvailable(nurseMap.get(a.nurseId), date, presence) && dutyMap.has(a.dutyWindowId));
      for (const a of dayAssignments) {
        const nurse = nurseMap.get(a.nurseId);
        if (!nurse || !nurse.active) findings.push({
          id: `assignment-nurse-${a.id}`, category: 'DATA_ISSUE', severity: 'ERROR',
          message: nurse
            ? `${nurse.fullName} has a shift on ${formatDate(date)} but is inactive. Remove the shift or review their profile.`
            : `A shift on ${formatDate(date)} refers to a nurse whose profile is missing. Assign an active nurse or remove the shift.`,
          affectedNurseIds: [a.nurseId], cellRefs: [{ nurseId: a.nurseId, date }], date,
        });
      }
      for (const a of dayAssignments) {
        const duty = dutyMap.get(a.dutyWindowId);
        const timingProblems = doctorCoverageProblems(a, duty, daySessions);
        if (timingProblems.length) findings.push({
          id: `doctor-cover-times-${a.id}`, category: 'DATA_ISSUE', severity: 'ERROR',
          message: `${nurseMap.get(a.nurseId)?.fullName || 'A nurse'} on ${formatDate(date)}: ${timingProblems.join(' ')}`,
          affectedNurseIds: [a.nurseId], cellRefs: [{ nurseId: a.nurseId, date }], date,
        });
        const problems = doctorPairingProblems(a, doctors, { duty, sessions: daySessions });
        if (problems.length && timingProblems.length === 0) findings.push({
          id: `low-acuity-pair-${a.nurseId}-${date}`, category: 'RULE_VIOLATION', severity: 'ERROR',
          message: `${nurseMap.get(a.nurseId)?.fullName || 'A nurse'} on ${formatDate(date)}: ${problems.join(' ')}`,
          affectedNurseIds: [a.nurseId], cellRefs: [{ nurseId: a.nurseId, date }], date,
        });
        const shared = simultaneousDoctorIntervals(a, duty, daySessions);
        if (!isHoliday && a.secondDoctorId && problems.length === 0 && !timingProblems.length && shared.length > 0) {
          const nurse = nurseMap.get(a.nurseId);
          const ids = assignmentDoctorIds(a);
          // A preference exception never waives the requirement to use eligible Float cover first.
          if (nurse && assignmentCanCoverDoctor(a, doctorCoverage) &&
            ids.every(id => doctorSessionsOn(sessions, date).some(s => s.doctorId === id && duty &&
              overlaps(duty.startTime, duty.endTime, s.startTime, s.endTime)))) {
            const plus = resolveRule(rules, 'MIN_ADDITIONAL_NURSE_OVER_DOCTORS', 'rule-nurse-plus-one', ['additional nurse', 'above doctors', 'plus one']);
            const floatContext = { assignments: dayAssignments, nurses, duties: dutyWindows, doctors,
              specialties, sessions, roles, rules, leave: leaveEntries, locks, requests: availabilityRequests, clinic,
              minFreeNurses: plus?.enabled === false ? 0 : plus?.value ?? 1 };
            const relief = timedFloatRelief(floatContext, a);
            const cover = separateLowAcuityCover(floatContext, a);
            if (relief.length > 0) {
              const affectedNurseIds = [...new Set([a.nurseId, ...relief.map(r => r.floatAssignment.nurseId)])];
              findings.push({ id: `low-acuity-float-${a.id}`, category: 'DOCTOR_COVER', severity: 'ERROR',
                message: `${nurse.fullName} covers two low acuity doctors on ${formatDate(date)}, but eligible Float cover is available during ${relief.map(r => `${r.startTime} to ${r.endTime} (${nurseMap.get(r.floatAssignment.nurseId)?.fullName || 'a Float nurse'} with ${doctors.find(d => d.id === r.doctorId)?.fullName || 'a doctor'})`).join('; ')} without reducing required Nurse Clinic cover. Use separate cover for these times before publishing.`,
                affectedNurseIds, cellRefs: affectedNurseIds.map(nurseId => ({ nurseId, date })), date,
                amount: relief.reduce((sum, r) => sum + toMinutes(r.endTime) - toMinutes(r.startTime), 0) / 60,
              });
            } else if (cover.replacement || cover.searchLimited) {
              const floats = cover.replacement?.floats || [];
              const affectedNurseIds = [a.nurseId, ...floats.map(f => f.nurseId)];
              findings.push({ id: `low-acuity-float-${a.id}`, category: 'DOCTOR_COVER', severity: 'ERROR',
                message: cover.replacement
                  ? `${nurse.fullName} covers two low acuity doctors on ${formatDate(date)}, but ${floats.map(f => nurseMap.get(f.nurseId)?.fullName || 'a Float nurse').join(' and ')} can provide separate cover for ${doctors.find(d => d.id === cover.replacement!.doctorId)?.fullName || 'one doctor'} during the required clinic hours without reducing required Nurse Clinic cover. Assign separate nurses before publishing.`
                  : `${nurse.fullName} covers two low acuity doctors on ${formatDate(date)}. The Float availability check could not finish. Review the roster and arrange separate cover where eligible nurses are available before publishing.`,
                affectedNurseIds, cellRefs: affectedNurseIds.map(nurseId => ({ nurseId, date })), date,
              });
            } else findings.push({
              id: `low-acuity-cover-${a.id}`, category: 'DOCTOR_COVER', severity: 'INFO',
              message: `${nurse.fullName} is assigned to ${ids.map(id => doctors.find(d => d.id === id)?.fullName || 'Doctor').join(' and ')} on ${formatDate(date)}. One nurse covers two low acuity doctors as a last resort from ${shared.map(r => `${r.startTime} to ${r.endTime}`).join(' and ')}. No eligible Float replacement is available for any shared clinic time without reducing required Nurse Clinic cover. The duty hours count once.`,
              affectedNurseIds: [a.nurseId], cellRefs: [{ nurseId: a.nurseId, date }], date,
            });
          }
        }
      }
      const openHours = coverageSlots(clinic,
        dayAssignments.map(a => dutyMap.get(a.dutyWindowId)).filter((d): d is DutyWindow => !!d), daySessions,
        [...doctorIntervals.values()].flat());
      const dayName = new Date(date).toLocaleDateString('en-US', { weekday: 'short', timeZone: 'UTC' });
      const hasSeniorToday = presentAssignments.some((a) => {
        const n = nurseMap.get(a.nurseId);
        return !!n && seniorLevelIds.has(n.seniorityLevelId);
      });

      // Public holiday: one nurse covers the clinic with the on call doctor; doctor sessions are ignored.
      if (isHoliday) {
        openHours.forEach((h) => {
          const onDuty = presentAssignments.filter((a) => {
            const duty = dutyMap.get(a.dutyWindowId);
            return !!duty && overlaps(duty.startTime, duty.endTime, h.start, h.end);
          }).map(a => a.nurseId);
          const count = new Set(onDuty).size;
          hourlyCoverageMap[date][h.start] = { end: h.end, nurses: count, doctors: 0, coveredDoctors: 0, uncoveredDoctors: 0,
            freeNurses: count, deficit: count > 0 ? 0 : 1, holiday: true };
        });
        const holidayDuties = presentAssignments.map((a) => dutyMap.get(a.dutyWindowId)).filter((d): d is DutyWindow => !!d);
        const holidayGaps = uncoveredParts(clinic.openTime, clinic.closeTime, holidayDuties);
        if (presentAssignments.length > 0 && holidayGaps.length > 0) {
          findings.push({
            id: `holiday-gap-${date}`,
            category: 'COVERAGE_GAP',
            severity: 'ERROR',
            message: `Public holiday ${dayName} ${formatDate(date)}: no nurse on duty ${holidayGaps.map((g) => `${g.start}–${g.end}`).join(' and ')}.`,
            affectedNurseIds: [],
            cellRefs: [],
            date,
          });
        }
        if (presentAssignments.length === 0) {
          findings.push({
            id: `holiday-no-nurse-${date}`,
            category: 'COVERAGE_GAP',
            severity: 'ERROR',
            message: `Public holiday ${dayName} ${formatDate(date)}: no nurse on duty.`,
            affectedNurseIds: [],
            cellRefs: [],
            date,
          });
        } else if (seniorRuleEnabled && !hasSeniorToday) {
          findings.push({
            id: `holiday-senior-${date}`,
            category: 'RULE_VIOLATION',
            severity: 'WARN',
            message: `Public holiday ${dayName} ${formatDate(date)}: the nurse on duty is not a senior nurse.`,
            affectedNurseIds: dayAssignments.map((a) => a.nurseId),
            cellRefs: dayAssignments.map((a) => ({ nurseId: a.nurseId, date })),
            date,
          });
        }

        // The owner's decision of 2026-10-06: the period hours already leave public holidays
        // out, so leave counts 0 h on them, and whoever works the holiday takes another day
        // off of their choosing (a day off request linked to the holiday).
        const holidayName = clinicSetup?.holidayNames?.[date];
        const named = holidayName ? ` ${holidayName}` : '';
        const counting = leaveCountingOnHoliday(leaveEntries.filter((le) => nurseMap.has(le.nurseId)), leaveTypes, date);
        if (counting.length > 0) {
          const ids = [...new Set(counting.map((le) => le.nurseId))];
          findings.push({
            id: `holiday-leave-${date}`,
            category: 'HOURS_IMBALANCE',
            severity: 'WARN',
            message: `Public holiday${holidayName ? ` ${holidayName},` : ''} ${dayName} ${formatDate(date)}: leave counts hours for ${ids.map((id) => nurseMap.get(id)?.fullName || 'a nurse').join(', ')}. The period hours already leave public holidays out, so leave counts 0 h on them. Use "Tidy public holiday leave" in Availability.`,
            affectedNurseIds: ids,
            cellRefs: ids.map((nurseId) => ({ nurseId, date })),
            date,
          });
        }
        const requestsSeen = [...availabilityRequests, ...(clinicSetup?.availabilityRequests || [])];
        for (const nurseId of new Set(dayAssignments.map((a) => a.nurseId))) {
          const chosen = requestsSeen.some(
            (r) => r.nurseId === nurseId && r.holidayDate === date && !r.available && r.status !== 'REJECTED'
          );
          if (chosen) continue;
          findings.push({
            id: `day-off-for-holiday-${nurseId}-${date}`,
            category: 'DATA_ISSUE',
            severity: 'WARN',
            message: `${nurseMap.get(nurseId)?.fullName || 'A nurse'} works the public holiday${named} on ${dayName} ${formatDate(date)} and has no day off chosen for it yet.`,
            affectedNurseIds: [nurseId],
            cellRefs: [{ nurseId, date }],
            date,
          });
        }
        return;
      }

      // A nurse still with a doctor who has no clinic that day (the doctor's week changed, or the
      // day was cancelled): the nurse counts as a free nurse, but the cell names the doctor.
      for (const a of dayAssignments) {
        for (const doctorId of assignmentDoctorIds(a)) {
          if (daySessions.some((x) => x.doctorId === doctorId)) continue;
          const nurse = nurseMap.get(a.nurseId);
          const doctorName = doctors.find((d) => d.id === doctorId)?.fullName || 'the doctor';
          findings.push({
            id: `doctor-not-in-clinic-${a.nurseId}-${date}${doctorId === a.doctorId ? '' : `-${doctorId}`}`,
            category: 'DATA_ISSUE',
            severity: 'WARN',
            message: `${nurse?.fullName || 'A nurse'} is with ${doctorName} on ${dayName} ${formatDate(date)}, but ${doctorName} has no clinic that day. Give the shift another job, or fill the roster again.`,
            affectedNurseIds: [a.nurseId],
            cellRefs: [{ nurseId: a.nurseId, date }],
            date,
          });
        }
      }

      // Rule: At least +1 Additional Nurse Above Doctors During Operating Hours
      const plusOneRule = resolveRule(rules, 'MIN_ADDITIONAL_NURSE_OVER_DOCTORS', 'rule-nurse-plus-one', [
        'additional nurse',
        'above doctors',
        'plus one',
      ]);
      const plusOneEnabled = plusOneRule ? plusOneRule.enabled !== false : true;
      const minAdditional = plusOneEnabled ? (plusOneRule?.value ?? 1) : 0;
      const isPlusOneHard = (plusOneRule?.severity || 'HARD') === 'HARD';
      const plusOneSeverity: FindingSeverity = isPlusOneHard ? 'ERROR' : 'WARN';

      // Every opening hour needs a free nurse: not with a doctor at that hour, and
      // qualified for blood collection (they run Nurse Clinic and blood collection).
      // Hours in a row without one are reported together, as one problem.
      const gapRuns: { start: string; end: string }[] = [];
      openHours.forEach((h) => {
        const activeSessions = daySessions.filter(s => overlaps(s.startTime, s.endTime, h.start, h.end));
        const activeAssignments = presentAssignments.filter(a => {
          const duty = dutyMap.get(a.dutyWindowId);
          return nurseMap.has(a.nurseId) && !!duty && overlaps(duty.startTime, duty.endTime, h.start, h.end);
        });
        const activeNurseIds = new Set(activeAssignments.map(a => a.nurseId));
        const freeNurses = [...activeNurseIds].filter(id =>
          canBeFreeNurse(nurseMap.get(id), roles) && activeAssignments.filter(a => a.nurseId === id).every(a =>
            isFreeDuring(a, dutyMap.get(a.dutyWindowId), daySessions, h.start, h.end))
        ).length;
        const coveredDoctors = activeSessions.filter(sess => activeAssignments.some(a =>
          assignmentCoversDoctor(a, sess.doctorId) && assignmentCanCoverDoctor(a, doctorCoverage, sess.doctorId) &&
          intervalsFor(a, sess.doctorId).some(range => range.startTime <= h.start && range.endTime >= h.end))).length;
        const deficit = Math.max(0, minAdditional - freeNurses);

        hourlyCoverageMap[date][h.start] = { end: h.end, nurses: activeNurseIds.size, doctors: activeSessions.length,
          coveredDoctors, uncoveredDoctors: activeSessions.length - coveredDoctors, freeNurses, deficit };

        if (deficit > 0) {
          const last = gapRuns[gapRuns.length - 1];
          if (last && last.end === h.start) last.end = h.end;
          else gapRuns.push({ start: h.start, end: h.end });
        }
      });
      const minutesOf = (t: string) => {
        const [hh, mm] = t.split(':').map(Number);
        return hh * 60 + (mm || 0);
      };
      gapRuns.forEach((run) => {
        findings.push({
          id: `cov-gap-${date}-${run.start}`,
          category: 'COVERAGE_GAP',
          severity: plusOneSeverity,
          message: `${dayName} ${formatDate(date)}, ${run.start} to ${run.end}: no free nurse for Nurse Clinic (a nurse not with a doctor who can run Nurse Clinic${phlRole ? ' and take blood' : ''} is needed every opening hour).`,
          affectedNurseIds: dayAssignments.map((a) => a.nurseId),
          cellRefs: dayAssignments.map((a) => ({ nurseId: a.nurseId, date })),
          date,
          hour: run.start,
          amount: (minutesOf(run.end) - minutesOf(run.start)) / 60,
        });
      });

      // Check Evening Departure Tail Scenario (19:00 boundary):
      // "If 3 nurses are still on at 19:00 and 2 leave at 19:00, only 1 remains to cover 3 evening doctors."
      const doctorsAfter19 = daySessions.filter((s) => s.endTime > '19:00').length;
      if (doctorsAfter19 > 0) {
        const nursesBefore19 = presentAssignments.filter((a) => {
          const duty = dutyMap.get(a.dutyWindowId);
          return duty && duty.startTime < '19:00' && duty.endTime >= '19:00';
        }).length;

        const nursesLeavingAt19 = presentAssignments.filter((a) => {
          const duty = dutyMap.get(a.dutyWindowId);
          return duty && duty.endTime === '19:00';
        }).length;

        const nursesRemainingAfter19 = presentAssignments.filter((a) => {
          const duty = dutyMap.get(a.dutyWindowId);
          return duty && duty.endTime > '19:00';
        }).length;

        if (nursesRemainingAfter19 < doctorsAfter19 && nursesLeavingAt19 > 0) {
          findings.push({
            id: `evening-tail-${date}`,
            category: 'COVERAGE_GAP',
            severity: 'WARN',
            message: `${formatDate(date)}: ${nursesLeavingAt19} of ${nursesBefore19} nurses leave at 19:00, leaving ${nursesRemainingAfter19} for ${doctorsAfter19} evening doctor${doctorsAfter19 === 1 ? '' : 's'}.`,
            affectedNurseIds: dayAssignments.map((a) => a.nurseId),
            cellRefs: dayAssignments.map((a) => ({ nurseId: a.nurseId, date })),
            date,
            hour: '19:00',
          });
        }
      }

      // Dedicated Nurse Clinic Rule Check
      const ncRule = resolveRule(rules, 'DEDICATED_NURSE_CLINIC', 'rule-nurse-clinic', [
        'dedicated nurse clinic',
        'nurse clinic coverage',
      ]);
      const ncRole = roles.find(
        (r) => r.id === 'role-nurse-clinic' || r.acronym === 'NC' || r.name.toLowerCase().includes('nurse clinic')
      );
      const ncEnabled = ncRule ? ncRule.enabled !== false : true;
      const isNcHard = (ncRule?.severity || 'HARD') === 'HARD';
      const ncSeverity: FindingSeverity = isNcHard ? 'ERROR' : 'WARN';
      const ncQuota = ncEnabled ? (ncRule?.value ?? 1) : 0;

      if (ncEnabled && ncQuota > 0) {
        // The free nurse runs Nurse Clinic and blood collection together, so either role counts.
        const assignedNcNurses = dayAssignments.filter(
          (a) =>
            a.kind === 'CLINICAL_ROLE' &&
            (a.clinicalRoleId === ncRole?.id ||
              a.clinicalRoleId === 'role-nurse-clinic' ||
              (!!phlRole && a.clinicalRoleId === phlRole.id) ||
              a.note?.toLowerCase().includes('nurse clinic'))
        );

        if (new Set(assignedNcNurses.filter(a => nurseIsAvailable(nurseMap.get(a.nurseId), date, presence) && dutyMap.has(a.dutyWindowId) && canBeFreeNurse(nurseMap.get(a.nurseId), roles)).map(a => a.nurseId)).size < ncQuota) {
          const dateObj = new Date(date);
          const dayName = dateObj.toLocaleDateString('en-US', { weekday: 'short', timeZone: 'UTC' });

          findings.push({
            id: `nc-coverage-${date}`,
            category: 'RULE_VIOLATION',
            severity: ncSeverity,
            message:
              isNcHard
                ? `No nurse runs Nurse Clinic on ${dayName} ${formatDate(date)}. This rule is never broken: a nurse not with a doctor is needed.`
                : `No nurse runs Nurse Clinic on ${dayName} ${formatDate(date)} (wanted: ${ncQuota}).`,
            affectedNurseIds: [],
            cellRefs: [],
            date,
          });
        }

        // Strict verification: Nurse dedicated to Nurse Clinic MUST NOT be assigned to a doctor
        assignedNcNurses.forEach((asgn) => {
          const ncNurse = nurseMap.get(asgn.nurseId);
          if (ncNurse && !canBeFreeNurse(ncNurse, roles)) {
            findings.push({
              id: `nc-not-qualified-${asgn.nurseId}-${date}`,
              category: 'RULE_VIOLATION',
              severity: 'ERROR',
              message: `${ncNurse.fullName} runs Nurse Clinic on ${formatDate(date)} but ${
                !ncRole || ncNurse.capabilityIds.includes(ncRole.id) || ncNurse.capabilityIds.includes('role-nurse-clinic')
                  ? 'is not qualified for blood collection'
                  : 'does not have the Nurse Clinic option in her profile'
              }.`,
              affectedNurseIds: [asgn.nurseId],
              cellRefs: [{ nurseId: asgn.nurseId, date }],
              date,
            });
          }
          const nurseHasDoctorOnDate = dayAssignments.some(
            (other) => other.nurseId === asgn.nurseId && other.id !== asgn.id && other.kind === 'DOCTOR'
          );
          if (asgn.doctorId || nurseHasDoctorOnDate) {
            findings.push({
              id: `nc-doctor-conflict-${asgn.nurseId}-${date}`,
              category: 'RULE_VIOLATION',
              severity: 'ERROR',
              message: `The Nurse Clinic nurse on ${formatDate(date)} is also with a doctor.`,
              affectedNurseIds: [asgn.nurseId],
              cellRefs: [{ nurseId: asgn.nurseId, date }],
              date,
            });
          }
        });
      }

      // Rule: Exclusive Nurse Clinic Staff Must Never Be Assigned to Doctors or Specialty Pools
      nurses.forEach((nurse) => {
        if (isExclusiveNurseClinic(nurse, roles)) {
          const invalidAssignments = dayAssignments.filter(
            (a) => a.nurseId === nurse.id && (a.kind === 'DOCTOR' || a.kind === 'SPECIALTY' || !!a.doctorId)
          );
          invalidAssignments.forEach((asgn) => {
            findings.push({
              id: `exclusive-nc-doctor-conflict-${nurse.id}-${date}`,
              category: 'RULE_VIOLATION',
              severity: 'ERROR',
              message: `${nurse.fullName} only works in Nurse Clinic, but is with a doctor on ${formatDate(date)}.`,
              affectedNurseIds: [nurse.id],
              cellRefs: [{ nurseId: nurse.id, date }],
              date,
            });
          });
        }
      });

      // Rule 6: Clinical Role Quota (e.g. Blood Collection & IV / PHL)
      roles.forEach((role) => {
        const isNc =
          role.id === ncRole?.id ||
          role.acronym === 'NC' ||
          role.name.toLowerCase().includes('nurse clinic');
        if (isNc) return; // Handled specifically above by dedicated rule checker
        if (ncEnabled && phlRole && role.id === phlRole.id) return; // part of the free nurse's job

        const assignedRoleNurses = presentAssignments.filter(
          (a) => a.kind === 'CLINICAL_ROLE' && a.clinicalRoleId === role.id && (role.acronym !== 'PHL' || !!nurseMap.get(a.nurseId)?.capabilityIds.includes(role.id))
        );
        const quota = role.defaultDailyQuota || 1;
        if (new Set(assignedRoleNurses.map(a => a.nurseId)).size < quota) {
          findings.push({
            id: `role-quota-${date}-${role.acronym}`,
            category: 'RULE_VIOLATION',
            severity: 'WARN',
            message: `Nobody does ${role.name} on ${formatDate(date)} (wanted: ${quota}).`,
            affectedNurseIds: [],
            cellRefs: [],
            date,
          });
        }
      });

      // Hard Rule H1: at least one senior nurse on duty each day (any shift)
      if (seniorRuleEnabled && dayAssignments.length > 0 && !hasSeniorToday) {
        findings.push({
          id: `h1-senior-${date}`,
          category: 'RULE_VIOLATION',
          severity: seniorSeverity,
          message: `No senior nurse on duty on ${dayName} ${formatDate(date)}.`,
          affectedNurseIds: dayAssignments.map((a) => a.nurseId),
          cellRefs: dayAssignments.map((a) => ({ nurseId: a.nurseId, date })),
          date,
        });
      }

      // CATEGORY 5: DATA ISSUE — Doctor sessions with no nurse assigned
      daySessions.forEach((sess) => {
        const pairedNurse = dayAssignments.find(
          (a) => assignmentCoversDoctor(a, sess.doctorId)
        );
        // Hours of the session no linked nurse covers (partial cover is allowed, but shown)
        const linkedAssignments = presentAssignments.filter(a => assignmentCoversDoctor(a, sess.doctorId) &&
          assignmentCanCoverDoctor(a, doctorCoverage, sess.doctorId) && intervalsFor(a, sess.doctorId).length > 0);
        const linkedCover = linkedAssignments.flatMap(a => intervalsFor(a, sess.doctorId));
        if (linkedCover.length > 0) {
          const missing = uncoveredParts(sess.startTime, sess.endTime, linkedCover);
          if (missing.length > 0) {
            findings.push({
              id: `session-partial-${sess.id}`,
              category: 'COVERAGE_GAP',
              severity: 'WARN',
              message: `${doctorLabel(sess)} on ${formatDate(date)} has no nurse for ${missing.map((m) => `${m.start} to ${m.end}`).join(' and ')}.`,
              affectedNurseIds: [...new Set(linkedAssignments.map(a => a.nurseId))],
              cellRefs: [...new Set(linkedAssignments.map(a => a.nurseId))].map(nurseId => ({ nurseId, date })),
              date,
              hour: missing[0].start,
              amount: missing.reduce((sum, m) => sum + toMinutes(m.end) - toMinutes(m.start), 0) / 60,
            });
          }
        }
        // A handover may be useful, but only a saved manual edit can keep overlapping nurses.
        const boundaries = [...new Set([sess.startTime, sess.endTime,
          ...linkedCover.flatMap(d => [d.startTime, d.endTime]),
          ...manualDoctorOverlapBoundaries(dayAssignments, sess.doctorId, date)])]
          .filter(t => t >= sess.startTime && t <= sess.endTime).sort();
        const overlapRuns: { start: string; end: string; ids: Set<string>; amount: number; manual: boolean }[] = [];
        for (let i = 0; i < boundaries.length - 1; i++) {
          const start = boundaries[i], end = boundaries[i + 1];
          const ids = new Set(linkedAssignments.filter(a => intervalsFor(a, sess.doctorId)
            .some(range => overlaps(range.startTime, range.endTime, start, end))).map(a => a.nurseId));
          if (ids.size < 2) continue;
          const manual = manualDoctorOverlapAllowed(dayAssignments, sess.doctorId, date, start, end, [...ids],
            { ...doctorCoverage, dutyWindows });
          const amount = (toMinutes(end) - toMinutes(start)) * (ids.size - 1) / 60;
          const last = overlapRuns[overlapRuns.length - 1];
          if (last?.end === start && last.manual === manual &&
            JSON.stringify([...last.ids].sort()) === JSON.stringify([...ids].sort())) {
            last.end = end;
            last.amount += amount;
          } else overlapRuns.push({ start, end, ids, amount, manual });
        }
        const coveringAssignments = linkedAssignments;
        const needsHandover = new Set(coveringAssignments.map(a => a.nurseId)).size > 1 &&
          uncoveredParts(sess.startTime, sess.endTime, linkedCover).length === 0 &&
          [...new Set(coveringAssignments.map(a => a.nurseId))].every(id =>
            uncoveredParts(sess.startTime, sess.endTime, coveringAssignments.filter(a => a.nurseId !== id)
              .flatMap(a => intervalsFor(a, sess.doctorId))).length > 0);
        if (needsHandover) {
          const cover = [...coveringAssignments].sort((a, b) => intervalsFor(a, sess.doctorId)[0].startTime.localeCompare(intervalsFor(b, sess.doctorId)[0].startTime))
            .map(a => `${nurseMap.get(a.nurseId)?.fullName || 'A nurse'} (${intervalsFor(a, sess.doctorId)
              .map(range => `${range.startTime} to ${range.endTime}`).join(' and ')})`).join(', ');
          findings.push({ id: `session-handover-${sess.id}`, category: 'DOCTOR_COVER', severity: 'INFO',
            message: `${doctorLabel(sess)} on ${formatDate(date)} has handover cover: ${cover}.${overlapRuns.length ? ` Overlap: ${overlapRuns.map(r => `${r.start} to ${r.end}`).join(' and ')}.` : ' The duties meet without overlap.'}`,
            affectedNurseIds: [...new Set(coveringAssignments.map(a => a.nurseId))],
            cellRefs: [...new Set(coveringAssignments.map(a => a.nurseId))].map(nurseId => ({ nurseId, date })), date,
            amount: overlapRuns.reduce((sum, r) => sum + r.amount, 0),
          });
        }
        for (const run of overlapRuns) findings.push({
          id: `session-overlap-${sess.id}-${run.start}`,
          category: 'DOCTOR_COVER', severity: run.manual ? 'WARN' : 'ERROR',
          message: `${doctorLabel(sess)} on ${formatDate(date)} has more than one nurse from ${run.start} to ${run.end}. ${run.manual
            ? 'This overlap was saved by a planner. Check whether it is still needed.'
            : 'Keep one nurse with this doctor, or save a manual edit to keep the overlap.'}`,
          affectedNurseIds: [...run.ids], cellRefs: [...run.ids].map(nurseId => ({ nurseId, date })),
          date, hour: run.start, amount: run.amount,
        });
        const pairedDuty = pairedNurse ? dutyMap.get(pairedNurse.dutyWindowId) : undefined;
        if (pairedNurse && pairedDuty && !overlaps(pairedDuty.startTime, pairedDuty.endTime, sess.startTime, sess.endTime)) {
          findings.push({
            id: `session-no-overlap-${sess.id}`,
            category: 'COVERAGE_GAP',
            severity: 'WARN',
            message: `The nurse with the doctor on ${formatDate(date)} works ${pairedDuty.startTime}–${pairedDuty.endTime}, outside the session (${sess.startTime}–${sess.endTime}).`,
            affectedNurseIds: [pairedNurse.nurseId],
            cellRefs: [{ nurseId: pairedNurse.nurseId, date }],
            date,
          });
        }
        if (linkedCover.length === 0) {
          findings.push({
            id: `unassigned-session-${sess.id}`,
            hour: sess.startTime,
            amount: (toMinutes(sess.endTime) - toMinutes(sess.startTime)) / 60,
            category: 'COVERAGE_GAP',
            severity: 'WARN',
            message: `${doctorLabel(sess)} on ${formatDate(date)} (${sess.startTime} to ${sess.endTime}) has no nurse assigned.`,
            affectedNurseIds: [],
            cellRefs: [],
            date,
          });
        }
      });
    });

    // 2. CATEGORY 3, 4 & 5: PER-NURSE RULE AUDITS (H2, H3, H4, H6, H7, S1, Hours Pacing, Data Issues)
    const s1Rule = resolveRule(rules, 'MAX_CONSECUTIVE_LATE_DUTIES', 'rule-s1', [
      'consecutive late',
      'consecutive night',
      'ending at 21:00',
      'late duties',
    ]);
    const maxLateAllowed = (s1Rule?.enabled !== false && s1Rule?.value) ? s1Rule.value : 3;
    // Same default as the canonical rule (HARD) and the engine
    const s1Severity: FindingSeverity = s1Rule?.severity === 'SOFT' ? 'WARN' : 'ERROR';
    const s1Enabled = s1Rule ? s1Rule.enabled !== false : true;
    const s1LateThreshold: string = (s1Rule?.params as any)?.thresholdTime || '21:00';

    const h2Rule = resolveRule(
      rules,
      'MAX_CONSECUTIVE_DAYS',
      'rule-h2',
      ['consecutive shifts', 'consecutive duties', 'consecutive working days', 'consecutive days'],
      LATE_DUTY_RULE_WORDS
    );
    const maxConsecutiveDaysAllowed = (h2Rule?.enabled !== false && h2Rule?.value) ? h2Rule.value : 6;
    const h2Severity: FindingSeverity = h2Rule?.severity === 'SOFT' ? 'WARN' : 'ERROR';
    const h2Enabled = h2Rule ? h2Rule.enabled !== false : true;

    const h3Rule = resolveRule(rules, 'MIN_REST_HOURS', 'rule-h3', [
      'rest between duties',
      'minimum rest',
    ]);
    // 0 means no minimum rest, as in the generator.
    const minRestRequired = h3Rule?.value ?? 11;
    const h3Severity: FindingSeverity = h3Rule?.severity === 'SOFT' ? 'WARN' : 'ERROR';
    const h3Enabled = h3Rule ? h3Rule.enabled !== false : true;

    const h7Rule = resolveRule(rules, 'MAX_WORKING_HOURS_PER_PERIOD', 'rule-h7-max-hours', [
      'working hours',
      'max hours',
      'period hours',
      'overwork',
      'hour limit',
    ]);
    const h7Severity: FindingSeverity = h7Rule?.severity === 'SOFT' ? 'WARN' : 'ERROR';
    const h7Enabled = h7Rule ? h7Rule.enabled !== false : true;
    const h7TolerancePct = (h7Rule?.value ? h7Rule.value : 105) / 100;

    // Most hours in any 7 days in a row (H9), the same setting as the generator's.
    const h9 = weekHoursSetting(resolveRule(rules, WEEK_HOURS_RULE.key, WEEK_HOURS_RULE.id, WEEK_HOURS_RULE.keywords));

    nurses.forEach((nurse) => {
      // Data Issue: Nurse missing Gmail address
      if (!nurse.gmail || !nurse.gmail.includes('@')) {
        findings.push({
          id: `missing-gmail-${nurse.id}`,
          category: 'DATA_ISSUE',
          // Not blocking: the roster can still be published, this nurse just isn't emailed.
          severity: 'WARN',
          message: `${nurse.fullName} has no email address, so they won't get the roster by email.`,
          affectedNurseIds: [nurse.id],
          cellRefs: [],
        });
      }

      const nurseAssignments = assignments
        .filter((a) => a.nurseId === nurse.id)
        .sort((a, b) => a.date.localeCompare(b.date));

      let consecutiveDays = 0;
      let consecutiveLateDuties = 0;
      let consecutiveLateStartDay: string | null = null;
      let totalHours = 0;

      // Rosters run back to back: carry the runs and the last shift over from the previous roster.
      const priorByDate = new Map(
        clinic.priorAssignments.filter((a) => a.nurseId === nurse.id && a.date < schedule.startDate).map((a) => [a.date, a])
      );
      const dayBefore = (iso: string, n: number) => {
        const [y, m, d] = iso.split('-').map(Number);
        return new Date(Date.UTC(y, m - 1, d - n)).toISOString().split('T')[0];
      };
      for (let k = 1; k <= 31 && priorByDate.has(dayBefore(schedule.startDate, k)); k++) consecutiveDays++;
      for (let k = 1; k <= 31; k++) {
        const prev = priorByDate.get(dayBefore(schedule.startDate, k));
        const prevDuty = prev ? dutyMap.get(prev.dutyWindowId) : undefined;
        if (!prevDuty || prevDuty.endTime < s1LateThreshold) break;
        consecutiveLateDuties++;
        consecutiveLateStartDay = prev!.date;
      }
      const lastPriorShift = priorByDate.get(dayBefore(schedule.startDate, 1));

      for (let i = 0; i < datesList.length; i++) {
        const date = datesList[i];
        const asgnsToday = nurseAssignments.filter((a) => a.date === date);

        // DATA ISSUE: Duplicate duty on same day
        if (asgnsToday.length > 1) {
          findings.push({
            id: `h4-dup-${nurse.id}-${date}`,
            category: 'DATA_ISSUE',
            severity: 'ERROR',
            message: `${nurse.fullName} has two shifts on ${formatDate(date)}.`,
            affectedNurseIds: [nurse.id],
            cellRefs: [{ nurseId: nurse.id, date }],
            date,
          });
        }

        // DATA ISSUE: Leave overlapping an assignment
        const onLeave = leaveEntries.some(
          (le) => le.nurseId === nurse.id && le.approved && date >= le.startDate && date <= le.endDate
        );
        // A shift on a day off lock
        const dayOffLock = (locks || []).some((l) => l.nurseId === nurse.id && l.date === date && l.mode === 'OFF');
        if (dayOffLock && asgnsToday.length > 0) {
          findings.push({
            id: `dayoff-lock-${nurse.id}-${date}`,
            category: 'RULE_VIOLATION',
            severity: 'ERROR',
            message: `${nurse.fullName} has a shift on ${formatDate(date)}, which is pinned as a day off.`,
            affectedNurseIds: [nurse.id],
            cellRefs: [{ nurseId: nurse.id, date }],
            date,
          });
        }
        if (onLeave && asgnsToday.length > 0) {
          findings.push({
            id: `leave-overlap-${nurse.id}-${date}`,
            category: 'DATA_ISSUE',
            severity: 'ERROR',
            message: `${nurse.fullName} has a shift on ${formatDate(date)} but is on approved leave.`,
            affectedNurseIds: [nurse.id],
            cellRefs: [{ nurseId: nurse.id, date }],
            date,
          });
        }

        // Wishes (INFO, never blocking): leave waiting for approval and the nurse's requests.
        const waitingLeave = !onLeave ? pendingLeaveOn(leaveEntries, nurse.id, date) : undefined;
        if (waitingLeave && asgnsToday.length > 0) {
          const leaveName = leaveTypes.find((t) => t.id === waitingLeave.leaveTypeId)?.name || 'leave';
          findings.push({
            id: `pending-leave-shift-${nurse.id}-${date}`,
            category: 'DATA_ISSUE',
            severity: 'INFO',
            message: `${nurse.fullName} has ${leaveName} waiting for approval on ${formatDate(date)} but has a shift.`,
            affectedNurseIds: [nurse.id],
            cellRefs: [{ nurseId: nurse.id, date }],
            date,
          });
        }
        const dayRequests = requestsByCell.get(`${nurse.id}_${date}`);
        const request = dayRequests?.find(r => !r.available && r.status === 'APPROVED') || requestOn(dayRequests, nurse.id, date);
        const wait = request?.status === 'PENDING' ? ' (waiting for approval)' : '';
        // An approved day off is already a pinned day off (reported above when broken).
        if (request && !request.available && asgnsToday.length > 0 && !(dayOffLock && request.status === 'APPROVED')) {
          const approvedOff = request.status === 'APPROVED';
          findings.push({
            id: `request-dayoff-shift-${nurse.id}-${date}`,
            category: approvedOff ? 'RULE_VIOLATION' : 'DATA_ISSUE',
            // An approved day off is unavailable even when its pin is missing.
            severity: approvedOff ? 'ERROR' : 'INFO',
            message: approvedOff
              ? `${nurse.fullName} has an approved day off on ${formatDate(date)} but has a shift. Remove the shift, or decline the request in Availability → All requests.`
              : `${nurse.fullName} asked for ${formatDate(date)} off${wait} but has a shift.`,
            affectedNurseIds: [nurse.id],
            cellRefs: [{ nurseId: nurse.id, date }],
            date,
          });
        }
        if (request?.available && request.preferredDutyWindowId && !onLeave && !dayOffLock) {
          const wanted = dutyMap.get(request.preferredDutyWindowId);
          const givenDutyId = asgnsToday[0]?.dutyWindowId;
          if (wanted && givenDutyId !== wanted.id) {
            const given = givenDutyId ? dutyMap.get(givenDutyId) : undefined;
            findings.push({
              id: `request-shift-${nurse.id}-${date}`,
              category: 'DATA_ISSUE',
              severity: 'INFO',
              message: `${nurse.fullName} asked for the ${wanted.name} shift on ${formatDate(date)}${wait} but has ${
                givenDutyId ? (given ? `the ${given.name} shift` : 'another shift') : 'no shift'
              }.`,
              affectedNurseIds: [nurse.id],
              cellRefs: [{ nurseId: nurse.id, date }],
              date,
            });
          }
        }

        if (asgnsToday.length === 1) {
          const currentAsgn = asgnsToday[0];
          consecutiveDays++;
          const duty = dutyMap.get(currentAsgn.dutyWindowId);

          // Rule H6: Capability verification (Blood Collection & IV / PHL)
          if (currentAsgn.kind === 'CLINICAL_ROLE') {
            const role = roles.find((r) => r.id === currentAsgn.clinicalRoleId);
            if (role?.acronym === 'PHL' && !nurse.capabilityIds.includes(role.id)) {
              findings.push({
                id: `h6-phl-capability-${nurse.id}-${date}`,
                category: 'RULE_VIOLATION',
                severity: 'ERROR',
                message: `${nurse.fullName} does ${role.name} on ${formatDate(date)} but doesn't have that skill.`,
                affectedNurseIds: [nurse.id],
                cellRefs: [{ nurseId: nurse.id, date }],
                date,
              });
            }
          }

          // Rule H8: Strict Nurse Profile Allocation (Only pair with doctors or specialties in nurse profile)
          // Separate clinical eligibility (`doctorEligibility`) is always enforced as an ERROR.
          const outside = outsideNurseList(nurse, currentAsgn, { doctors, specialties, sessions });
          // The generator's last resort (no nurse who lists this doctor was free) and an exception
          // agreed by hand (a swap confirmed as one) are only a Check. When the rule is Try to (SOFT),
          // preference mismatches are Checks; when Off, preference mismatches are not reported.
          const lastResort = isLastResortShift(currentAsgn);
          const agreed = isAgreedException(currentAsgn) || hasAllocationReview(currentAsgn);
          if (outside && (outside.eligibility || profileAllocation.enabled)) {
            if (outside.kind === 'DOCTOR') {
              findings.push({
                id: `h8-doctor-allocation-${nurse.id}-${date}`,
                category: 'RULE_VIOLATION',
                severity: outside.eligibility ? 'ERROR' : profileAllocation.soft || lastResort || agreed ? 'WARN' : 'ERROR',
                message: outside.eligibility
                  ? `${nurse.fullName} is not eligible for ${outside.name} on ${formatDate(date)}. Review clinical eligibility in the nurse profile; a pairing exception cannot override it.`
                  : lastResort
                  ? `${nurse.fullName} is with ${outside.name} (${outside.specialtyName}) on ${formatDate(date)} as a last resort: none of the nurses who list this doctor was free.`
                  : agreed
                  ? `${nurse.fullName} is with ${outside.name} (${outside.specialtyName}) on ${formatDate(date)} as an agreed exception: this doctor isn't in their list.`
                  : `${nurse.fullName} is with ${outside.name} (${outside.specialtyName}) on ${formatDate(date)}, who isn't one of their doctors.`,
                affectedNurseIds: [nurse.id],
                cellRefs: [{ nurseId: nurse.id, date }],
                date,
              });
            } else if (outside.kind === 'SPECIALTY') {
              findings.push({
                id: `h8-specialty-allocation-${nurse.id}-${date}`,
                category: 'RULE_VIOLATION',
                severity: outside.eligibility ? 'ERROR' : profileAllocation.soft || agreed ? 'WARN' : 'ERROR',
                message: outside.eligibility
                  ? `${nurse.fullName} is not eligible for ${outside.name} on ${formatDate(date)}. Review clinical eligibility in the nurse profile; a pairing exception cannot override it.`
                  : agreed
                  ? `${nurse.fullName} works in ${outside.name} on ${formatDate(date)} as an agreed exception: it isn't one of their specialties.`
                  : `${nurse.fullName} works in ${outside.name} on ${formatDate(date)}, which isn't one of their specialties.`,
                affectedNurseIds: [nurse.id],
                cellRefs: [{ nurseId: nurse.id, date }],
                date,
              });
            }
          }

          // Rule S1: Consecutive late duties ending at or after the rule's threshold time
          if (duty && duty.endTime >= s1LateThreshold) {
            if (consecutiveLateDuties === 0) {
              consecutiveLateStartDay = date;
            }
            consecutiveLateDuties++;
            if (s1Enabled && consecutiveLateDuties > maxLateAllowed) {
              findings.push({
                id: `s1-late-${nurse.id}-${date}`,
                category: 'RULE_VIOLATION',
                severity: s1Severity,
                message: `${nurse.fullName}: ${consecutiveLateDuties} late shifts in a row (most allowed: ${maxLateAllowed}), ${formatDate(consecutiveLateStartDay)} to ${formatDate(date)}.`,
                affectedNurseIds: [nurse.id],
                cellRefs: [{ nurseId: nurse.id, date }],
                date,
              });
            }
          } else {
            consecutiveLateDuties = 0;
            consecutiveLateStartDay = null;
          }

          // Rule H2: Max consecutive working days
          if (h2Enabled && consecutiveDays > maxConsecutiveDaysAllowed) {
            findings.push({
              id: `h2-days-${nurse.id}-${date}`,
              category: 'RULE_VIOLATION',
              severity: h2Severity,
              message: `${nurse.fullName}: ${consecutiveDays} shifts in a row (most allowed: ${maxConsecutiveDaysAllowed}), ending ${formatDate(date)}.`,
              affectedNurseIds: [nurse.id],
              cellRefs: [{ nurseId: nurse.id, date }],
              date,
            });
          }

          // Rule H3: Minimum rest between consecutive duties
          if (h3Enabled) {
            const yesterdayDate = i > 0 ? datesList[i - 1] : dayBefore(schedule.startDate, 1);
            const yesterdayAsgns =
              i > 0 ? nurseAssignments.filter((a) => a.date === yesterdayDate) : lastPriorShift ? [lastPriorShift] : [];
            if (yesterdayAsgns.length > 0) {
              const prevDuty = dutyMap.get(yesterdayAsgns[0].dutyWindowId);
              if (prevDuty && duty) {
                // Calculate hours between prevDuty.endTime and today duty.startTime
                const [prevEndH, prevEndM] = prevDuty.endTime.split(':').map(Number);
                const [currStartH, currStartM] = duty.startTime.split(':').map(Number);
                const restHours = (24 - prevEndH - prevEndM / 60) + (currStartH + currStartM / 60);

                if (restHours < minRestRequired) {
                  findings.push({
                    id: `h3-rest-${nurse.id}-${date}`,
                    category: 'RULE_VIOLATION',
                    severity: h3Severity,
                    message: `${nurse.fullName}: only ${restHours} h rest (needs ${minRestRequired} h) between ${formatDate(yesterdayDate)} (ends ${prevDuty.endTime}) and ${formatDate(date)} (starts ${duty.startTime}).`,
                    affectedNurseIds: [nurse.id],
                    cellRefs: [
                      { nurseId: nurse.id, date: yesterdayDate },
                      { nurseId: nurse.id, date },
                    ],
                    date,
                  });
                }
              }
            }
          }
        } else {
          consecutiveDays = 0;
          consecutiveLateDuties = 0;
          consecutiveLateStartDay = null;
        }
      }

      // Rule H9: most hours in any 7 days in a row, with the end of the previous roster. Shift
      // hours only, one shift a day, none on a day of approved leave (as the generator counts).
      if (h9.enabled) {
        const shiftByDate = new Map<string, Assignment>();
        [...priorByDate.values(), ...nurseAssignments].forEach((a) => {
          if (!shiftByDate.has(a.date)) shiftByDate.set(a.date, a);
        });
        const ownLeave = leaveEntries.filter((le) => le.nurseId === nurse.id && le.approved);
        const hoursOn = (d: string) => {
          const shift = shiftByDate.get(d);
          if (!shift || ownLeave.some((le) => d >= le.startDate && d <= le.endDate)) return 0;
          return calculateDutyDurationHours(dutyMap.get(shift.dutyWindowId));
        };
        for (const week of weeksOverLimit(schedule.startDate, schedule.endDate, hoursOn, h9.limit)) {
          findings.push({
            id: `h9-week-hours-${nurse.id}-${week.start}-${week.end}`,
            category: 'RULE_VIOLATION',
            severity: h9.hard ? 'ERROR' : 'WARN',
            message: `${nurse.fullName}: ${Math.round(week.hours * 10) / 10} h in 7 days, ${formatDate(week.start)} to ${formatDate(week.end)} (most allowed: ${h9.limit} h).`,
            affectedNurseIds: [nurse.id],
            cellRefs: nurseAssignments
              .filter((a) => a.date >= week.start && a.date <= week.end)
              .map((a) => ({ nurseId: nurse.id, date: a.date })),
            date: week.end,
            amount: week.hours,
          });
        }
      }

      // Hours by the shared rule: a leave day counts its leave (not also a shift on it),
      // and a day with two shifts counts one, as in the Hours tab and the emails.
      const tally = summarizeNurseHours(nurse, schedule, assignments, dutyMap, leaveEntries, leaveTypes, workingHoursPeriods);
      totalHours = tally.totalHours;

      // CATEGORY 4: HOURS IMBALANCE CHECKS & RULE H7 (Maximum Working Hours Limit)
      const balance = resolveNurseHoursBalance(nurse, schedule, dutyWindows, leaveEntries, leaveTypes, workingHoursPeriods, clinicSetup?.hoursHistory);
      const target = balance.targetHours;
      const hrs = (n: number) => Math.round(n * 10) / 10;
      // A roster that crosses a period end: each period part is checked on its own. Short by
      // less than one long shift is as close as whole shifts allow, so it is not reported.
      if (balance.parts.length > 1) {
        const longestShift = Math.max(4, ...dutyWindows.filter((d) => d.active !== false).map((d) => calculateDutyDurationHours(d)));
        for (const part of balance.parts) {
          const credited = countHoursInRange(nurse.id, part.startDate, part.endDate, assignments, dutyWindows, leaveEntries, leaveTypes).totalHours;
          if (credited < part.targetHours - longestShift) findings.push({
            id: `hours-part-short-${nurse.id}-${part.endDate}`, category: 'HOURS_IMBALANCE', severity: 'WARN',
            message: `${nurse.fullName}: ${hrs(credited)} of ${part.targetHours} h for the ${part.name} period (${part.startDate} to ${part.endDate}), ${hrs(part.targetHours - credited)} h short. What is not made up moves to the next period (at most twice).`,
            affectedNurseIds: [nurse.id], cellRefs: [],
          });
        }
      }
      if (balance.deferredHours > 0) findings.push({
        id: `hours-deferred-${nurse.id}`, category: 'HOURS_IMBALANCE', severity: 'INFO',
        message: `${nurse.fullName}: ${hrs(balance.deferredHours)} h still owed wait for a later roster, so this roster asks at most 10% of its own hours extra.`,
        affectedNurseIds: [nurse.id], cellRefs: [],
      });
      if (Math.abs(balance.writtenOffHours) >= 0.5) findings.push({
        id: `hours-written-off-${nurse.id}`, category: 'HOURS_IMBALANCE', severity: 'INFO',
        message: `${nurse.fullName}: ${hrs(Math.abs(balance.writtenOffHours))} h ${balance.writtenOffHours > 0 ? 'short' : 'ahead'} were carried twice without being settled and are written off.`,
        affectedNurseIds: [nurse.id], cellRefs: [],
      });
      if (clinicSetup?.hoursHistory && rosterOverlaps.length === 0 && h7Enabled) {
        for (const end of hoursCheckpoints(schedule, workingHoursPeriods).filter(d => d < schedule.endDate)) {
          const budget = resolveNurseHoursBalance(nurse, schedule, dutyWindows, leaveEntries, leaveTypes, workingHoursPeriods, clinicSetup.hoursHistory, end).targetHours;
          const upToEnd = countHoursInRange(nurse.id, schedule.startDate, end, assignments, dutyWindows, leaveEntries, leaveTypes);
          const credited = upToEnd.totalHours;
          const ceiling = hoursCeiling(budget, h7TolerancePct);
          // Shift hours against the limit less leave, as the engine does (leave alone never breaks it).
          const allowedByEnd = shiftHoursAllowed(budget, upToEnd.leaveHours, h7TolerancePct);
          if (upToEnd.dutyHours > allowedByEnd) findings.push({
            id: `h7-period-${nurse.id}-${end}`, category: 'RULE_VIOLATION', severity: h7Severity,
            message: `${nurse.fullName}: ${Math.round(credited * 10) / 10} h by ${end}, above the ${ceiling} h limit after carried hours.`,
            affectedNurseIds: [nurse.id], cellRefs: [], amount: upToEnd.dutyHours - allowedByEnd,
          });
        }
      }
      const maxAllowed = hoursCeiling(target, h7TolerancePct);
      // The hours limit counts leave, but leave alone never breaks it (shared with the engine).
      const shiftHoursOver = tally.dutyHours - shiftHoursAllowed(target, tally.leaveHours, h7TolerancePct);
      const overLimit = shiftHoursOver > 0;
      const paceRatio = target > 0 ? totalHours / target : 1;
      const h = (n: number) => Math.round(n * 10) / 10;

      if (paceRatio < 0.75) {
        const delta = totalHours - target;
        findings.push({
          id: `hours-low-${nurse.id}`,
          category: 'HOURS_IMBALANCE',
          severity: 'WARN',
          message: `${nurse.fullName}: ${h(totalHours)} / ${target} h, ${h(Math.abs(delta))} h short.`,
          affectedNurseIds: [nurse.id],
          cellRefs: [],
        });
      } else if (h7Enabled && overLimit) {
        const delta = totalHours - target;
        findings.push({
          id: `h7-hours-over-${nurse.id}`,
          category: h7Severity === 'ERROR' ? 'RULE_VIOLATION' : 'HOURS_IMBALANCE',
          severity: h7Severity,
          message: `${nurse.fullName}: ${h(totalHours)} / ${target} h, ${h(delta)} h over (most allowed: ${maxAllowed} h).`,
          affectedNurseIds: [nurse.id],
          cellRefs: nurseAssignments.slice(0, 1).map((a) => ({ nurseId: a.nurseId, date: a.date })),
          amount: shiftHoursOver,
        });
      } else if (paceRatio > h7TolerancePct) {
        const delta = totalHours - target;
        findings.push({
          id: `hours-over-${nurse.id}`,
          category: 'HOURS_IMBALANCE',
          severity: 'WARN',
          message: `${nurse.fullName}: ${h(totalHours)} / ${target} h, ${h(delta)} h over.`,
          affectedNurseIds: [nurse.id],
          cellRefs: nurseAssignments.slice(0, 1).map((a) => ({ nurseId: a.nurseId, date: a.date })),
        });
      }
    });

    const boundary = followingRosterFindings(schedule, assignments, nurses, dutyWindows, leaveEntries, rules, clinicSetup);
    const finalFindings = mergeFollowingRosterFindings(findings, boundary);
    const errorCount = finalFindings.filter((f) => f.severity === 'ERROR').length;
    const warnCount = finalFindings.filter((f) => f.severity === 'WARN').length;
    const infoCount = finalFindings.filter((f) => f.severity === 'INFO').length;

    return {
      scheduleId: schedule.id,
      timestamp: new Date().toISOString(),
      errorCount,
      warnCount,
      infoCount,
      findings: finalFindings,
      hourlyCoverageMap,
    };
  }
}
