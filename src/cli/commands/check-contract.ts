import { changeExists, getChangeDir, getProjectRoot } from '../utils.js';
import { compileContract, serializeContract, type ContractResult } from '../../contract/compile.js';

export interface CheckContractOptions {
  json?: boolean;
  /** Resolve a github: Spec Source with gh (a network request). */
  resolveGithub?: boolean;
  log?: (s: string) => void;
}

/**
 * Read-only: parses, validates and resolves mappings for one change and prints the obligation
 * inventory with every diagnostic. Runs no tests, writes no file, and approves nothing.
 * Returns the exit code (0 when no error-severity diagnostic was found).
 */
export function cmdCheckContract(name: string, opts: CheckContractOptions = {}): number {
  const log = opts.log ?? console.log;
  if (!changeExists(name)) {
    log(`✗  Change "${name}" not found.`);
    return 1;
  }
  const { result } = compileContract(getProjectRoot(), getChangeDir(name), name, { network: opts.resolveGithub === true });
  log(opts.json ? serializeContract(result) : render(result));
  return result.contract_valid ? 0 : 1;
}

function render(r: ContractResult): string {
  const lines = [
    `${r.contract_valid ? '✓' : '✗'} ${r.change}: contract ${r.contract_valid ? 'valid' : 'invalid'} (${r.workflow})`,
    `  structure: ${r.status.structure}, mapping: ${r.status.mapping}, approval: ${r.status.approval}, execution: ${r.execution}`,
    `  obligations: ${r.obligations.length} (${r.obligations.filter(o => o.mandatory).length} required)`,
  ];
  for (const o of r.obligations) {
    const where = o.source.line ? `${o.source.file}:${o.source.line}` : o.source.file;
    const test = o.selection ? ` -> ${o.selection.test}${o.selection.mapping === 'default' ? ' (default)' : ''}` : '';
    lines.push(`    ${o.mandatory ? '*' : ' '} ${o.kind} ${o.id} [${o.strength}] ${where}${test}`);
  }
  for (const d of r.diagnostics) {
    const where = d.location ? ` ${d.location.file}${d.location.line ? `:${d.location.line}` : ''}` : '';
    lines.push(`  ${d.severity.toUpperCase()} ${d.code}${where}: ${d.message}${d.repair_kind ? ` [${d.repair_kind}]` : ''}`);
  }
  if (r.contract_valid) lines.push('  A valid contract is not a test run: run orca verify for execution evidence.');
  return lines.join('\n');
}
