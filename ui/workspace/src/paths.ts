export function projectPathKey(value: string): string {
  let path = value.replaceAll('\\', '/');
  if (path.toLowerCase().startsWith('//?/unc/')) path = `//${path.slice(8)}`;
  else if (path.startsWith('//?/')) path = path.slice(4);
  path = path.replace(/\/+$/, '');
  return /^[a-z]:/i.test(path) || path.startsWith('//') ? path.toLowerCase() : path;
}

export const sameProject = (left: string, right: string) => projectPathKey(left) === projectPathKey(right);
