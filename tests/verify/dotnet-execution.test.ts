import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { declaredClasses, declaresPartialType, dotnetEvidence, dotnetFilter, failureKind, methodCallsAssertion, evaluatedFrameworks, summarizeTrx,
  testProjectOf } from '../../src/verify/dotnet.js';

const hasDotnet = (() => {
  try { return Number(execFileSync('dotnet', ['--version'], { encoding: 'utf8' }).split('.')[0]) >= 8; } catch { return false; }
})();
const roots: string[] = [];

const CSPROJ = (packages: string) => `<Project Sdk="Microsoft.NET.Sdk">
  <PropertyGroup>
    <TargetFramework>net8.0</TargetFramework>
    <IsPackable>false</IsPackable>
    <IsTestProject>true</IsTestProject>
  </PropertyGroup>
  <ItemGroup>
    <Compile Include="../../src/Calc/*.cs" />
  </ItemGroup>
  <ItemGroup>
    <PackageReference Include="Microsoft.NET.Test.Sdk" Version="17.6.0" />
${packages}
  </ItemGroup>
</Project>
`;
const XUNIT = CSPROJ(`    <PackageReference Include="xunit" Version="2.4.2" />
    <PackageReference Include="xunit.runner.visualstudio" Version="2.4.5" />`);
const MSTEST = CSPROJ(`    <PackageReference Include="MSTest.TestAdapter" Version="3.0.4" />
    <PackageReference Include="MSTest.TestFramework" Version="3.0.4" />`);
const NUNIT = CSPROJ(`    <PackageReference Include="NUnit" Version="3.13.3" />
    <PackageReference Include="NUnit3TestAdapter" Version="4.2.1" />`);
const calc = (body: string) => `namespace Calc;\npublic static class Calculator { public static int Add(int a, int b) { ${body} } }\n`;
const PROJECT = 'tests/Calc.Tests/Calc.Tests.csproj';
const TEST = 'tests/Calc.Tests/CalcTests.cs';
const xunitClass = (body: string) => `using Xunit;
using Calc;
namespace Calc.Tests;

public class CalcTests
{
${body}
}
`;
const ADDS = '    [Fact] public void CALC_001_adds() { Assert.Equal(5, Calculator.Add(2, 3)); }';

function project(files: Record<string, string>, framework: string | null = 'dotnet-test', acceptMethodPass = true): string {
  const root = mkdtempSync(join(tmpdir(), 'orca-dotnet-fixture-'));
  roots.push(root);
  const all = { [PROJECT]: XUNIT, 'src/Calc/Calc.cs': calc('return a + b;'), ...files };
  for (const [path, text] of Object.entries(all)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  if (framework) {
    mkdirSync(join(root, 'openspec'), { recursive: true });
    writeFileSync(join(root, 'openspec/config.yaml'),
      `schema: spec-driven\ntdd:\n  framework: ${framework}\n${acceptMethodPass ? '  accept_method_pass: true\n' : ''}`);
  }
  git(root, ['init', '-q']);
  git(root, ['add', '.']);
  git(root, ['commit', '-qm', 'fixture']);
  return root;
}
const git = (root: string, args: string[]) =>
  execFileSync('git', ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', ...args], { cwd: root, encoding: 'utf8' });

const execution = () => import('../../src/verify/execution.js');
const run = async (root: string, selection: { id: string; test: string; assertion?: string; property?: unknown }[]) =>
  (await execution()).executeTests(root, selection as never);

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const trx = (results: string, definitions: string, counters: string) => `﻿<?xml version="1.0" encoding="utf-8"?>
<TestRun id="r" xmlns="http://microsoft.com/schemas/VisualStudio/TeamTest/2010">
  <Results>${results}</Results>
  <TestDefinitions>${definitions}</TestDefinitions>
  <ResultSummary outcome="Failed"><Counters ${counters} /></ResultSummary>
</TestRun>`;
const def = (id: string, className: string, name: string, adapter = 'executor://xunit/VsTestRunner2/netcoreapp') =>
  `<UnitTest name="${name}" id="${id}"><Execution id="e${id}" /><TestMethod codeBase="/x.dll" adapterTypeName="${adapter}" className="${className}" name="${name}" /></UnitTest>`;
const result = (id: string, outcome: string, message?: string) => message === undefined
  ? `<UnitTestResult testId="${id}" testName="n${id}" outcome="${outcome}" />`
  : `<UnitTestResult testId="${id}" testName="n${id}" outcome="${outcome}"><Output><ErrorInfo><Message>${message}</Message><StackTrace>   at x in /tmp/secret/path.cs:line 9</StackTrace></ErrorInfo><StdOut>printed private-out</StdOut></Output></UnitTestResult>`;

describe('CS-001 source reading', () => {
  it('names classes as the adapters report them: namespace, nested after +, generic arity', () => {
    expect(declaredClasses(`namespace A.B;
public class Outer { public class Inner { } // class Commented
  string s = "class InString"; }
internal sealed class Box<T, U> { }`)).toEqual(['A.B.Outer', 'A.B.Outer+Inner', 'A.B.Box`2']);
    expect(declaredClasses('namespace X { namespace Y { class Z { } } }\nclass Global { }')).toEqual(['X.Y.Z', 'Global']);
  });

  it('sees an assertion call in the selected method body only', () => {
    const source = xunitClass(`    [Fact] public void A() { Helper(); }
    [Fact] public void B() { // Assert.Equal(1, 2)
        var s = "Assert.True(x)"; }
    [Fact] public async Task C() { if (true) { await Task.Yield(); Assert.Equal(1, 1); } }
    [Fact] public void D() => Assert.True(true);
    [Fact] public void E() { result.Should().Be(5); }
    [Fact] public void F() { CollectionAssert.AreEqual(a, b); }
    private void Helper() { Assert.Equal(1, 1); }`);
    expect(methodCallsAssertion(source, 'A')).toBe(false);
    expect(methodCallsAssertion(source, 'B')).toBe(false);
    expect(methodCallsAssertion(source, 'C')).toBe(true);
    expect(methodCallsAssertion(source, 'D')).toBe(true);
    expect(methodCallsAssertion(source, 'E')).toBe(true);
    expect(methodCallsAssertion(source, 'F')).toBe(true);
    expect(methodCallsAssertion(source, 'Missing')).toBe(false);
    expect(methodCallsAssertion(`${source}\nclass Other { public void A() { Assert.True(true); } }`, 'A')).toBe(false);
  });

  it('sees a partial type, and reads the target frameworks MSBuild evaluates', () => {
    expect(declaresPartialType('public partial class CalcTests { }')).toBe(true);
    expect(declaresPartialType('internal sealed partial record Row(int A);')).toBe(true);
    expect(declaresPartialType('// partial class Old\npublic class CalcTests { string s = "partial class"; }')).toBe(false);
    const props = (TargetFramework: string, TargetFrameworks: string) => JSON.stringify({ Properties: { TargetFramework, TargetFrameworks } });
    expect(evaluatedFrameworks(props('net8.0', ''))).toEqual(['net8.0']);
    expect(evaluatedFrameworks(props('', 'net8.0;'))).toEqual(['net8.0']);
    expect(evaluatedFrameworks(props('net8.0', 'net8.0;net7.0'))).toEqual(['net8.0', 'net7.0']);
    expect(evaluatedFrameworks(props('', ''))).toEqual([]);
  });

  it('builds a filter for each class and its nested classes, escaping filter operators', () => {
    expect(dotnetFilter(['Calc.Tests.CalcTests', 'Calc.Tests.CalcTests'])).toBe('FullyQualifiedName~Calc.Tests.CalcTests.|FullyQualifiedName~Calc.Tests.CalcTests+');
    expect(dotnetFilter(['A.B`1'])).toBe('FullyQualifiedName~A.B`1.|FullyQualifiedName~A.B`1+');
  });
});

describe('CS-002 failure kinds', () => {
  it('reads assertion failures and exceptions per adapter, never keeping the message', () => {
    expect(failureKind('xunit', 'Assert.Equal() Failure\nExpected: 9\nActual:   8')).toEqual({ assertion: true, failure: 'AssertionError: xUnit assertion' });
    expect(failureKind('xunit', 'custom\nExpected: True\nActual:   False')).toEqual({ assertion: true, failure: 'AssertionError: xUnit assertion' });
    expect(failureKind('xunit', 'System.InvalidOperationException : boom')).toEqual({ assertion: false, failure: 'Error: System.InvalidOperationException' });
    expect(failureKind('nunit', '  Expected: 9\n  But was:  8\n')).toEqual({ assertion: true, failure: 'AssertionError: NUnit assertion' });
    expect(failureKind('nunit', 'System.InvalidOperationException : boom')).toMatchObject({ assertion: false });
    expect(failureKind('mstest', 'Assert.AreEqual failed. Expected:<9>. Actual:<8>. ')).toEqual({ assertion: true, failure: 'AssertionError: MSTest assertion' });
    expect(failureKind('mstest', 'Test method M.MT.C threw exception: \r\nSystem.InvalidOperationException: boom'))
      .toEqual({ assertion: false, failure: 'Error: System.InvalidOperationException' });
    expect(failureKind('xunit', '')).toMatchObject({ assertion: false });
    expect(failureKind(null, 'Assert.Equal() Failure')).toEqual({ assertion: false, failure: 'Error: unknown test adapter' });
  });
});

describe('CS-003 report reading', () => {
  // Shared by this block's tests, so it is removed after the block rather than after each test.
  const root = mkdtempSync(join(tmpdir(), 'orca-dotnet-unit-'));
  afterAll(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'tests/Calc.Tests'), { recursive: true });
  writeFileSync(join(root, TEST), xunitClass(`${ADDS}\n    [Fact] public void CALC_002_boom() { throw new System.Exception(); }`));
  const selection = [{ id: 'CALC-001', test: TEST }];
  const counters = (total: number, passed: number, failed: number) => `total="${total}" executed="${total}" passed="${passed}" failed="${failed}" error="0"`;

  it('reads an assertion failure as RED and keeps messages, stack traces and output out of the saved report', () => {
    const report = summarizeTrx(trx(result('1', 'Failed', 'Assert.Equal() Failure\nExpected: private-expected\nActual:   8'),
      def('1', 'Calc.Tests.CalcTests', 'CALC_001_adds'), counters(1, 0, 1)));
    expect(report).not.toMatch(/private|secret/);
    const evidence = dotnetEvidence(root, selection, report, 1);
    expect(evidence.outcome).toBe('red');
    expect(evidence.assertions).toEqual([{ id: 'CALC-001', test: TEST, name: 'CALC_001_adds', status: 'failed', failures: ['AssertionError: xUnit assertion'] }]);
  });

  it('keeps an exception elsewhere in the run out of RED', () => {
    const report = summarizeTrx(trx(
      result('1', 'Failed', 'Assert.Equal() Failure') + result('2', 'Failed', 'System.Exception : x'),
      def('1', 'Calc.Tests.CalcTests', 'CALC_001_adds') + def('2', 'Calc.Tests.CalcTests', 'CALC_002_boom'), counters(2, 0, 2)));
    expect(dotnetEvidence(root, selection, report, 1).outcome).toBe('inconclusive');
  });

  it('labels a pass as method-pass evidence and refuses inconsistent counters or a missing report', () => {
    const pass = summarizeTrx(trx(result('1', 'Passed'), def('1', 'Calc.Tests.CalcTests', 'CALC_001_adds'), counters(1, 1, 0)));
    expect(dotnetEvidence(root, selection, pass, 0)).toMatchObject({ outcome: 'green', assertions: [{ evidence: 'method-pass' }] });
    const lying = summarizeTrx(trx(result('1', 'Passed'), def('1', 'Calc.Tests.CalcTests', 'CALC_001_adds'), counters(2, 2, 0)));
    expect(dotnetEvidence(root, selection, lying, 0).reasons.join()).toMatch(/totals are inconsistent/);
    expect(dotnetEvidence(root, selection, summarizeTrx(null), 1).reasons.join()).toMatch(/no TRX report was written/);
    expect(dotnetEvidence(root, selection, summarizeTrx('<TestRun><Results></TestRun>'), 1).reasons.join()).toMatch(/invalid TRX report/);
  });

  it('counts only results of classes the selected file declares, and a row of a data-driven test once each', () => {
    const report = summarizeTrx(trx(result('1', 'Passed') + result('2', 'Passed'),
      def('1', 'Other.CalcTests', 'CALC_001_adds') + def('2', 'Calc.Tests.CalcTests', 'CALC_001_adds'), counters(2, 2, 0)));
    expect(dotnetEvidence(root, selection, report, 0).outcome).toBe('green');
    const rows = summarizeTrx(trx(result('1', 'Passed') + result('2', 'Passed'),
      def('1', 'Calc.Tests.CalcTests', 'CALC_001_adds') + def('2', 'Calc.Tests.CalcTests', 'CALC_001_adds'), counters(2, 2, 0)));
    expect(dotnetEvidence(root, selection, rows, 0).reasons.join()).toMatch(/Expected exactly one executed assertion for CALC-001; found 2/);
  });

  it('finds the nearest test project and refuses a test outside one', () => {
    writeFileSync(join(root, PROJECT), XUNIT);
    expect(testProjectOf(root, TEST)).toBe(PROJECT);
    writeFileSync(join(root, 'Loose.cs'), 'class Loose { }');
    expect(() => testProjectOf(root, 'Loose.cs')).toThrow(/no \.csproj at or above/);
    expect(() => testProjectOf(root, PROJECT)).toThrow(/must be a \.cs file/);
  });
});

describe.skipIf(!hasDotnet)('dotnet-test runner', () => {
  it('[CS-004] runs a passing xUnit test to GREEN, binds the SDK and the test bytes, and leaves no build output in the tree', async () => {
    const root = project({ [TEST]: xunitClass(`${ADDS}\n    [Fact] public void Other() { Assert.True(true); }`) });
    const receipt = await run(root, [{ id: 'CALC-001', test: TEST }]);
    expect(receipt.outcome, JSON.stringify(receipt.reasons) + (receipt.diagnostics?.stdout ?? '').slice(-2000)).toBe('green');
    expect(receipt.runner.framework).toBe('dotnet-test');
    expect(receipt.runner.version).toMatch(/^\.NET SDK \d+\./);
    expect(receipt.assertions).toEqual([{ id: 'CALC-001', test: TEST, name: 'CALC_001_adds', status: 'passed', failures: [], evidence: 'method-pass' }]);
    expect(receipt.command.args).toContain('FullyQualifiedName~Calc.Tests.CalcTests.|FullyQualifiedName~Calc.Tests.CalcTests+');
    expect(receipt.command.args.join(' ')).toContain('--framework net8.0');
    expect((await execution()).validateExecutionReceipt(root, receipt)).toBe(true);
    expect(existsSync(join(root, 'tests/Calc.Tests/bin')) || existsSync(join(root, 'tests/Calc.Tests/obj'))).toBe(false);
  }, 300000);

  it('[CS-005] records an assertion failure as RED and a thrown exception or a build failure as inconclusive', async () => {
    const marker = 'synthetic-private-value-7e1a';
    const only = project({ 'src/Calc/Calc.cs': calc('return a - b;'),
      [TEST]: xunitClass(`    [Fact] public void CALC_001_adds() { System.Console.WriteLine("${marker}"); Assert.Equal(5, Calculator.Add(2, 3)); }`) });
    const red = await run(only, [{ id: 'CALC-001', test: TEST }]);
    expect(red.outcome, JSON.stringify(red.reasons)).toBe('red');
    expect(red.assertions[0].failures).toEqual(['AssertionError: xUnit assertion']);
    expect(JSON.stringify(red)).not.toContain(marker);
    expect((await execution()).validateExecutionReceipt(only, red)).toBe(true);

    const thrown = project({ [TEST]: xunitClass(`    [Fact] public void CALC_001_adds() { throw new System.InvalidOperationException("${marker}"); }`) });
    const error = await run(thrown, [{ id: 'CALC-001', test: TEST }]);
    expect(error.outcome).toBe('inconclusive');
    expect(error.assertions[0]).toMatchObject({ status: 'error', failures: ['Error: System.InvalidOperationException'] });
    expect(JSON.stringify(error)).not.toContain(marker);

    const broken = project({ [TEST]: xunitClass('    [Fact] public void CALC_001_adds() { Assert.Equal(5, Calculator.Missing(2, 3)); }') });
    const build = await run(broken, [{ id: 'CALC-001', test: TEST }]);
    expect(build.outcome).toBe('inconclusive');
    expect(build.reasons.join()).toMatch(/no TRX report was written/);
  }, 600000);

  it('[CS-006] keeps a pass without a visible assertion, a skipped test and a missing id inconclusive; selects a nested test', async () => {
    const root = project({ [TEST]: xunitClass(`    [Fact] public void CALC_001_adds() { Calculator.Add(2, 3); }
    [Fact(Skip = "later")] public void CALC_002_skipped() { Assert.Equal(1, 1); }
    public class Inner { [Fact] public void Deep() { Assert.Equal(5, Calculator.Add(2, 3)); } }`) });
    const receipt = await run(root, [{ id: 'CALC-001', test: TEST }, { id: 'CALC-002', test: TEST },
      { id: 'CALC-003', test: TEST }, { id: 'nested', test: TEST, assertion: 'Inner > Deep' }]);
    expect(receipt.outcome).toBe('inconclusive');
    const reasons = receipt.reasons.join('\n');
    expect(reasons).toMatch(/CALC-001 passed but its test method calls no assertion/);
    expect(reasons).toMatch(/Expected exactly one executed assertion for CALC-003; found 0/);
    expect(receipt.assertions.find(a => a.id === 'CALC-002')?.status).toBe('skipped');
    expect(receipt.assertions.find(a => a.id === 'nested')).toMatchObject({ name: 'Inner > Deep', status: 'passed' });
  }, 300000);

  it('[CS-007] reads MSTest and NUnit failures the same way', async () => {
    const mstest = project({ [PROJECT]: MSTEST, [TEST]: `using Microsoft.VisualStudio.TestTools.UnitTesting;
using Calc;
namespace Calc.Tests;
[TestClass]
public class CalcTests {
    [TestMethod] public void CALC_001_adds() { Assert.AreEqual(5, Calculator.Add(2, 2)); }
    [TestMethod] public void CALC_002_boom() { throw new System.InvalidOperationException("x"); }
}
` });
    const ms = await run(mstest, [{ id: 'CALC-001', test: TEST }, { id: 'CALC-002', test: TEST }]);
    expect(ms.assertions.map(a => [a.status, a.failures])).toEqual([
      ['failed', ['AssertionError: MSTest assertion']], ['error', ['Error: System.InvalidOperationException']]]);
    const nunit = project({ [PROJECT]: NUNIT, [TEST]: `using NUnit.Framework;
using Calc;
namespace Calc.Tests;
public class CalcTests {
    [Test] public void CALC_001_adds() { Assert.That(Calculator.Add(2, 2), Is.EqualTo(5)); }
}
` });
    const nu = await run(nunit, [{ id: 'CALC-001', test: TEST }]);
    expect(nu.outcome, JSON.stringify(nu.reasons)).toBe('red');
    expect(nu.assertions[0].failures).toEqual(['AssertionError: NUnit assertion']);
  }, 600000);

  it('[CS-008] refuses a property selection and a selection across two test projects', async () => {
    const root = project({ [TEST]: xunitClass(ADDS), 'tests/Other.Tests/Other.Tests.csproj': XUNIT, 'tests/Other.Tests/OtherTests.cs': xunitClass(ADDS) });
    await expect(run(root, [{ id: 'CALC-001', test: TEST, property: { generators: [], corpus: 'c' } }]))
      .rejects.toThrow(/property receipts are not supported/);
    await expect(run(root, [{ id: 'CALC-001', test: TEST }, { id: 'x', test: 'tests/Other.Tests/OtherTests.cs' }]))
      .rejects.toThrow(/one test project at a time/);
  });

  it('[CS-011] refuses a project with several target frameworks and keeps a partial test class inconclusive', async () => {
    const perTarget = xunitClass(`    [Fact] public void CALC_001_adds()
    {
#if NET8_0
        Assert.Equal(5, Calculator.Add(2, 3));
#else
        Assert.Equal(6, Calculator.Add(2, 3));
#endif
    }`);
    const multi = project({ [PROJECT]: XUNIT.replace('<TargetFramework>net8.0</TargetFramework>', '<TargetFrameworks>net8.0;net7.0</TargetFrameworks>'),
      [TEST]: perTarget });
    await expect(run(multi, [{ id: 'CALC-001', test: TEST }])).rejects.toThrow(/evaluates to one target framework; tests\/Calc\.Tests\/Calc\.Tests\.csproj evaluates to net8\.0, net7\.0/);
    // A list from a file that Directory.Build.props imports, which no scan of the project's own files would see.
    const imported = project({ [TEST]: perTarget,
      'Directory.Build.props': '<Project><Import Project="build/frameworks.props" /></Project>',
      'build/frameworks.props': '<Project><PropertyGroup><TargetFrameworks>net8.0;net7.0</TargetFrameworks></PropertyGroup></Project>' });
    await expect(run(imported, [{ id: 'CALC-001', test: TEST }])).rejects.toThrow(/evaluates to net8\.0, net7\.0/);
    // A list that only the test build sees: the query finds net8.0, and --framework keeps the run to it.
    const conditional = project({ [TEST]: perTarget, [PROJECT]: XUNIT.replace('<TargetFramework>net8.0</TargetFramework>',
      '<TargetFramework>net8.0</TargetFramework>\n    <TargetFrameworks Condition="\'$(VSTestLogger)\' != \'\'">net8.0;net7.0</TargetFrameworks>') });
    const pinned = await run(conditional, [{ id: 'CALC-001', test: TEST }]);
    expect(pinned.outcome, JSON.stringify(pinned.reasons) + (pinned.diagnostics?.stdout ?? '').slice(-2000)).toBe('green');
    expect(pinned.command.args.join(' ')).toContain('--framework net8.0');
    // The mapped file holds an overload that asserts; the test the adapter runs is the other part's, which asserts nothing.
    const msClass = (body: string) => `using Microsoft.VisualStudio.TestTools.UnitTesting;\nusing Calc;\nnamespace Calc.Tests;\n[TestClass]\npublic partial class CalcTests {\n${body}\n}\n`;
    const partial = project({ [PROJECT]: MSTEST,
      [TEST]: msClass('    public void CALC_001_adds(int unused) { Assert.AreEqual(5, Calculator.Add(2, 3)); }'),
      'tests/Calc.Tests/CalcTests.More.cs': msClass('    [TestMethod] public void CALC_001_adds() { }') });
    await expect(run(partial, [{ id: 'CALC-001', test: TEST }])).rejects.toThrow(/CalcTests\.cs declares a partial type/);
  }, 300000);

  it('[CS-009] replays a regression test RED at base and GREEN now', async () => {
    const root = project({ 'src/Calc/Calc.cs': calc('return a - b;'), [TEST]: xunitClass('    [Fact] public void Other() { Assert.True(true); }') });
    writeFileSync(join(root, 'src/Calc/Calc.cs'), calc('return a + b;'));
    writeFileSync(join(root, TEST), xunitClass(ADDS));
    git(root, ['add', '.']);
    git(root, ['commit', '-qm', 'fix']);
    const { replayTests } = await import('../../src/verify/replay.js');
    const replay = replayTests(root, 'HEAD~1', [{ id: 'CALC-001', test: TEST }]);
    expect(replay.reasons).toEqual([]);
    expect(replay.passed).toBe(true);
    expect(replay.base.outcome).toBe('red');
    expect(replay.head.outcome).toBe('green');
    expect(replay.setup.dependency_root).toBe('nuget-package-cache');
    expect(existsSync(join(root, 'node_modules'))).toBe(false);
  }, 600000);

  it('[CS-010] orca verify writes a dotnet receipt that checkChangeEvidence accepts', async () => {
    const { checkChangeEvidence } = await import('../../src/verify/change.js');
    const cli = fileURLToPath(new URL('../../dist/cli/index.js', import.meta.url));
    const root = project({
      [TEST]: xunitClass('    [Fact] public void add_adds() { Assert.Equal(5, Calculator.Add(2, 3)); }'),
      'openspec/changes/calc-change/spec.md': `# Calc Specification
## Requirements
### Requirement: Add
Adding MUST be correct.
#### Scenario: Adds
- **WHEN** two numbers are added
- **THEN** the sum is returned
`,
      'openspec/changes/calc-change/.traceability.yaml': `scenarios:\n  - scenario: add-adds\n    test: ${TEST}\n`,
    });
    const change = join(root, 'openspec/changes/calc-change');
    const verified = spawnSync(process.execPath, [cli, 'verify', 'calc-change'], { cwd: root, encoding: 'utf8' });
    expect(verified.status, verified.stdout + verified.stderr).toBe(0);
    const receipt = JSON.parse(readFileSync(join(change, '.orca-verify.json'), 'utf8'));
    expect(receipt.execution.runner.framework).toBe('dotnet-test');
    const checked = checkChangeEvidence(root, change, 'calc-change');
    expect(checked, JSON.stringify(checked.reasons)).toEqual({ valid: true, reasons: [] });
  }, 600000);
});
