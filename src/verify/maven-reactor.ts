import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';

function contained(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`));
}

/** Read only literal project/modules/module declarations; reject XML we cannot safely interpret. */
export function moduleDeclarations(xml: string): string[] {
  const stack: string[] = [];
  const modules: string[] = [];
  let moduleText = '';
  let rootCount = 0;
  const tokens = /<\?[^?]*\?>|<!--[\s\S]*?-->|<\/?[A-Za-z_][\w.:-]*(?:\s+[^<>]*?)?\s*\/?>|[^<]+/gy;
  let at = 0;
  while (at < xml.length) {
    tokens.lastIndex = at;
    const match = tokens.exec(xml);
    if (!match) throw new Error('unsupported or malformed POM XML');
    at = tokens.lastIndex;
    const token = match[0];
    if (token.startsWith('<?') || token.startsWith('<!--')) continue;
    if (!token.startsWith('<')) {
      if (!stack.length && token.trim()) throw new Error('text outside POM project');
      if (stack.at(-1) === 'module') moduleText += token;
      continue;
    }
    const closing = token.startsWith('</');
    const name = /^<\/?([^\s/>]+)/.exec(token)![1];
    const local = name.split(':').at(-1)!;
    if (closing) {
      if (!/^<\/[^\s/>]+\s*>$/.test(token) || stack.pop() !== name) throw new Error('unbalanced POM XML');
      if (local === 'module') {
        const value = moduleText.trim();
        if (!value || /[&$<>]/.test(value)) throw new Error('module must be a literal path');
        modules.push(value);
      }
      continue;
    }
    const locals = stack.map(n => n.split(':').at(-1));
    if (!stack.length && (++rootCount !== 1 || local !== 'project')) throw new Error('invalid POM project');
    if (local === 'modules' && !(locals.length === 1 && locals[0] === 'project')) throw new Error('profile or nested modules are not supported');
    if (local === 'module') {
      if (locals.join('/') !== 'project/modules') throw new Error('unexpected module declaration');
      moduleText = '';
    } else if (locals.at(-1) === 'module') throw new Error('module must contain literal text');
    if (token.endsWith('/>')) {
      if (local === 'module') throw new Error('empty module');
    } else stack.push(name);
  }
  if (stack.length || rootCount !== 1) throw new Error('malformed POM XML');
  return modules;
}

/** Return the repository-relative owning module ('.' for the root), or throw if it is not statically in the reactor. */
export function resolveMavenModule(root: string, test: string): string {
  const base = realpathSync(root);
  if (isAbsolute(test) || test.split(/[\\/]/).includes('..')) throw new Error('test path must stay in repository');
  const selected = resolve(base, test);
  const selectedReal = realpathSync(selected);
  if (!contained(base, selected) || !contained(base, selectedReal)) throw new Error('test path escapes repository');
  const match = /^(?:(.*?)\/)?src\/test\/(?:java|kotlin)\/.+\.(?:java|kt)$/.exec(test);
  if (!match) throw new Error(`junit-maven test must be a .java or .kt file under src/test/java or src/test/kotlin: ${test}`);
  const owner = match[1] || '.';
  // A legacy single-module layout with no root POM is still valid: the repository is the module.
  if (!existsSync(join(base, 'pom.xml'))) return owner === '.' ? '.' : (() => { throw new Error('test module is not listed in the reactor'); })();
  const seen = new Set<string>();
  let ownerReal: string | undefined;
  function visit(module: string): void {
    const dir = resolve(base, module);
    if (!contained(base, dir)) throw new Error('module escapes repository');
    const real = realpathSync(dir);
    if (!contained(base, real)) throw new Error('module symlink escapes repository');
    if (seen.has(real)) throw new Error('duplicate or cyclic module');
    seen.add(real);
    const pomPath = join(dir, 'pom.xml');
    if (!existsSync(pomPath)) {
      if (dir === resolve(base, owner)) throw new Error(`test module ${owner} has no pom.xml`);
      return;
    }
    const pom = realpathSync(pomPath);
    if (!contained(base, pom) || !contained(real, pom)) throw new Error('POM escapes module');
    if (dir === resolve(base, owner)) {
      if (!contained(real, selectedReal)) throw new Error('test escapes owning module');
      ownerReal = real;
    }
    for (const child of moduleDeclarations(readFileSync(pom, 'utf8'))) {
      if (isAbsolute(child) || child.split(/[\\/]/).includes('..') || child.includes('\\')) throw new Error('invalid module path');
      visit(relative(base, resolve(dir, child)));
    }
  }
  visit('.');
  if (!ownerReal) throw new Error('test module is not listed in the reactor');
  for (const module of seen) {
    if (module !== ownerReal && contained(ownerReal, module) && contained(module, selectedReal)) throw new Error('test belongs to another module');
  }
  return relative(base, ownerReal).split(sep).join('/') || '.';
}
