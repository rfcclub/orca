import { z } from 'zod';

const TddConfigSchema = z.object({
  framework: z.enum(['vitest', 'bun', 'python-unittest', 'junit-maven', 'go-test', 'cargo-test', 'dotnet-test', 'cmake-gtest', 'godot-gut', 'jest', 'pytest', 'xunit', 'custom']).default('vitest'),
  enforce: z.boolean().default(true),
  coverageThreshold: z.number().int().min(0).max(100).default(100),
  /** Accept GREEN that rests on method-pass evidence (the runner saw the method return, not a check run). */
  acceptMethodPass: z.boolean().default(false),
  command: z.string().optional(),
});

const IntentConfigSchema = z.object({
  enforce: z.boolean().default(false),
  require_approval_before_spec: z.boolean().default(false),
  require_no_blocking_ambiguities: z.boolean().default(false),
});

const DraftingConfigSchema = z.object({
  provider: z.string().optional(),
});

const IssueConfigSchema = z.object({
  /** Clean private material out of intents before `orca issue create` publishes them. */
  public_cleaning: z.boolean().default(true),
});

const OrcaConfigSchema = z.object({
  schema: z.enum(['spec-driven']).default('spec-driven'),
  tdd: TddConfigSchema.optional(),
  intent: IntentConfigSchema.optional(),
  drafting: DraftingConfigSchema.optional(),
  issue: IssueConfigSchema.optional(),
  context: z.string().default(''),
  rules: z.record(z.string(), z.array(z.string())).default({}),
});

export type OrcaConfig = z.infer<typeof OrcaConfigSchema>;
export type IntentConfig = z.infer<typeof IntentConfigSchema>;

function substituteEnvVars(value: string): string {
  return value.replace(/\$\{(\w+)\}/g, (_, varName) => {
    const val = process.env[varName];
    if (val === undefined) {
      throw new Error(`environment variable ${varName} not set`);
    }
    return val;
  });
}

export function loadConfig(yamlContent: string | null): OrcaConfig {
  if (!yamlContent) {
    return OrcaConfigSchema.parse({ tdd: TddConfigSchema.parse({}) });
  }

  // Simple YAML parsing for flat structure
  // For production, use 'yaml' package — this handles basic key:value + nested tdd:
  const raw: Record<string, any> = {};
  let currentSection: string | null = null;

  for (const line of yamlContent.split('\n')) {
    const trimmed = line.trimEnd();
    if (!trimmed || trimmed.startsWith('#')) continue;

    // Subst env vars
    const processed = substituteEnvVars(trimmed);

    // Nested section (tdd:)
    const sectionMatch = processed.match(/^(\w+):\s*$/);
    if (sectionMatch) {
      currentSection = sectionMatch[1];
      if (!raw[currentSection]) raw[currentSection] = {};
      continue;
    }

    // Key-value in nested section
    if (currentSection && processed.startsWith('  ')) {
      const kvMatch = processed.trim().match(/^(\w+):\s*(.+)$/);
      if (kvMatch) {
        let value: any = kvMatch[2].trim();
        // Try to parse as number
        if (/^\d+$/.test(value)) value = parseInt(value, 10);
        // Try to parse as boolean
        if (value === 'true') value = true;
        if (value === 'false') value = false;
        // The executable gate reads this key on its own and refuses a repeated one; so does the loader.
        if (currentSection === 'tdd' && kvMatch[1] === 'accept_method_pass' && 'accept_method_pass' in raw.tdd) {
          throw new Error('tdd.accept_method_pass is set more than once');
        }
        raw[currentSection][kvMatch[1]] = value;
      }
      continue;
    }

    // Top-level key-value
    const topMatch = processed.match(/^(\w+):\s*(.+)$/);
    if (topMatch) {
      raw[topMatch[1]] = topMatch[2].trim();
    }
  }

  // Convert snake_case to camelCase for tdd fields
  if (raw.tdd) {
    const tdd: Record<string, any> = raw.tdd;
    if ('coverage_threshold' in tdd) {
      tdd.coverageThreshold = tdd.coverage_threshold;
      delete tdd.coverage_threshold;
    }
    if ('accept_method_pass' in tdd) {
      tdd.acceptMethodPass = tdd.accept_method_pass;
      delete tdd.accept_method_pass;
    }
  }

  return OrcaConfigSchema.parse(raw);
}
