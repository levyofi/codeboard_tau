'use strict';

var db = require('./lib/models');
var aiService = require('./lib/services/aiService.js');

console.log('======================================================');
console.log('TESTING WARNING RESOLUTION ON PROJECT 182493');
console.log('======================================================\n');

var passed = 0;
var total = 0;

function assert(condition, message, details) {
  total++;
  if (condition) {
    passed++;
    console.log('  [PASS]', message);
    return true;
  } else {
    console.error('  [FAIL]', message, details || '');
    return false;
  }
}

db.Project.find({
  where: { id: 182493 },
  include: [{ model: db.File, as: 'fileSet' }]
}).then(function(prj) {
  if (!prj) {
    console.error('Project 182493 not found!');
    process.exit(1);
  }

  var mainFile = prj.fileSet.filter(function(f) { return f.filename === 'main.py'; })[0];
  var code = mainFile.content;

  console.log('1. Testing aiService.getHintLadder on Project 182493...');
  return aiService.getHintLadder(182493, 'test_user', code, '', [], 3, 'main.py').then(function(hintRes) {
    console.log('\n--- HINT RESPONSE ---');
    console.log(hintRes.explanation);
    console.log('---------------------\n');

    assert(hintRes.hasError === true, 'getHintLadder detects presence of warning (hasError: true)');
    assert(hintRes.isWarning === true, 'getHintLadder correctly flags as isWarning: true (NOT a crash)');
    assert(hintRes.errorType === 'FutureWarning', 'getHintLadder extracts errorType: FutureWarning');
    assert(hintRes.explanation.indexOf('nuisance') !== -1 || hintRes.explanation.indexOf('numeric') !== -1 || hintRes.explanation.indexOf('FutureWarning') !== -1 || hintRes.explanation.indexOf('deprecat') !== -1,
      'getHintLadder explanation addresses the pandas deprecation/nuisance column warning');
    assert(hintRes.explanation.indexOf('idxmin() function is being used incorrectly') === -1,
      'getHintLadder does NOT falsely claim idxmin() is broken');

    console.log('\n2. Testing aiService.runAndExplain on Project 182493...');
    return aiService.runAndExplain(182493, 'test_user', code, '', [], '', null, false, 'main.py');
  }).then(function(explainRes) {
    console.log('\n--- EXPLAIN RESPONSE ---');
    console.log(explainRes.explanation);
    console.log('------------------------\n');

    assert(explainRes.hasError === false, 'runAndExplain hasError is false (did NOT crash)');
    assert(explainRes.isWarning === true, 'runAndExplain isWarning is true');
    assert(explainRes.errorType === 'FutureWarning', 'runAndExplain errorType is FutureWarning');
    assert(explainRes.explanation.indexOf('Warning') !== -1 || explainRes.explanation.indexOf('nuisance') !== -1 || explainRes.explanation.indexOf('numeric') !== -1,
      'runAndExplain addresses the warning cleanly');

    console.log('\n3. Testing Clean Run Hint Check (no warnings/errors)...');
    return aiService.getHintLadder(182493, 'test_user', 'print("clean")', 'clean output\n', [], 3, 'main.py');
  }).then(function(cleanRes) {
    assert(cleanRes.hasError === false, 'Clean run has hasError: false');
    assert(cleanRes.isWarning === false, 'Clean run has isWarning: false');
    assert(cleanRes.errorType === 'None', 'Clean run has errorType: None');

    console.log('\n======================================================');
    console.log('SUMMARY: ' + passed + ' / ' + total + ' assertions passed.');
    console.log('======================================================\n');

    process.exit(passed === total ? 0 : 1);
  });
}).catch(function(err) {
  console.error('Fatal test error:', err);
  process.exit(1);
});
