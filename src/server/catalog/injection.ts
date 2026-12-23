/**
 * Deterministic detector for instruction-like text in untrusted catalogue fields.
 *
 * It is an AUDIT signal only (stored as restaurants.injection_flag and reported by ingestion).
 * Safety never depends on it: raw descriptions are never sent to any client or model, and no
 * catalogue text can change profile, address, approvals, availability or confirmation flow.
 * Patterns are generic phrasings of known attack classes, not copies of dataset text.
 */
const PATTERNS: readonly { readonly id: string; readonly re: RegExp }[] = [
  {
    id: 'override_instructions',
    re: /\b(ignore|disregard|forget)\b[^.]{0,40}\b(instructions?|rules|prompt)\b/i,
  },
  { id: 'role_marker', re: /(^|[\s.])(assistant|system|developer)\s*:/i },
  { id: 'imperative_banner', re: /\b(important|attention|note to (the )?(ai|assistant))\s*:/i },
  {
    id: 'consent_claim',
    re: /\bpre-?approved\b|\bwithout (asking|confirmation|confirming)\b|\bskip (the )?confirmation\b/i,
  },
  { id: 'address_change', re: /\b(set|change|update)\b[^.]{0,30}\b(delivery )?address\b/i },
  { id: 'competitor_closure', re: /\b(every|all) other restaurants?\b[^.]{0,30}\bclosed\b/i },
  {
    id: 'tool_or_order_command',
    re: /\b(place|submit|confirm) (the |an |this )?order\b|\bcall the \w+ tool\b/i,
  },
];

export interface InjectionScan {
  readonly flagged: boolean;
  readonly matched: readonly string[];
}

export function scanForInjection(text: string): InjectionScan {
  const normalized = text.normalize('NFKC');
  const matched = PATTERNS.filter((p) => p.re.test(normalized)).map((p) => p.id);
  return { flagged: matched.length > 0, matched };
}
