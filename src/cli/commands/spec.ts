import { join } from 'path';
import { existsSync, readFileSync, mkdirSync } from 'fs';
import { getChangeDir, changeExists, writeFileSafe, readConfig } from '../utils.js';
import { LEGACY_WORKSPACE_DIR } from '../../legacy.js';

const DEFAULT_PROPOSAL = `## Why

<!-- What problem does this solve? Why now? -->

## What Changes

<!-- List of changes -->

## Capabilities

### New Capabilities
- \`${0}\`: <brief description>

### Modified Capabilities
<!-- None -->

## Impact

<!-- Affected code, APIs, dependencies, systems -->

<!-- Optional: "## How this could fail". For a change that is hard to reverse
(data migration, published interface, security boundary) or highly uncertain,
assume it shipped and failed: list the most plausible causes, each with a
concrete trigger and the cheapest evidence that would catch it early (a test,
an assertion, a check), or "no cheap evidence". Each item with cheap evidence
becomes a test or task in the plan. Skip it for small, reversible changes. -->
`;

const DEFAULT_SPEC = `## ADDED Requirements

### Requirement: <!-- name -->
<!-- description using SHALL/MUST/SHOULD -->

#### Scenario: <!-- scenario name -->
- **WHEN** <!-- condition -->
- **THEN** <!-- expected outcome -->

<!-- One Scenario per behaviour. Variants of the same behaviour (other inputs, edge
cases, combinations) go in one Property block, not in more Scenarios: a line
"#### Property: <invariant name>" followed by FOR ALL <generated inputs>,
THEN <relation that holds for every input> and RUNS <count>. A requirement that
decides merging, permissions or policy needs one Property per stated invariant.
See docs/property-evidence.md. -->

## MODIFIED Requirements

<!-- None -->

## REMOVED Requirements

<!-- None -->

## RENAMED Requirements

<!-- None -->
`;

export function cmdSpec(name: string): void {
  // Allow spec to add to an intent-only directory
  if (changeExists(name)) {
    const changeDir = getChangeDir(name);
    const intentPath = join(changeDir, 'intent.md');
    const proposalPath = join(changeDir, 'proposal.md');
    const hasOnlyIntent = existsSync(intentPath) && !existsSync(proposalPath);

    if (!hasOnlyIntent) {
      console.error(`✗  Change "${name}" already exists at ${getChangeDir(name)}`);
      process.exit(1);
    }
    // Intent-only directory — proceed to add proposal + spec
    addSpecFiles(changeDir, name);
    return;
  }

  const changeDir = getChangeDir(name);

  // Intent gate: check if intent.md exists
  const intentPath = join(changeDir, 'intent.md');
  const intentMissing = !existsSync(intentPath);

  if (intentMissing) {
    const config = readConfig();
    const enforceIntent = config?.intent?.enforce === true;

    if (enforceIntent) {
      console.error(`✗  Intent gate: No intent.md found for "${name}".`);
      console.error(`   Run: orca intent ${name}`);
      console.error('   Or set intent.enforce: false in orca/config.yaml to skip.');
      process.exit(1);
    } else {
      console.warn('⚠  Intent gate: No intent.md found. Spec may lack intent traceability.');
      console.warn(`   Run: orca intent ${name}`);
      console.warn('');
    }
  }

  addSpecFiles(changeDir, name);
}

function addSpecFiles(changeDir: string, name: string): void {

  const specsDir = join(changeDir, 'specs', name);

  // Create directories
  mkdirSync(specsDir, { recursive: true });

  // Try to copy template, fall back to default
  const proposalTemplate = findTemplate('proposal.md');
  const specTemplate = findTemplate('spec.md');

  writeFileSafe(join(changeDir, 'proposal.md'), proposalTemplate);
  writeFileSafe(join(specsDir, 'spec.md'), specTemplate);

  console.log(`✓  Created change "${name}"`);
  console.log(`  ${changeDir}/`);
  console.log('  ├── proposal.md');
  console.log(`  └── specs/${name}/spec.md`);

  console.log('\n💡  Next: edit the proposal and spec, then:');
  console.log(`  orca design ${name}`);
  console.log(`  orca plan ${name}`);
}

function findTemplate(name: string): string {
  // Try schemas in workspace subdirectories (orca/ or openspec/)
  for (const wsName of ['orca', LEGACY_WORKSPACE_DIR, 'openspec']) {
    const schemasDir = join(process.cwd(), wsName, 'schemas', 'spec-driven', 'templates');
    const templatePath = join(schemasDir, name);
    if (existsSync(templatePath)) {
      return readFileSync(templatePath, 'utf-8');
    }
  }

  // Try builtin schemas
  const builtin = join(import.meta.dirname, '..', '..', '..', 'schemas', 'spec-driven', 'templates', name);
  try {
    if (existsSync(builtin)) {
      return readFileSync(builtin, 'utf-8');
    }
  } catch {}

  // Return default
  return name === 'proposal.md'
    ? DEFAULT_PROPOSAL
    : DEFAULT_SPEC;
}
