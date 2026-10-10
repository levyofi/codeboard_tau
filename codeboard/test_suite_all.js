'use strict';

var db = require('./lib/models');
var aiService = require('./lib/services/aiService.js');
var fs = require('fs');

var results = {
  projects: [],
  loopsAndConditions: [],
  summary: {
    totalProjects: 0,
    passedProjects: 0,
    totalLoopTests: 0,
    passedLoopTests: 0,
    totalAssertions: 0,
    passedAssertions: 0,
    failedAssertions: 0
  }
};

function assert(condition, message, details) {
  results.summary.totalAssertions++;
  if (condition) {
    results.summary.passedAssertions++;
    return true;
  } else {
    results.summary.failedAssertions++;
    console.error('  [FAIL]', message, details || '');
    return false;
  }
}

// ----------------------------------------------------
// PART 1: TEST ALL 20 PROJECTS IN DATABASE
// ----------------------------------------------------
function testProject(p, index, total) {
  var pId = p.id;
  var pName = p.projectname;
  console.log('[Project ' + (index + 1) + '/' + total + '] ID: ' + pId + ' - "' + pName + '" (' + p.language + ')');

  var projectResult = {
    id: pId,
    name: pName,
    language: p.language,
    tests: {}
  };

  return db.File.findAll({ where: { ProjectId: pId } }).then(function(files) {
    var mainFile = files.filter(function(f) { return f.filename === 'main.py'; })[0] ||
                   files.filter(function(f) { return (f.filename || '').indexOf('.py') !== -1 && (f.content || '').length > 0; })[0];

    var code = (mainFile && mainFile.content && mainFile.content.trim().length > 0) 
      ? mainFile.content 
      : 'print("Hello from project ' + pName + '")';

    var targetFilename = (mainFile && mainFile.filename) ? mainFile.filename : 'main.py';
    projectResult.mainFile = targetFilename;
    projectResult.codeLines = code.split('\n').length;

    // Test 1: Clean Hint Check
    return aiService.getHintLadder(pId, 'test_user', code, 'All checks passed cleanly\n', [], 3)
      .then(function(cleanHint) {
        var c1 = assert(cleanHint.hasError === false, pName + ': Clean Hint must have hasError: false');
        var c2 = assert(cleanHint.errorType === 'None', pName + ': Clean Hint must have errorType: None');
        projectResult.tests.cleanHint = (c1 && c2) ? 'PASS' : 'FAIL';

        // Test 2: Real Error Hint Check
        var errOutput = 'IndexError: list index out of range\n  File "main.py", line 4, in <module>';
        return aiService.getHintLadder(pId, 'test_user', code, errOutput, [], 3);
      })
      .then(function(errHint) {
        var e1 = assert(errHint.hasError === true, pName + ': Error Hint must have hasError: true');
        var e2 = assert(errHint.errorType === 'IndexError', pName + ': Error Hint must detect IndexError');
        var e3 = assert(typeof errHint.explanation === 'string' && errHint.explanation.length > 20, pName + ': Error Hint explanation returned');
        projectResult.tests.errorHint = (e1 && e2 && e3) ? 'PASS' : 'FAIL';

        // Test 3: Slice Execution (Mantra Runtime)
        var lines = code.split('\n');
        var targetLine = Math.min(Math.max(1, Math.floor(lines.length / 2)), lines.length);
        var lineContent = lines[targetLine - 1] || 'print("test")';

        return aiService.runAndExplain(pId, 'test_user', code, '', [], lineContent, targetLine, true, targetFilename);
      })
      .then(function(explainRes) {
        var s1 = assert(typeof explainRes.explanation === 'string' && explainRes.explanation.length > 30, pName + ': Explain selected line returned explanation');
        projectResult.tests.sliceExplain = s1 ? 'PASS' : 'FAIL';
        projectResult.runtimeResult = explainRes.runtimeResult;

        // Test 4: Question Generation (Test my understanding)
        return aiService.getPredictOutputQuestion(pId, 'test_user', code, '', []);
      })
      .then(function(q1) {
        var q1_ok = assert(typeof q1.question === 'string' && q1.question.length > 5, pName + ': Q1 generated valid question');
        var q1_opts = assert(Array.isArray(q1.options) && q1.options.length >= 2, pName + ': Q1 has options');
        projectResult.tests.quizQ1 = (q1_ok && q1_opts) ? 'PASS' : 'FAIL';
        projectResult.q1_text = q1.question;

        // Test 5: Question Deduplication
        return aiService.getPredictOutputQuestion(pId, 'test_user', code, '', [q1.question]);
      })
      .then(function(q2) {
        var q2_ok = assert(typeof q2.question === 'string' && q2.question.length > 5, pName + ': Q2 generated valid question');
        var q2_diff = assert(q2.question !== projectResult.q1_text, pName + ': Q2 is deduplicated from Q1');
        projectResult.tests.quizQ2_dedup = (q2_ok && q2_diff) ? 'PASS' : 'FAIL';
        projectResult.q2_text = q2.question;

        var allPassed = Object.keys(projectResult.tests).every(function(k) { return projectResult.tests[k] === 'PASS'; });
        if (allPassed) {
          results.summary.passedProjects++;
          console.log('  -> ALL 5 TESTS PASSED for [' + pId + '] ' + pName + '\n');
        } else {
          console.log('  -> SOME TESTS FAILED for [' + pId + '] ' + pName + ':', JSON.stringify(projectResult.tests), '\n');
        }

        results.projects.push(projectResult);
      });
  }).catch(function(err) {
    console.error('  -> ERROR testing project [' + pId + ']:', err.message);
    projectResult.error = err.message;
    results.projects.push(projectResult);
  });
}

function testAllProjectsSequentially(projects) {
  results.summary.totalProjects = projects.length;
  console.log('\n======================================================');
  console.log('PART 1: TESTING ALL ' + projects.length + ' PROJECTS IN DATABASE');
  console.log('======================================================\n');

  var chain = Promise.resolve();
  projects.forEach(function(p, idx) {
    chain = chain.then(function() {
      return testProject(p, idx, projects.length);
    });
  });
  return chain;
}

// ----------------------------------------------------
// PART 2: DEDICATED TESTS FOR LOOPS AND CONDITIONS
// ----------------------------------------------------
var loopCases = [
  {
    name: 'Loop Case 1: For Loop with Filtering Condition & String Transformation',
    code: [
      'words = ["apple", "banana", "kiwi", "fig", "cherry"]',
      'short_words = []',
      'for w in words:',
      '    if len(w) <= 4:',
      '        short_words.append(w.upper())',
      'print("Result:", short_words)'
    ].join('\n'),
    sliceLine: 5,
    sliceCode: 'short_words.append(w.upper())',
    errorOutput: 'AttributeError: \'int\' object has no attribute \'upper\'\n  File "main.py", line 5, in <module>',
    expectedErrorType: 'AttributeError'
  },
  {
    name: 'Loop Case 2: While Loop with Counter & Early Break Condition',
    code: [
      'count = 1',
      'series = []',
      'while count < 100:',
      '    series.append(count)',
      '    count *= 2',
      '    if count == 16:',
      '        break',
      'print(series)'
    ].join('\n'),
    sliceLine: 5,
    sliceCode: 'count *= 2',
    errorOutput: 'IndentationError: unexpected indent\n  File "main.py", line 6',
    expectedErrorType: 'IndentationError'
  },
  {
    name: 'Loop Case 3: Nested Loop Grid Traversal with Modulo Condition',
    code: [
      'grid = [[10, 15, 20], [25, 30, 35], [40, 45, 50]]',
      'div_by_10 = []',
      'for row in grid:',
      '    for num in row:',
      '        if num % 10 == 0:',
      '            div_by_10.append(num)',
      'print(div_by_10)'
    ].join('\n'),
    sliceLine: 6,
    sliceCode: 'div_by_10.append(num)',
    errorOutput: 'TypeError: unsupported operand type(s) for %: \'str\' and \'int\'\n  File "main.py", line 5',
    expectedErrorType: 'TypeError'
  },
  {
    name: 'Loop Case 4: Complex Multi-Branch Condition (if / elif / elif / else)',
    code: [
      'def categorize(temp):',
      '    if temp > 35:',
      '        category = "Hot"',
      '    elif temp >= 20:',
      '        category = "Warm"',
      '    elif temp >= 10:',
      '        category = "Cool"',
      '    else:',
      '        category = "Cold"',
      '    return category',
      'current_weather = categorize(25)',
      'print(current_weather)'
    ].join('\n'),
    sliceLine: 11,
    sliceCode: 'current_weather = categorize(25)',
    errorOutput: 'NameError: name \'temp\' is not defined\n  File "main.py", line 2',
    expectedErrorType: 'NameError'
  },
  {
    name: 'Loop Case 5: Loop with Division by Zero Exception Inside Branch',
    code: [
      'numbers = [100, 50, 25, 0, 10]',
      'ratios = []',
      'for n in numbers:',
      '    val = 1000 // n',
      '    ratios.append(val)',
      'print(ratios)'
    ].join('\n'),
    sliceLine: 4,
    sliceCode: 'val = 1000 // n',
    errorOutput: 'ZeroDivisionError: integer division or modulo by zero\n  File "main.py", line 4, in <module>',
    expectedErrorType: 'ZeroDivisionError'
  }
];

function testSingleLoopCase(tc, idx, total) {
  console.log('[Loop Test ' + (idx + 1) + '/' + total + '] ' + tc.name);

  var loopResult = {
    name: tc.name,
    tests: {}
  };

  // 1. Clean Hint Test
  return aiService.getHintLadder(182493, 'test_user', tc.code, 'Result produced cleanly\n', [], 3)
    .then(function(cleanHint) {
      var c1 = assert(cleanHint.hasError === false, tc.name + ': Clean Hint must have hasError: false');
      loopResult.tests.cleanHint = c1 ? 'PASS' : 'FAIL';

      // 2. Error Diagnosis Hint Test
      return aiService.getHintLadder(182493, 'test_user', tc.code, tc.errorOutput, [], 3);
    })
    .then(function(errHint) {
      var e1 = assert(errHint.hasError === true, tc.name + ': Error Hint must have hasError: true');
      var e2 = assert(errHint.errorType === tc.expectedErrorType, tc.name + ': Detected ' + tc.expectedErrorType);
      var e3 = assert(typeof errHint.explanation === 'string' && errHint.explanation.length > 20, tc.name + ': Tier 3 scaffold generated');
      loopResult.tests.errorHint = (e1 && e2 && e3) ? 'PASS' : 'FAIL';
      loopResult.hintExplanation = errHint.explanation;

      // 3. Slice Execution on Loop / Branch Line
      return aiService.runAndExplain(182493, 'test_user', tc.code, '', [], tc.sliceCode, tc.sliceLine, true, 'main.py');
    })
    .then(function(explainRes) {
      var s1 = assert(typeof explainRes.explanation === 'string' && explainRes.explanation.length > 30, tc.name + ': Slice explanation generated');
      loopResult.tests.sliceExplain = s1 ? 'PASS' : 'FAIL';
      loopResult.runtimeResult = explainRes.runtimeResult;
      loopResult.sliceExplanation = explainRes.explanation;

      // 4. Test my understanding (Reverse Questioning on Loop/Condition logic)
      return aiService.getPredictOutputQuestion(182493, 'test_user', tc.code, '', []);
    })
    .then(function(q1) {
      var q1_ok = assert(typeof q1.question === 'string' && q1.question.length > 5, tc.name + ': Quiz generated question on logic');
      var q1_opts = assert(Array.isArray(q1.options) && q1.options.length >= 2, tc.name + ': Quiz provided valid options');
      loopResult.tests.quizQ1 = (q1_ok && q1_opts) ? 'PASS' : 'FAIL';
      loopResult.q1 = {
        question: q1.question,
        options: q1.options,
        correctOption: q1.correctOption,
        explanation: q1.explanation
      };

      // 5. Deduplicated Question 2 on same loop code
      return aiService.getPredictOutputQuestion(182493, 'test_user', tc.code, '', [q1.question]);
    })
    .then(function(q2) {
      var q2_ok = assert(typeof q2.question === 'string' && q2.question.length > 5, tc.name + ': Q2 generated');
      var q2_diff = assert(q2.question !== loopResult.q1.question, tc.name + ': Q2 deduplicated from Q1');
      loopResult.tests.quizQ2_dedup = (q2_ok && q2_diff) ? 'PASS' : 'FAIL';
      loopResult.q2 = {
        question: q2.question,
        options: q2.options,
        correctOption: q2.correctOption
      };

      var allPassed = Object.keys(loopResult.tests).every(function(k) { return loopResult.tests[k] === 'PASS'; });
      if (allPassed) {
        results.summary.passedLoopTests++;
        console.log('  -> ALL 5 TESTS PASSED for "' + tc.name + '"\n');
      } else {
        console.log('  -> SOME TESTS FAILED for "' + tc.name + '":', JSON.stringify(loopResult.tests), '\n');
      }

      results.loopsAndConditions.push(loopResult);
    })
    .catch(function(err) {
      console.error('  -> ERROR testing loop scenario "' + tc.name + '":', err.message);
      loopResult.error = err.message;
      results.loopsAndConditions.push(loopResult);
    });
}

function testLoopsAndConditionsSequentially() {
  results.summary.totalLoopTests = loopCases.length;
  console.log('\n======================================================');
  console.log('PART 2: TESTING DEDICATED LOOPS & CONDITIONS SCENARIOS');
  console.log('======================================================\n');

  var chain = Promise.resolve();
  loopCases.forEach(function(tc, idx) {
    chain = chain.then(function() {
      return testSingleLoopCase(tc, idx, loopCases.length);
    });
  });
  return chain;
}

// ----------------------------------------------------
// RUN FULL SUITE
// ----------------------------------------------------
var startTime = Date.now();
console.log('======================================================');
console.log('STARTING FULL TEST SUITE');
console.log('Timestamp: ' + new Date().toISOString());
console.log('======================================================');

db.Project.findAll({ order: [['id', 'ASC']] })
  .then(function(projects) {
    return testAllProjectsSequentially(projects);
  })
  .then(function() {
    return testLoopsAndConditionsSequentially();
  })
  .then(function() {
    var elapsedSeconds = ((Date.now() - startTime) / 1000).toFixed(1);

    console.log('\n======================================================');
    console.log('TEST SUITE COMPLETE - SUMMARY REPORT');
    console.log('======================================================');
    console.log('Elapsed Time: ' + elapsedSeconds + ' seconds');
    console.log('Projects Tested: ' + results.summary.passedProjects + ' / ' + results.summary.totalProjects + ' passed');
    console.log('Loop & Condition Tests: ' + results.summary.passedLoopTests + ' / ' + results.summary.totalLoopTests + ' passed');
    console.log('Total Assertions: ' + results.summary.passedAssertions + ' / ' + results.summary.totalAssertions + ' passed (' + results.summary.failedAssertions + ' failed)');
    console.log('======================================================\n');

    fs.writeFileSync('./test_results.json', JSON.stringify(results, null, 2));
    console.log('Wrote full test results to /app/test_results.json');

    process.exit(results.summary.failedAssertions === 0 ? 0 : 1);
  })
  .catch(function(err) {
    console.error('Fatal test error:', err);
    process.exit(1);
  });
