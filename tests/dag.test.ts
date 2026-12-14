import { describe, expect, it } from 'vitest';
import { OrgSpecSchema, compileRoleDag, LidError } from 'lid-protocol';

const role = (slug: string, dependsOn: string[] = [], budgetMinor = 1_000) => ({
  slug,
  title: `Role ${slug}`,
  description: `Step ${slug}`,
  participantKind: 'AI_AGENT' as const,
  requiredCapabilities: ['analysis'],
  dependsOn,
  budgetMinor,
  claimTtlSeconds: 600,
  taskPayload: { key: 'val', slug },
  acceptance: {
    jsonSchema: { type: 'object', required: ['ok'] },
    requirePrincipalApproval: false,
    exportFields: ['ok'],
  },
});

const org = (roles: ReturnType<typeof role>[], budgetCapMinor: number) =>
  OrgSpecSchema.parse({
    principalId: 'pri_1',
    title: 'Test Org',
    currency: 'USD',
    budgetCapMinor,
    ttlSeconds: 3600,
    roles,
  });

function errorCode(run: () => unknown): string | undefined {
  try {
    run();
  } catch (err) {
    return (err as LidError).code;
  }
  return undefined;
}

describe('compileRoleDag — valid topologies', () => {
  it('orders a diamond DAG and records the longest path depth', () => {
    // Declaration order is deliberately not topological.
    const compiled = compileRoleDag(
      org(
        [
          role('rd', ['rb', 'rc']),
          role('rb', ['ra']),
          role('rc', ['ra']),
          role('ra'),
        ],
        10_000,
      ),
    );

    expect(compiled.topologicalOrder).toEqual(['ra', 'rb', 'rc', 'rd']);
    expect(compiled.depthByRole).toEqual({ ra: 0, rb: 1, rc: 1, rd: 2 });
    expect(compiled.downstreamByRole).toEqual({
      ra: ['rb', 'rc'],
      rb: ['rd'],
      rc: ['rd'],
      rd: [],
    });
    expect(compiled.rolesBySlug.size).toBe(4);
  });

  it('keeps declaration order for independent roots', () => {
    const compiled = compileRoleDag(
      org([role('ra'), role('rb', ['ra']), role('rc')], 10_000),
    );

    expect(compiled.topologicalOrder).toEqual(['ra', 'rc', 'rb']);
    expect(compiled.depthByRole).toEqual({ ra: 0, rc: 0, rb: 1 });
  });

  it('counts a repeated dependency once', () => {
    const compiled = compileRoleDag(
      org([role('ra'), role('rb', ['ra', 'ra'])], 10_000),
    );

    expect(compiled.topologicalOrder).toEqual(['ra', 'rb']);
    expect(compiled.depthByRole).toEqual({ ra: 0, rb: 1 });
    expect(compiled.downstreamByRole.rb).toEqual([]);
  });

  it('reports zero contingency when the role budgets use the cap exactly', () => {
    const compiled = compileRoleDag(
      org([role('ra', [], 4_000), role('rb', ['ra'], 6_000)], 10_000),
    );

    expect(compiled.totalRoleBudgetMinor).toBe(10_000);
    expect(compiled.contingencyMinor).toBe(0);
  });
});

describe('compileRoleDag — rejected topologies', () => {
  it('rejects a three-node cycle and names the nodes', () => {
    const spec = org(
      [role('ra', ['rc']), role('rb', ['ra']), role('rc', ['rb'])],
      10_000,
    );

    expect(errorCode(() => compileRoleDag(spec))).toBe('DAG_CYCLE_DETECTED');
    try {
      compileRoleDag(spec);
    } catch (err) {
      expect((err as LidError).details?.cycleNodes).toEqual(['ra', 'rb', 'rc']);
    }
  });

  it('rejects a self-dependency', () => {
    const spec = org([role('ra', ['ra'])], 10_000);

    expect(errorCode(() => compileRoleDag(spec))).toBe('DAG_CYCLE_DETECTED');
    expect(() => compileRoleDag(spec)).toThrow(/cannot depend on itself/i);
  });

  it('rejects an unknown dependency slug', () => {
    const spec = org([role('ra'), role('rb', ['missing'])], 10_000);

    expect(errorCode(() => compileRoleDag(spec))).toBe('DAG_MISSING_DEPENDENCY');
    expect(() => compileRoleDag(spec)).toThrow(/unknown role "missing"/i);
  });

  it('rejects a duplicate role slug', () => {
    const spec = org([role('ra'), role('ra', [], 2_000)], 10_000);

    expect(errorCode(() => compileRoleDag(spec))).toBe('VALIDATION_ERROR');
    expect(() => compileRoleDag(spec)).toThrow(/duplicate role slug/i);
  });

  it('rejects one cent over the org budget cap', () => {
    const spec = org([role('ra', [], 5_000), role('rb', [], 5_001)], 10_000);

    expect(errorCode(() => compileRoleDag(spec))).toBe('BUDGET_EXCEEDED');
    expect(() => compileRoleDag(spec)).toThrow(/exceeds org budgetCapMinor/i);
  });

  it('rejects a non-integer role budget', () => {
    const baseSpec = org([role('ra', [], 1_000)], 10_000);
    const fractionalSpec = {
      ...baseSpec,
      roles: [{ ...baseSpec.roles[0]!, budgetMinor: 1_000.5 }],
    };

    expect(errorCode(() => compileRoleDag(fractionalSpec))).toBe('VALIDATION_ERROR');
  });
});
