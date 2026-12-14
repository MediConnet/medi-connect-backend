export function softCapitalizeName(name: string): string {
  const trimmed = name.trim();
  if (!trimmed || trimmed !== trimmed.toLowerCase()) return trimmed;
  return trimmed.replace(/(^|\s)(\p{L})/gu, (_m, space, letter) => `${space}${letter.toUpperCase()}`);
}

export function joinWithAnd(items: string[]): string {
  if (items.length <= 1) return items.join("");
  return `${items.slice(0, -1).join(", ")} y ${items[items.length - 1]}`;
}
