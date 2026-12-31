import { DangerLevel } from '../../types/enums.js';

export function isDangerLevel(value: unknown): value is DangerLevel {
  return value === DangerLevel.Silent
    || value === DangerLevel.Notification
    || value === DangerLevel.Approval;
}

/**
 * Resolve danger levels from most-trusted to least-trusted configuration.
 * Higher numeric values are stricter. Invalid persisted values fail closed.
 */
export function resolveEffectiveDangerLevel(...dangerLevels: readonly unknown[]): DangerLevel {
  let effectiveDangerLevel = DangerLevel.Silent;

  for (const dangerLevel of dangerLevels) {
    if (dangerLevel === undefined) {
      continue;
    }
    if (!isDangerLevel(dangerLevel)) {
      return DangerLevel.Approval;
    }
    if (dangerLevel > effectiveDangerLevel) {
      effectiveDangerLevel = dangerLevel;
    }
  }

  return effectiveDangerLevel;
}
