export function formatActivityName(value: string): string {
  const label = value.replace(/_+/g, " ").trim().replace(/\s+/g, " ");
  if (!label) return "";
  return label.charAt(0).toUpperCase() + label.slice(1);
}
