import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { TOOL_NAMES, TOOLS, toToolError } from '../../src/server/mcp/tools.js';
import { DomainError } from '../../src/server/commerce/errors.js';

/**
 * Contract reconciliation: the brief (authoritative) fixes the eight tool names and the
 * confirmation flow; research/R02_TOOL_SCHEMAS.json is the R02 design; the M3 zod schemas
 * are what the server advertises. Every R02 field must still exist with the same required
 * set, and every deviation is listed here explicitly.
 */
const r02 = JSON.parse(readFileSync('research/R02_TOOL_SCHEMAS.json', 'utf8')) as {
  tools: Record<string, { inputSchema: JsonObj; outputSchema: JsonObj; annotations?: JsonObj }>;
  $defs: Record<string, JsonObj>;
  examples: { name: string; schema: string[]; value: unknown }[];
  error_codes: Record<string, unknown>;
};
type JsonObj = { properties?: Record<string, unknown>; required?: string[] } & Record<
  string,
  unknown
>;

/** Deliberate M3 additions (documented in docs/M3_MCP_SERVER.md §Contract reconciliation). */
const ADDED_INPUT: Record<string, string[]> = {
  search_restaurants: ['city'],
  get_menu: ['limit', 'offset'],
};
const ADDED_OUTPUT: Record<string, string[]> = {
  get_menu: ['page'],
  preview_order: ['pending_approvals'],
  track_order: ['time_scale'],
};
/** Cart fields added in M2 (explicit limit and readiness), required for view_cart in M3. */
const ADDED_CART = ['checkout_ready', 'explicit_max_total_inr', 'within_explicit_limit'];
/**
 * Annotation deviations from R02, deliberately more cautious: add_to_cart can remove lines or
 * empty the cart (replace_cart), and place_order is an irreversible commitment.
 */
const ANNOTATION_OVERRIDES: Record<string, Record<string, boolean>> = {
  add_to_cart: { destructiveHint: true },
  place_order: { destructiveHint: true },
};

const BRIEF_ORDER = [
  'search_restaurants',
  'get_menu',
  'add_to_cart',
  'view_cart',
  'preview_order',
  'place_order',
  'track_order',
  'cancel_order',
];

const json = (s: z.ZodType, io: 'input' | 'output') =>
  z.toJSONSchema(s, { io, unrepresentable: 'any' }) as JsonObj;

describe('MCP tool contract', () => {
  it('exposes exactly the eight tools named in the brief, in its order', () => {
    expect([...TOOL_NAMES]).toEqual(BRIEF_ORDER);
    expect(TOOLS.map((t) => t.name)).toEqual(BRIEF_ORDER);
    expect(Object.keys(r02.tools).sort()).toEqual([...BRIEF_ORDER].sort());
  });

  it.each(BRIEF_ORDER)(
    '%s keeps every R02 field and required set; additions are explicit',
    (name) => {
      const tool = TOOLS.find((t) => t.name === name)!;
      const design = r02.tools[name]!;
      for (const [kind, ours, theirs, added] of [
        ['input', json(tool.inputSchema, 'input'), design.inputSchema, ADDED_INPUT[name] ?? []],
        [
          'output',
          json(tool.outputSchema, 'output'),
          design.outputSchema,
          ADDED_OUTPUT[name] ?? [],
        ],
      ] as const) {
        const mine = Object.keys(ours.properties ?? {}).sort();
        const r = Object.keys(theirs.properties ?? {}).sort();
        expect(mine, `${name} ${kind} properties`).toEqual([...r, ...added].sort());
        expect([...(ours.required ?? [])].sort(), `${name} ${kind} required`).toEqual(
          kind === 'input' ? [...(theirs.required ?? [])].sort() : (ours.required ?? []).sort(),
        );
      }
      const input = json(tool.inputSchema, 'input');
      expect(input['additionalProperties'], `${name} rejects unknown arguments`).toBe(false);
      expect(Object.keys(input.properties ?? {})).not.toContain('user_id');
    },
  );

  it('keeps every R02 cart field; the M2 additions are explicit', () => {
    const cart = TOOLS.find((t) => t.name === 'view_cart')!;
    const ours = json(cart.outputSchema, 'output') as { properties: { cart: JsonObj } };
    const mine = Object.keys(ours.properties.cart.properties ?? {}).sort();
    const theirs = Object.keys(r02.$defs['Cart']!.properties ?? {});
    expect(mine).toEqual([...theirs, ...ADDED_CART].sort());
  });

  it('accepts every R02 input example (clients written against R02 keep working)', () => {
    let n = 0;
    for (const ex of r02.examples) {
      if (ex.schema[0] !== 'tools' || ex.schema[2] !== 'inputSchema') continue;
      const [, name, which] = ex.schema as [string, string, 'inputSchema' | 'outputSchema'];
      const tool = TOOLS.find((t) => t.name === name)!;
      const schema = which === 'inputSchema' ? tool.inputSchema : tool.outputSchema;
      const r = schema.safeParse(ex.value);
      expect(r.success, `${ex.name}: ${r.success ? '' : JSON.stringify(r.error.issues[0])}`).toBe(
        true,
      );
      n++;
    }
    expect(n).toBeGreaterThanOrEqual(6);
  });

  it('annotations match R02 except the documented, more cautious overrides', () => {
    for (const tool of TOOLS) {
      const want = {
        ...(r02.tools[tool.name]!.annotations ?? {}),
        ...ANNOTATION_OVERRIDES[tool.name],
      };
      for (const [k, v] of Object.entries(want)) {
        if (k === 'title') continue;
        expect(
          (tool.annotations as unknown as Record<string, unknown>)[k],
          `${tool.name}.${k}`,
        ).toBe(v);
      }
    }
  });

  it('bounds every string and array input (no unbounded arguments)', () => {
    const walk = (s: unknown, path: string): string[] => {
      if (!s || typeof s !== 'object') return [];
      const o = s as Record<string, unknown>;
      const bad: string[] = [];
      if (o['type'] === 'string' && o['maxLength'] === undefined && !o['enum'] && !o['pattern'])
        bad.push(path);
      if (o['type'] === 'array' && o['maxItems'] === undefined) bad.push(path);
      for (const [k, v] of Object.entries(o)) bad.push(...walk(v, `${path}.${k}`));
      return bad;
    };
    for (const tool of TOOLS) {
      expect(walk(json(tool.inputSchema, 'input'), tool.name)).toEqual([]);
    }
  });

  it('maps every domain error code to a stable, non-leaking tool error', () => {
    for (const code of Object.keys(r02.error_codes)) {
      let e: unknown;
      try {
        e = new DomainError(code as never, 'msg');
      } catch {
        continue;
      }
      const out = toToolError(e);
      expect(out.code).toMatch(/^[A-Z_]+$/);
      expect(out.next_action.length).toBeGreaterThan(5);
    }
    const internal = toToolError(new Error('relation "users" does not exist at SELECT ...'));
    expect(internal).toMatchObject({ code: 'INTERNAL_ERROR', retryable: false });
    expect(JSON.stringify(internal)).not.toMatch(/relation|SELECT|users/);
    for (const code of ['ALLERGEN_CONFLICT', 'DIET_CONFLICT', 'SPENDING_LIMIT_LOCKED']) {
      const t = toToolError(new DomainError(code as never, 'x'));
      expect(t.retryable, code).toBe(false);
      expect(t.next_action, code).toMatch(/Do not retry|Only the user/);
    }
  });
});
