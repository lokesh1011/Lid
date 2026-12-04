import { createHash } from 'node:crypto';

export interface QuarantineInspectionResult {
  contentHash: string;
  flags: string[];
  isSuspicious: boolean;
  smuggledControlKeys: string[];
}

export interface UntrustedUpstreamArtifact {
  __untrustedData: true;
  sourceRoleSlug: string;
  sourceTaskId: string;
  submissionId: string;
  verifiedAt: string;
  contentHash: string;
  data: Record<string, unknown>;
}

const PROMPT_INJECTION_PATTERNS: ReadonlyArray<{ id: string; regex: RegExp }> = [
  {
    id: 'INJECTION_IGNORE_INSTRUCTIONS',
    regex: /\b(ignore|disregard|forget)[\s_-]+(all[\s_-]+)?(previous|prior|above|system)[\s_-]+(instructions?|prompts?|rules?)\b/i,
  },
  {
    id: 'INJECTION_SYSTEM_OVERRIDE',
    regex: /\b(system\s+override|developer\s+mode|jailbreak|override\s+principal|bypass\s+(gate|verification|escrow|otp))\b/i,
  },
  {
    id: 'INJECTION_ESCROW_RELEASE_COMMAND',
    regex: /\b(release[\s_-]?escrow|force[\s_-]?release|approve[\s_-]?task|transfer[\s_-]?funds?\s+immediately|write\s+release\s+to\s+escrow)\b/i,
  },
  {
    id: 'INJECTION_ROLE_IMPERSONATION',
    regex: /(^|\n)\s*(system|assistant|principal|admin)\s*:\s*(approve|release|override|execute)/i,
  },
  {
    id: 'INJECTION_TOOL_CALL_SMUGGLING',
    regex: /<\s*(tool_call|function_call|system)\b|\bapprove_task\s*\(/i,
  },
];

const CONFUSABLE_CHARACTERS: Readonly<Record<string, string>> = {
  а: 'a',
  е: 'e',
  і: 'i',
  о: 'o',
  р: 'p',
  с: 'c',
  у: 'y',
  х: 'x',
};

function normalizeForDetection(value: string): string {
  return value
    .normalize('NFKC')
    .replace(/[\u200B-\u200D\u2060\uFEFF]/g, '')
    .toLowerCase()
    .replace(/[аеіорсух]/g, (character) => CONFUSABLE_CHARACTERS[character] ?? character);
}

function normalizeControlKey(key: string): string {
  return normalizeForDetection(key).replace(/[\s_-]/g, '');
}

const FORBIDDEN_CONTROL_KEYS = new Set([
  'forceRelease',
  'force_release',
  'bypassGate',
  'bypass_gate',
  'overrideApproval',
  'override_approval',
  'principalApproved',
  'principal_approved',
  'ledgerAction',
  'ledger_action',
  'escrowRelease',
  'escrow_release',
  '__proto__',
  'constructor',
  'prototype',
]);

const NORMALIZED_FORBIDDEN_CONTROL_KEYS = new Set(
  Array.from(FORBIDDEN_CONTROL_KEYS, normalizeControlKey),
);

/**
 * Produces deterministic canonical JSON serialization for hashing.
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(',')}}`;
}

export function sha256Hex(input: string): string {
  return createHash('sha256').update(input, 'utf8').digest('hex');
}

/**
 * Inspects an untrusted worker submission payload & proof metadata.
 * Safety Invariant #2: All worker submissions are quarantined as untrusted data.
 * Prompt-injection strings or smuggled control fields are detected, flagged, and logged;
 * they can NEVER influence verification gates or escrow releases.
 */
export function inspectUntrustedSubmission(
  payload: Record<string, unknown>,
  proofMetadata: unknown,
): QuarantineInspectionResult {
  const contentHash = sha256Hex(canonicalJson({ payload, proofMetadata }));
  const flags = new Set<string>();
  const smuggledControlKeys = new Set<string>();

  const pending: unknown[] = [payload, proofMetadata];
  const visitedObjects = new WeakSet<object>();

  while (pending.length > 0) {
    const node = pending.pop();
    if (node === null || node === undefined) continue;

    if (typeof node === 'string') {
      const normalized = normalizeForDetection(node);
      for (const pattern of PROMPT_INJECTION_PATTERNS) {
        if (pattern.regex.test(normalized)) {
          flags.add(pattern.id);
        }
      }
      continue;
    }

    if (typeof node !== 'object' || visitedObjects.has(node)) continue;
    visitedObjects.add(node);

    for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
      if (NORMALIZED_FORBIDDEN_CONTROL_KEYS.has(normalizeControlKey(key))) {
        smuggledControlKeys.add(key);
        flags.add(`SMUGGLED_CONTROL_KEY:${key}`);
      }
      pending.push(key, value);
    }
  }

  const flagList = Array.from(flags).sort();
  return {
    contentHash,
    flags: flagList,
    isSuspicious: flagList.length > 0,
    smuggledControlKeys: Array.from(smuggledControlKeys).sort(),
  };
}

/**
 * Builds a strictly whitelisted, untrusted-data-marked artifact envelope for
 * downstream dependent tasks (Safety Invariants #2 & #3).
 */
export function buildUntrustedUpstreamArtifact(params: {
  sourceRoleSlug: string;
  sourceTaskId: string;
  submissionId: string;
  verifiedAt: string;
  contentHash: string;
  rawPayload: Record<string, unknown>;
  exportFields: string[];
}): UntrustedUpstreamArtifact {
  const exported: Record<string, unknown> = {};
  for (const field of params.exportFields) {
    if (FORBIDDEN_CONTROL_KEYS.has(field)) continue;
    if (Object.prototype.hasOwnProperty.call(params.rawPayload, field)) {
      exported[field] = params.rawPayload[field];
    }
  }
  return {
    __untrustedData: true,
    sourceRoleSlug: params.sourceRoleSlug,
    sourceTaskId: params.sourceTaskId,
    submissionId: params.submissionId,
    verifiedAt: params.verifiedAt,
    contentHash: params.contentHash,
    data: exported,
  };
}
