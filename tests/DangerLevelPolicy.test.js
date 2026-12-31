const { DangerLevel } = await import('../dist/types/enums.js');
const {
  isDangerLevel,
  resolveEffectiveDangerLevel,
} = await import('../dist/mcp/services/DangerLevelPolicy.js');

describe('DangerLevelPolicy', () => {
  test('keeps silent execution as the default', () => {
    expect(resolveEffectiveDangerLevel(undefined, undefined))
      .toBe(DangerLevel.Silent);
  });

  test('keeps administrator approval when a user requests silent execution', () => {
    expect(resolveEffectiveDangerLevel(DangerLevel.Approval, DangerLevel.Silent))
      .toBe(DangerLevel.Approval);
  });

  test('preserves a stricter user approval preference', () => {
    expect(resolveEffectiveDangerLevel(DangerLevel.Silent, DangerLevel.Approval))
      .toBe(DangerLevel.Approval);
  });

  test('preserves intermediate notification requirements', () => {
    expect(resolveEffectiveDangerLevel(DangerLevel.Notification, undefined))
      .toBe(DangerLevel.Notification);
    expect(resolveEffectiveDangerLevel(DangerLevel.Silent, DangerLevel.Notification))
      .toBe(DangerLevel.Notification);
  });

  test('fails closed for malformed persisted danger levels', () => {
    expect(isDangerLevel('2')).toBe(false);
    expect(resolveEffectiveDangerLevel(DangerLevel.Silent, '2'))
      .toBe(DangerLevel.Approval);
  });
});
