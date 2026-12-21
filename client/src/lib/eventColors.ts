export const EVENT_COLORS = [
  { key: "blue", value: "#4F46E5" },
  { key: "green", value: "#10B981" },
  { key: "orange", value: "#F59E0B" },
  { key: "purple", value: "#8B5CF6" },
  { key: "red", value: "#EF4444" },
  { key: "pink", value: "#EC4899" },
] as const;

export function eventColor(value?: string | null) {
  if (value && /^#[\da-f]{6}$/i.test(value)) return value;
  return EVENT_COLORS.find(c => c.key === value)?.value ?? EVENT_COLORS[0].value;
}

export function eventColorKey(value?: string | null) {
  const hex = eventColor(value).toUpperCase();
  return EVENT_COLORS.find(c => c.value === hex)?.key ?? hex;
}
