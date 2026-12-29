'use strict';

/**
 * Regression test for AI Tutor relative CSV/file path resolution (e.g. pd.read_csv("grades.csv"))
 * against project 1000434 (tables_B_class).
 */

var aiService = require('./lib/services/aiService.js');

console.log('======================================================');
console.log('TESTING AI TUTOR RELATIVE READ_CSV & PATH RESOLUTION');
console.log('======================================================\n');

var passed = 0;
var total = 0;

function assert(condition, message, details) {
  total++;
  if (condition) {
    passed++;
    console.log('  [PASS]', message);
    return true;
  }
  console.error('  [FAIL]', message, details || '');
  return false;
}

var projectId = 1000434;

var codeGradesRel = [
  'import pandas as pd',
  'df = pd.read_csv("grades.csv")',
  'print(df.head())'
].join('\n');

var codePathVariants = [
  'import pandas as pd',
  'df1 = pd.read_csv("grades.csv")',
  'df2 = pd.read_csv("./grades.csv")',
  'df3 = pd.read_csv("Root/grades.csv")',
  'df4 = pd.read_csv("./Root/grades.csv")',
  'with open("grades.csv", "r") as f:',
  '    header = f.readline().strip()',
  'df1.to_csv("out_tmp.csv", index=False)',
  'df5 = pd.read_csv("out_tmp.csv")',
  'print("ALL_OK", len(df1), len(df2), len(df3), len(df4), len(df5), header)'
].join('\n');

var codeKeyError = [
  'import pandas as pd',
  'df = pd.read_csv("grades.csv")',
  'print(df["nonexistent_col"])'
].join('\n');

var codeSyntaxError = [
  'import pandas as pd',
  'df = pd.read_csv("grades.csv"',
  'print(df.head())'
].join('\n');

var codeClientCsv = [
  'import pandas as pd',
  'dfc = pd.read_csv("custom_live.csv")',
  'print("SUM_X=" + str(dfc["x"].sum()))'
].join('\n');

var liveClientFiles = [
  { filename: 'Root/main.py', content: codeClientCsv },
  { filename: 'Root/custom_live.csv', content: 'x,y\n10,20\n30,40\n' }
];

console.log('1. Testing runAndExplain (selected line) with pd.read_csv("grades.csv")...');
aiService.runAndExplain(
  projectId,
  'test_user',
  codeGradesRel,
  '',
  [],
  'df = pd.read_csv("grades.csv")',
  2,
  true,
  'main.py',
  []
).then(function(res) {
  assert(!!res.runtimeResult, 'Slice execution produced runtimeResult', JSON.stringify(res));
  assert(res.runtimeResult && res.runtimeResult.type === 'DataFrame', 'Evaluated object type is DataFrame');
  assert(res.runtimeResult && Array.isArray(res.runtimeResult.shape) && res.runtimeResult.shape[0] === 8, 'DataFrame has 8 rows from grades.csv');
  assert(res.runtimeResult && Array.isArray(res.runtimeResult.columns) && res.runtimeResult.columns.indexOf('grade') !== -1, 'DataFrame columns include grade');
  assert(res.explanation.indexOf('FileNotFoundError') === -1, 'Explanation has no FileNotFoundError');

  console.log('\n2. Testing runAndExplain (full program) across relative, Root/, open(), and to_csv/read_csv variants...');
  return aiService.runAndExplain(projectId, 'test_user', codePathVariants, '', [], '', null, false, 'main.py', []);
}).then(function(res) {
  assert(res.hasError === false, 'Full program with all path variants ran cleanly without error', res.stdout);
  assert(res.stdout && res.stdout.indexOf('ALL_OK 8 8 8 8 8 course,student_id,grade') !== -1, 'All 5 read variants and open() produced expected stdout', res.stdout);

  console.log('\n3. Testing getHintLadder (forceRecheck) with clean pd.read_csv("grades.csv")...');
  return aiService.getHintLadder(projectId, 'test_user', codeGradesRel, '', [], 3, 'main.py', false, true, [], false);
}).then(function(res) {
  assert(res.hasError === false, 'Hint ladder detects clean run (no FileNotFoundError)', res.runtimeOutput);
  assert(res.errorType === 'None', 'Hint ladder errorType is None');

  console.log('\n4. Testing getHintLadder (forceRecheck) with KeyError after pd.read_csv("grades.csv")...');
  return aiService.getHintLadder(projectId, 'test_user', codeKeyError, '', [], 3, 'main.py', false, true, [], false);
}).then(function(res) {
  assert(res.hasError === true, 'Hint ladder detects KeyError after reading grades.csv');
  assert(res.errorType === 'KeyError', 'errorType is KeyError (not FileNotFoundError)', res.errorType);
  assert(res.runtimeOutput && res.runtimeOutput.indexOf('main.py') !== -1, 'Traceback references student main.py');
  assert(res.runtimeOutput && res.runtimeOutput.indexOf('cobo_ai_runner.py') === -1, 'Traceback omits internal cobo_ai_runner.py frame', res.runtimeOutput);

  console.log('\n5. Testing getHintLadder (forceRecheck) with SyntaxError...');
  return aiService.getHintLadder(projectId, 'test_user', codeSyntaxError, '', [], 3, 'main.py', false, true, [], false);
}).then(function(res) {
  assert(res.hasError === true, 'Hint ladder detects SyntaxError');
  assert(res.errorType === 'SyntaxError', 'errorType is SyntaxError', res.errorType);
  assert(res.runtimeOutput && res.runtimeOutput.indexOf('cobo_ai_runner.py') === -1, 'SyntaxError traceback omits internal cobo_ai_runner.py frame', res.runtimeOutput);

  console.log('\n6. Testing runAndExplain with unsaved live clientFiles CSV...');
  return aiService.runAndExplain(projectId, 'test_user', codeClientCsv, '', [], '', null, false, 'main.py', liveClientFiles);
}).then(function(res) {
  assert(res.hasError === false, 'Unsaved client CSV ran without error', res.stdout);
  assert(res.stdout && res.stdout.indexOf('SUM_X=40') !== -1, 'Read unsaved live clientFiles CSV via relative filename', res.stdout);

  console.log('\n7. Testing getPredictOutputQuestion with pd.read_csv("grades.csv")...');
  return aiService.getPredictOutputQuestion(projectId, 'test_user', codeGradesRel, 'df = pd.read_csv("grades.csv")', [], 2, 'main.py');
}).then(function(res) {
  assert(!!res && Array.isArray(res.questions) && res.questions.length >= 1, 'getPredictOutputQuestion generated questions with grades.csv');

  console.log('\n8. Testing runAndExplain (selected line) with SettingWithCopyWarning after >300 chars of prior output...');
  var codeSettingWarning = [
    'import pandas as pd',
    'table = pd.read_csv("grades.csv")',
    'print(table)',
    'print(table.describe())',
    'print(table.to_string())',
    'table["grade"][table["grade"] > 100] = 100',
    'print(table)'
  ].join('\n');
  return aiService.runAndExplain(projectId, 'test_user', codeSettingWarning, '', [], 'table["grade"][table["grade"] > 100] = 100', 6, true, 'main.py', []);
}).then(function(res) {
  assert(res.isWarning === true, 'Line explanation flagged isWarning: true for SettingWithCopyWarning', JSON.stringify(res));
  assert(res.errorType === 'SettingWithCopyWarning', 'Line explanation extracted errorType SettingWithCopyWarning', res.errorType);
  assert(Array.isArray(res.warnings) && res.warnings.length > 0, 'Line explanation returned captured warnings array');
  assert(res.runtimeResult && res.runtimeResult.type === 'DataFrame', 'Line explanation inspected mutated DataFrame table');
  assert(/SettingWithCopyWarning|copy|slice|loc/i.test(res.explanation), 'Line explanation explicitly responds to the warning', res.explanation);

  console.log('\n9. Testing runAndExplain (selected line) with clean .loc assignment (no warning)...');
  var codeCleanLoc = [
    'import pandas as pd',
    'table = pd.read_csv("grades.csv")',
    'table.loc[table["grade"] > 100, "grade"] = 100',
    'print(table)'
  ].join('\n');
  return aiService.runAndExplain(projectId, 'test_user', codeCleanLoc, '', [], 'table.loc[table["grade"] > 100, "grade"] = 100', 3, true, 'main.py', []);
}).then(function(res) {
  assert(res.isWarning === false, 'Clean .loc line has isWarning: false', res.errorType);
  assert(res.runtimeResult && res.runtimeResult.type === 'DataFrame', 'Clean .loc line inspected DataFrame table');

  console.log('\n======================================================');
  console.log('SUMMARY: ' + passed + ' / ' + total + ' assertions passed.');
  console.log('======================================================\n');

  process.exit(passed === total ? 0 : 1);
}).catch(function(err) {
  console.error('Fatal test error:', err);
  process.exit(1);
});
