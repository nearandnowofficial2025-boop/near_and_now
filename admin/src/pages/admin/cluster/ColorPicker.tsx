import { useEffect, useState } from 'react';
import { Check } from 'lucide-react';
import { Input } from '../../../components/ui';
import { cn } from '../../../utils/cn';
import { HEX_RE, hexToRgb, rgbToHex, textOn } from '../../../utils/clusterGeo';

type Props = {
  value: string;
  onChange: (hex: string) => void;
  palette: string[];
  /** Colours other regions already use, marked so two neighbours are not given the same one by accident. */
  taken?: string[];
  disabled?: boolean;
};

/**
 * A region's colour: one click on a ready-made colour, or any colour at all
 * through the system picker, the R / G / B numbers or a hex code.
 */
const ColorPicker = ({ value, onChange, palette, taken = [], disabled }: Props) => {
  const rgb = hexToRgb(value);
  const [hex, setHex] = useState(value);
  useEffect(() => setHex(value), [value]);
  const takenSet = new Set(taken.map((c) => c.toLowerCase()));

  const setChannel = (channel: 'r' | 'g' | 'b', raw: string) => {
    const n = Math.max(0, Math.min(255, Math.round(Number(raw) || 0)));
    onChange(rgbToHex(channel === 'r' ? n : rgb.r, channel === 'g' ? n : rgb.g, channel === 'b' ? n : rgb.b));
  };

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap gap-2" role="radiogroup" aria-label="Ready-made colours">
        {palette.map((c) => {
          const active = c.toLowerCase() === value.toLowerCase();
          const used = takenSet.has(c.toLowerCase()) && !active;
          return (
            <button
              key={c}
              type="button"
              role="radio"
              aria-checked={active}
              aria-label={`${c}${used ? ' (used by another region)' : ''}`}
              title={used ? 'Used by another region' : c}
              disabled={disabled}
              onClick={() => onChange(c.toLowerCase())}
              className={cn(
                'relative flex h-7 w-7 items-center justify-center rounded border border-gray-300 transition-colors',
                'focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-2',
                active && 'ring-2 ring-gray-900 ring-offset-2',
                used && 'opacity-40'
              )}
              style={{ backgroundColor: c }}
            >
              {active && <Check className="h-4 w-4" style={{ color: textOn(c) }} />}
            </button>
          );
        })}
      </div>
      <div className="flex flex-wrap items-end gap-2">
        <label className="flex flex-col gap-1 text-xs font-medium text-gray-600">
          Custom
          <input
            type="color"
            value={HEX_RE.test(value) ? value : '#808080'}
            disabled={disabled}
            onChange={(e) => onChange(e.target.value.toLowerCase())}
            aria-label="Pick any colour"
            className="h-9 w-12 cursor-pointer rounded-md border border-gray-300 bg-white p-1"
          />
        </label>
        {(['r', 'g', 'b'] as const).map((ch) => (
          <label key={ch} className="flex flex-col gap-1 text-xs font-medium text-gray-600">
            {ch.toUpperCase()}
            <Input
              type="number"
              min={0}
              max={255}
              inputSize="sm"
              value={rgb[ch]}
              disabled={disabled}
              onChange={(e) => setChannel(ch, e.target.value)}
              aria-label={`${ch === 'r' ? 'Red' : ch === 'g' ? 'Green' : 'Blue'}, 0 to 255`}
              className="w-16 tabular-nums"
            />
          </label>
        ))}
        <label className="flex flex-col gap-1 text-xs font-medium text-gray-600">
          Hex
          <Input
            inputSize="sm"
            value={hex}
            disabled={disabled}
            invalid={!HEX_RE.test(hex)}
            onChange={(e) => {
              const next = e.target.value.trim();
              setHex(next);
              const withHash = next.startsWith('#') ? next : `#${next}`;
              if (HEX_RE.test(withHash)) onChange(withHash.toLowerCase());
            }}
            onBlur={() => setHex(value)}
            aria-label="Hex colour code"
            className="w-24 font-mono"
          />
        </label>
      </div>
    </div>
  );
};

export default ColorPicker;
