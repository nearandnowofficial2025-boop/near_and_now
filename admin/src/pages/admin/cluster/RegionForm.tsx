import { FormField, Input, Textarea } from '../../../components/ui';
import ChipInput from './ChipInput';
import ColorPicker from './ColorPicker';
import type { RegionFields } from './api';

type Props = {
  value: RegionFields;
  onChange: (next: RegionFields) => void;
  palette: string[];
  takenColors: string[];
  tagSuggestions: string[];
  disabled?: boolean;
};

export const MAX_TAGS = 12;

/** What is wrong with the details, or null when they can be saved. */
export function regionFieldsError(v: RegionFields): string | null {
  const name = v.name.trim();
  if (name.length < 2 || name.length > 60) return 'Give the region a name of 2 to 60 characters.';
  if (v.nickname.trim().length > 40) return 'The nickname can be 40 characters at most.';
  if (v.notes.length > 1000) return 'Notes can be 1000 characters at most.';
  return null;
}

/** Name, nickname, colour, tags and notes of a region. */
const RegionForm = ({ value, onChange, palette, takenColors, tagSuggestions, disabled }: Props) => {
  const set = <K extends keyof RegionFields>(key: K, v: RegionFields[K]) => onChange({ ...value, [key]: v });
  return (
    <div className="space-y-4">
      <FormField label="Region name" htmlFor="cluster-name" required hint="Shown on the Loose prices page and in alerts.">
        <Input id="cluster-name" value={value.name} maxLength={60} disabled={disabled} onChange={(e) => set('name', e.target.value)} placeholder="e.g. Garia" />
      </FormField>
      <FormField label="Nickname" htmlFor="cluster-nickname" hint="Optional short name the team uses; shown on the map instead of the name.">
        <Input id="cluster-nickname" value={value.nickname} maxLength={40} disabled={disabled} onChange={(e) => set('nickname', e.target.value)} placeholder="e.g. G-South" />
      </FormField>
      <FormField label="Colour" hint="The region's shading and the colour of every shop in it.">
        <ColorPicker value={value.color} onChange={(c) => set('color', c)} palette={palette} taken={takenColors} disabled={disabled} />
      </FormField>
      <FormField label="Tags" hint="Optional labels to group regions by, such as Premium or Pilot. Press Enter after each.">
        <ChipInput
          values={value.tags}
          onChange={(tags) => set('tags', tags)}
          placeholder="Add a tag"
          aria-label="Add a tag"
          suggestions={tagSuggestions}
          max={MAX_TAGS}
          disabled={disabled}
          parse={(t) => (t.length > 24 ? { error: 'A tag can be 24 characters at most' } : { value: t.replace(/\s+/g, ' ') })}
        />
      </FormField>
      <FormField label="Notes" htmlFor="cluster-notes" hint="Optional. Anything the team should know about this region.">
        <Textarea id="cluster-notes" value={value.notes} maxLength={1000} disabled={disabled} onChange={(e) => set('notes', e.target.value)} />
      </FormField>
    </div>
  );
};

export default RegionForm;
