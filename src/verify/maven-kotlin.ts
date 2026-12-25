/** Resolve a Kotlin file only when it declares one unambiguous, top-level class. */
export function kotlinTestClass(source: string): string {
  const fail = (): never => { throw new Error('ambiguous or unsupported Kotlin test class declaration'); };
  // Mask literals and comments without changing line boundaries. Nested comments and string
  // interpolation are deliberately refused rather than guessing at Kotlin syntax.
  const token = /\/\/[^\n]*|\/\*[\s\S]*?\*\/|"""[\s\S]*?"""|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'/y;
  let code = '';
  for (let i = 0; i < source.length;) {
    if (source.startsWith('//', i) || source.startsWith('/*', i) || source[i] === '"' || source[i] === "'") {
      token.lastIndex = i;
      const match = token.exec(source);
      if (!match || (match[0].startsWith('/*') && match[0].slice(2).includes('/*')) ||
          (match[0].startsWith('"') && match[0].includes('$'))) return fail();
      code += match[0].replace(/[^\n]/g, ' ');
      i = token.lastIndex;
    } else if (source[i] === '`') {
      const end = source.indexOf('`', i + 1);
      if (end < 0 || source.slice(i, end).includes('\n')) return fail();
      code += '@';
      i = end + 1;
    } else {
      code += source[i++];
    }
  }
  const packages = [...code.matchAll(/^\s*package\s+([^\n;]+)\s*;?\s*$/gm)];
  if (packages.length > 1 || (code.match(/\bpackage\b/g)?.length ?? 0) !== packages.length) return fail();
  const pkg = packages[0]?.[1].trim();
  if (pkg && !/^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*$/.test(pkg)) return fail();
  const declarations = [...code.matchAll(/\b(class|interface|object)\s+([A-Za-z_$][\w$]*)/g)];
  if (declarations.length !== 1 || declarations[0][1] !== 'class' ||
      (code.match(/\b(?:class|interface|object)\b/g)?.length ?? 0) !== 1) return fail();
  let depth = 0;
  for (let i = 0; i < code.length; i++) {
    if (i === declarations[0].index && depth !== 0) return fail();
    if (code[i] === '{') depth++;
    if (code[i] === '}' && --depth < 0) return fail();
  }
  if (depth !== 0) return fail();
  return pkg ? `${pkg}.${declarations[0][2]}` : declarations[0][2];
}
