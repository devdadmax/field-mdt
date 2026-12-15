import { addUnit, type BoardState, emptyBoard, type OpLog, submit } from './engine';
import type { Op } from './protocol';

/** Demo roster. Every name and address here is made up. */
export const DEMO_UNITS = [
  { id: 'M12', callsign: 'Medic 12', kind: 'ALS ambulance' },
  { id: 'M15', callsign: 'Medic 15', kind: 'ALS ambulance' },
  { id: 'M21', callsign: 'Medic 21', kind: 'BLS ambulance' },
  { id: 'E7', callsign: 'Engine 7', kind: 'Engine' },
  { id: 'L3', callsign: 'Ladder 3', kind: 'Ladder' },
  { id: 'BC1', callsign: 'Battalion 1', kind: 'Command' },
] as const;

const SEED_AT = '2026-01-01T00:00:00.000Z';

export const DEMO_OPS: Op[] = [
  {
    type: 'incident.create',
    opId: 'seed-1',
    at: SEED_AT,
    incidentId: 'demo-chest-pain',
    nature: 'Chest pain',
    address: '1420 Harbor Rd, Apt 3B',
    priority: 1,
  },
  {
    type: 'incident.create',
    opId: 'seed-2',
    at: SEED_AT,
    incidentId: 'demo-mvc',
    nature: 'Vehicle crash, unknown injuries',
    address: 'County Rd 9 at Mill Creek Rd',
    priority: 2,
  },
  { type: 'unit.assign', opId: 'seed-3', at: SEED_AT, unitId: 'M12', incidentId: 'demo-chest-pain' },
  { type: 'unit.assign', opId: 'seed-4', at: SEED_AT, unitId: 'E7', incidentId: 'demo-chest-pain' },
  { type: 'unit.assign', opId: 'seed-5', at: SEED_AT, unitId: 'M15', incidentId: 'demo-mvc' },
  {
    type: 'incident.note',
    opId: 'seed-6',
    at: SEED_AT,
    incidentId: 'demo-chest-pain',
    text: 'Caller reports 58 y/o male, conscious and breathing. Gate code 4471.',
  },
];

/** The roster with no ops applied: the starting point for replaying a log. */
export function demoRoster(now: string): BoardState {
  const state = emptyBoard();
  for (const unit of DEMO_UNITS) addUnit(state, unit, now);
  return state;
}

export function seedDemo(log: OpLog, now: string): BoardState {
  const state = demoRoster(now);
  submit(state, log, 'system', DEMO_OPS, now);
  return state;
}
