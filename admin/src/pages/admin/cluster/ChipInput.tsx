import { useState, type KeyboardEvent } from 'react';
import { X } from 'lucide-react';
import { Input } from '../../../components/ui';

type Props = {
  values: string[];
  onChange: (values: string[]) => void;
  placeholder: string;
  /** Turns what was typed into the value to add, or an error sentence. */
  parse: (text: string) => { value: string } | { error: string };
  /** Values offered under the box (tags other regions use). */
  suggestions?: string[];
  max?: number;
  disabled?: boolean;
  'aria-label': string;
};

/** A list of short values (tags, pincodes): type one and press Enter or comma; Backspace removes the last. */
const ChipInput = ({ values, onChange, placeholder, parse, suggestions = [], max = 60, disabled, 'aria-label': ariaLabel }: Props) => {
  const [text, setText] = useState('');
  const [error, setError] = useState<string | null>(null);

  const add = (raw: string) => {
    const parts = raw.split(/[,\n]+/).map((p) => p.trim()).filter(Boolean);
    if (!parts.length) return;
    let next = values;
    for (const part of parts) {
      const parsed = parse(part);
      if ('error' in parsed) return setError(parsed.error);
      if (next.some((v) => v.toLowerCase() === parsed.value.toLowerCase())) continue;
      if (next.length >= max) return setError(`${max} at most`);
      next = [...next, parsed.value];
    }
    setError(null);
    setText('');
    if (next !== values) onChange(next);
  };

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter' || e.key === ',') {
      e.preventDefault();
      add(text);
    } else if (e.key === 'Backspace' && !text && values.length) {
      onChange(values.slice(0, -1));
    }
  };

  const offered = suggestions.filter((s) => !values.some((v) => v.toLowerCase() === s.toLowerCase())).slice(0, 8);

  return (
    <div className="space-y-2">
      {values.length > 0 && (
        <ul className="flex flex-wrap gap-1.5">
          {values.map((v) => (
            <li key={v} className="inline-flex items-center gap-1 rounded border border-gray-300 bg-gray-50 py-0.5 pl-2 pr-1 text-xs font-medium text-gray-800">
              {v}
              <button
                type="button"
                disabled={disabled}
                onClick={() => onChange(values.filter((x) => x !== v))}
                aria-label={`Remove ${v}`}
                className="rounded p-0.5 text-gray-500 transition-colors hover:bg-gray-200 hover:text-gray-900 focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500"
              >
                <X className="h-3 w-3" />
              </button>
            </li>
          ))}
        </ul>
      )}
      <Input
        value={text}
        disabled={disabled}
        placeholder={placeholder}
        aria-label={ariaLabel}
        invalid={Boolean(error)}
        onChange={(e) => { setText(e.target.value); setError(null); }}
        onKeyDown={onKeyDown}
        onBlur={() => add(text)}
      />
      {error && <p role="alert" className="text-xs text-red-700">{error}</p>}
      {offered.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5 text-xs text-gray-500">
          <span>Used elsewhere:</span>
          {offered.map((s) => (
            <button
              key={s}
              type="button"
              disabled={disabled}
              onClick={() => add(s)}
              className="rounded border border-gray-200 bg-white px-1.5 py-0.5 text-gray-700 transition-colors hover:bg-gray-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500"
            >
              {s}
            </button>
          ))}
        </div>
      )}
    </div>
  );
};

export default ChipInput;
