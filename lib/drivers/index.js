import { acpDriver } from './acp.js';
import { agyDriver } from './agy.js';
import { claudeDriver } from './claude.js';
import { codexDriver } from './codex.js';

const DRIVERS = [claudeDriver, codexDriver, agyDriver, acpDriver];
const BY_ID = new Map(DRIVERS.map((driver) => [driver.id, driver]));

export function getDriver(id) {
  return BY_ID.get(id);
}

export function listDrivers() {
  return DRIVERS;
}

export function isValidDriver(id) {
  return BY_ID.has(id);
}
