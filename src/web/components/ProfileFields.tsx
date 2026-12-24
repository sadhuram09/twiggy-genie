import type { Diet } from '../lib/api';
import { ALLERGENS, CITIES, DIETS } from '../lib/api';
import { allergenLabel } from '../lib/format';

export interface ProfileDraft {
  city: string;
  diet: Diet;
  allergens: string[];
  budget: string;
}

/** City, diet, allergens and default budget: shared by sign-up and settings. */
export function ProfileFields({
  draft,
  onChange,
  idPrefix,
}: {
  draft: ProfileDraft;
  onChange: (d: ProfileDraft) => void;
  idPrefix: string;
}) {
  const toggle = (a: string) =>
    onChange({
      ...draft,
      allergens: draft.allergens.includes(a)
        ? draft.allergens.filter((x) => x !== a)
        : [...draft.allergens, a],
    });
  return (
    <>
      <div className="field-row">
        <div className="field">
          <label htmlFor={`${idPrefix}-city`}>
            City <span className="req">required</span>
          </label>
          <select
            id={`${idPrefix}-city`}
            value={draft.city}
            onChange={(e) => onChange({ ...draft, city: e.target.value })}
          >
            {CITIES.map((c) => (
              <option key={c}>{c}</option>
            ))}
          </select>
        </div>
        <div className="field">
          <label htmlFor={`${idPrefix}-budget`}>
            Default budget per order <span className="opt">optional</span>
          </label>
          <div className="input-prefix">
            <span aria-hidden="true">₹</span>
            <input
              id={`${idPrefix}-budget`}
              inputMode="numeric"
              placeholder="e.g. 500"
              value={draft.budget}
              onChange={(e) =>
                onChange({ ...draft, budget: e.target.value.replace(/[^0-9]/g, '').slice(0, 6) })
              }
              aria-describedby={`${idPrefix}-budget-hint`}
            />
          </div>
          <p className="hint" id={`${idPrefix}-budget-hint`}>
            Orders above it need your extra approval.
          </p>
        </div>
      </div>
      <fieldset className="field">
        <legend>
          Diet <span className="req">required</span>
        </legend>
        <div className="segmented" role="radiogroup">
          {DIETS.map((d) => (
            <label key={d.id} className={draft.diet === d.id ? 'on' : ''}>
              <input
                type="radio"
                name={`${idPrefix}-diet`}
                value={d.id}
                checked={draft.diet === d.id}
                onChange={() => onChange({ ...draft, diet: d.id })}
              />
              {d.label}
            </label>
          ))}
        </div>
      </fieldset>
      <fieldset className="field">
        <legend>
          Allergies <span className="opt">optional</span>
        </legend>
        <div className="chips">
          {ALLERGENS.map((a) => (
            <label key={a} className={`chip ${draft.allergens.includes(a) ? 'on' : ''}`}>
              <input
                type="checkbox"
                checked={draft.allergens.includes(a)}
                onChange={() => toggle(a)}
              />
              {allergenLabel(a)}
            </label>
          ))}
        </div>
        <p className="hint">
          Genie blocks dishes whose catalogue record lists these. Catalogue data can be incomplete,
          so this is not a medical guarantee: check with the restaurant if an allergy is severe.
        </p>
      </fieldset>
    </>
  );
}

export function budgetValue(s: string): number | null {
  const n = Number(s);
  return s.trim() === '' || !Number.isFinite(n) || n <= 0 ? null : n;
}
